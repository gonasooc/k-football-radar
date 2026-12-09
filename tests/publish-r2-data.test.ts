import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants as zlibConstants,
  gunzipSync,
  gzipSync
} from "node:zlib";

import {
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type PutObjectCommandInput
} from "@aws-sdk/client-s3";

import { getSha256, type DataSnapshotManifest } from "../lib/data-snapshot";
import {
  decodeSnapshotBody,
  encodeSnapshotBody,
  publishSnapshotBundle,
  readStoredBody,
  resolveSnapshotEncoding,
  verifySnapshotHead,
  verifyStoredSnapshot,
  type SnapshotEncoding,
  type SnapshotS3Client
} from "../scripts/r2-snapshot-upload";

const BUCKET = "test-bucket";
const COLLECTED_AT = "2026-12-09T00:00:00.000Z";

function makeBody(marker = "a"): string {
  const items = Array.from({ length: 200 }, (_, index) => ({
    id: `item_${index}`,
    title: `대한축구협회 거버넌스 기사 ${index} ${marker}`,
    url: `https://example.com/news/${index}`
  }));
  return `${JSON.stringify({ items, collectionState: { lastCollectedAt: COLLECTED_AT } })}\n`;
}

function makeManifest(body: string): DataSnapshotManifest {
  const sha256 = getSha256(body);
  return {
    version: 1,
    objectKey: `snapshots/${sha256}.json`,
    collectedAt: COLLECTED_AT,
    sha256,
    byteLength: Buffer.byteLength(body, "utf8")
  };
}

const BODY = makeBody();
const MANIFEST = makeManifest(BODY);
const RAW = Buffer.from(BODY, "utf8");

type StoredObject = {
  bytes: Uint8Array;
  contentEncoding?: string;
  metadata: Record<string, string>;
};

type HeadResponse = {
  ContentLength?: number;
  ContentEncoding?: string;
  Metadata?: Record<string, string>;
};
type GetResponse = { Body?: unknown; ContentEncoding?: string };

type Call =
  | { name: "put"; input: PutObjectCommandInput }
  | { name: "head"; key: string }
  | { name: "get"; key: string };

function preconditionFailed(): Error {
  return Object.assign(new Error("PreconditionFailed"), {
    $metadata: { httpStatusCode: 412 }
  });
}

/**
 * An in-memory R2 bucket that honours IfNoneMatch and records each command.
 * Overrides replace what HEAD or GET would return for the stored object.
 */
function createBucket({
  seed,
  putError,
  head,
  get
}: {
  seed?: StoredObject;
  putError?: Error;
  head?: (response: HeadResponse) => HeadResponse;
  get?: (response: GetResponse) => GetResponse;
} = {}) {
  const objects = new Map<string, StoredObject>();
  if (seed) {
    objects.set(MANIFEST.objectKey, seed);
  }
  const calls: Call[] = [];

  async function send(command: unknown): Promise<unknown> {
    if (command instanceof PutObjectCommand) {
      const input = command.input;
      calls.push({ name: "put", input });
      if (putError) {
        throw putError;
      }
      const key = input.Key ?? "";
      if (input.IfNoneMatch === "*" && objects.has(key)) {
        throw preconditionFailed();
      }
      const body = input.Body;
      const bytes =
        typeof body === "string"
          ? Buffer.from(body, "utf8")
          : body instanceof Uint8Array
            ? body
            : assert.fail("unexpected PutObject body type");
      objects.set(key, {
        bytes,
        contentEncoding: input.ContentEncoding,
        metadata: { ...input.Metadata }
      });
      return {};
    }
    if (command instanceof HeadObjectCommand) {
      const key = command.input.Key ?? "";
      calls.push({ name: "head", key });
      const object = objects.get(key) ?? assert.fail(`HEAD of missing ${key}`);
      const response: HeadResponse = {
        ContentLength: object.bytes.byteLength,
        ContentEncoding: object.contentEncoding,
        Metadata: { ...object.metadata }
      };
      return head ? head(response) : response;
    }
    if (command instanceof GetObjectCommand) {
      const key = command.input.Key ?? "";
      calls.push({ name: "get", key });
      const object = objects.get(key) ?? assert.fail(`GET of missing ${key}`);
      const response: GetResponse = {
        Body: { transformToByteArray: async () => Uint8Array.from(object.bytes) },
        ContentEncoding: object.contentEncoding
      };
      return get ? get(response) : response;
    }
    return assert.fail("unexpected command");
  }

  const client = { send: send as SnapshotS3Client["send"] } satisfies SnapshotS3Client;
  return {
    client,
    calls,
    objects,
    manifestWrites: () =>
      calls.filter(
        (call): call is Extract<Call, { name: "put" }> =>
          call.name === "put" && call.input.Key === "current.json"
      )
  };
}

function bodyOf(bytes: Uint8Array): GetResponse["Body"] {
  return { transformToByteArray: async () => Uint8Array.from(bytes) };
}

function publish(
  bucket: ReturnType<typeof createBucket>,
  encoding?: string,
  logs: string[] = []
) {
  return publishSnapshotBundle({
    client: bucket.client,
    bucket: BUCKET,
    body: BODY,
    manifest: MANIFEST,
    encoding,
    log: (message) => logs.push(message)
  });
}

function decompress(bytes: Uint8Array, encoding: SnapshotEncoding): Buffer {
  if (encoding === "br") return brotliDecompressSync(bytes);
  if (encoding === "gzip") return gunzipSync(bytes);
  return Buffer.from(bytes);
}

async function assertRejectsWithoutManifest(
  bucket: ReturnType<typeof createBucket>,
  pattern: RegExp,
  encoding?: string
): Promise<void> {
  await assert.rejects(publish(bucket, encoding), pattern);
  assert.equal(bucket.manifestWrites().length, 0, "current.json must not be written");
}

describe("resolveSnapshotEncoding", () => {
  it("defaults to identity when unset or blank, so compression is opt-in", () => {
    assert.equal(resolveSnapshotEncoding(undefined), "identity");
    assert.equal(resolveSnapshotEncoding(""), "identity");
    assert.equal(resolveSnapshotEncoding("   "), "identity");
  });

  it("accepts the supported encodings case-insensitively", () => {
    assert.equal(resolveSnapshotEncoding("br"), "br");
    assert.equal(resolveSnapshotEncoding(" GZIP "), "gzip");
    assert.equal(resolveSnapshotEncoding("identity"), "identity");
  });

  it("rejects an unknown encoding", () => {
    assert.throws(() => resolveSnapshotEncoding("zstd"), /Unsupported R2_SNAPSHOT_ENCODING "zstd"/);
    assert.throws(() => resolveSnapshotEncoding("deflate"), /expected one of br, gzip, identity/);
  });

  it("stops the publish before any R2 call when the override is invalid", async () => {
    const bucket = createBucket();
    await assert.rejects(publish(bucket, "zstd"), /Unsupported R2_SNAPSHOT_ENCODING/);
    assert.deepEqual(bucket.calls, []);
  });
});

describe("encodeSnapshotBody / decodeSnapshotBody", () => {
  for (const encoding of ["br", "gzip", "identity"] as const) {
    it(`round-trips ${encoding}`, () => {
      const encoded = encodeSnapshotBody(BODY, encoding);
      assert.equal(decompress(encoded, encoding).toString("utf8"), BODY);
      assert.equal(decodeSnapshotBody(encoded, encoding), BODY);
    });
  }

  it("compresses br and gzip and keeps identity byte-identical", () => {
    assert.ok(encodeSnapshotBody(BODY, "br").byteLength < RAW.byteLength / 2);
    assert.ok(encodeSnapshotBody(BODY, "gzip").byteLength < RAW.byteLength / 2);
    assert.deepEqual(encodeSnapshotBody(BODY, "identity"), RAW);
  });

  it("names the encoding when decompression fails", () => {
    assert.throws(() => decodeSnapshotBody(RAW, "br"), /could not be decoded as br/);
    assert.throws(() => decodeSnapshotBody(RAW, "gzip"), /could not be decoded as gzip/);
  });

  it("rejects invalid UTF-8", () => {
    assert.throws(
      () => decodeSnapshotBody(Uint8Array.from([0x7b, 0xff, 0x7d]), "identity"),
      /not valid UTF-8/
    );
  });
});

describe("publishSnapshotBundle fresh upload", () => {
  for (const encoding of ["br", "gzip", "identity"] as const) {
    it(`stores ${encoding} at the v1 key, verifies it, then swaps current.json`, async () => {
      const bucket = createBucket();
      const logs: string[] = [];
      const result = await publish(bucket, encoding, logs);

      assert.deepEqual(
        bucket.calls.map((call) => call.name),
        ["put", "head", "get", "put"]
      );
      const [snapshotPut, , , manifestPut] = bucket.calls;
      assert.equal(snapshotPut.name, "put");
      assert.equal(manifestPut.name, "put");

      const input = snapshotPut.input;
      assert.equal(input.Bucket, BUCKET);
      assert.equal(input.Key, `snapshots/${MANIFEST.sha256}.json`);
      assert.equal(input.ContentType, "application/json; charset=utf-8");
      assert.equal(input.CacheControl, "public, max-age=31536000, immutable");
      assert.equal(input.IfNoneMatch, "*");
      assert.deepEqual(input.Metadata, {
        sha256: MANIFEST.sha256,
        collectedat: COLLECTED_AT,
        rawbytes: String(MANIFEST.byteLength),
        encoding
      });
      if (encoding === "identity") {
        assert.equal("ContentEncoding" in input, false);
      } else {
        assert.equal(input.ContentEncoding, encoding);
      }
      assert.ok(input.Body instanceof Uint8Array);
      assert.equal(decompress(input.Body, encoding).toString("utf8"), BODY);
      if (encoding !== "identity") {
        assert.ok(input.Body.byteLength < MANIFEST.byteLength);
      }
      if (encoding === "br") {
        // Pins text mode, quality 6 and the size hint, not just a valid stream.
        const expected = brotliCompressSync(RAW, {
          params: {
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
            [zlibConstants.BROTLI_PARAM_QUALITY]: 6,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: RAW.byteLength
          }
        });
        assert.deepEqual(Buffer.from(input.Body), expected);
        assert.notDeepEqual(Buffer.from(input.Body), brotliCompressSync(RAW));
      }

      assert.deepEqual(bucket.calls[1], { name: "head", key: MANIFEST.objectKey });
      assert.deepEqual(bucket.calls[2], { name: "get", key: MANIFEST.objectKey });

      const manifestInput = manifestPut.input;
      assert.equal(manifestInput.Key, "current.json");
      assert.equal(manifestInput.ContentEncoding, undefined);
      assert.equal(manifestInput.IfNoneMatch, undefined);
      assert.equal(
        manifestInput.CacheControl,
        "public, max-age=60, s-maxage=60, stale-while-revalidate=300"
      );
      assert.deepEqual(manifestInput.Metadata, {
        sha256: MANIFEST.sha256,
        collectedat: COLLECTED_AT
      });
      assert.equal(typeof manifestInput.Body, "string");
      assert.deepEqual(JSON.parse(String(manifestInput.Body)), {
        version: 1,
        objectKey: `snapshots/${MANIFEST.sha256}.json`,
        collectedAt: COLLECTED_AT,
        sha256: MANIFEST.sha256,
        byteLength: RAW.byteLength
      });

      assert.equal(result.storedEncoding, encoding);
      assert.equal(result.reusedExistingObject, false);
      assert.equal(result.storedByteLength, (input.Body as Uint8Array).byteLength);
      assert.equal(result.rawByteLength, RAW.byteLength);
      assert.equal(logs.length, 1);
      assert.match(logs[0], new RegExp(MANIFEST.objectKey));
      assert.match(logs[0], new RegExp(`stored ${result.storedByteLength} bytes as ${encoding}`));
      assert.match(logs[0], new RegExp(`raw ${RAW.byteLength} bytes`));
      assert.match(logs[0], new RegExp(`collected ${COLLECTED_AT}`));
    });
  }

  for (const unset of [undefined, ""]) {
    it(`stores identity when the encoding is ${unset === undefined ? "unset" : "blank"}`, async () => {
      const bucket = createBucket();
      const result = await publish(bucket, unset);
      assert.equal(result.preparedEncoding, "identity");
      assert.equal(result.storedEncoding, "identity");
      const [snapshotPut] = bucket.calls;
      assert.ok(snapshotPut.name === "put");
      assert.equal("ContentEncoding" in snapshotPut.input, false);
      assert.deepEqual(Buffer.from(snapshotPut.input.Body as Uint8Array), RAW);
      assert.equal(bucket.manifestWrites().length, 1);
    });
  }
});

describe("publishSnapshotBundle with an existing object (412)", () => {
  it("reuses a legacy uncompressed object written by the previous publisher", async () => {
    const bucket = createBucket({
      seed: {
        bytes: RAW,
        metadata: { sha256: MANIFEST.sha256, collectedat: COLLECTED_AT }
      }
    });
    const logs: string[] = [];
    const result = await publish(bucket, "br", logs);

    assert.deepEqual(
      bucket.calls.map((call) => call.name),
      ["put", "head", "get", "put"]
    );
    assert.equal(result.reusedExistingObject, true);
    assert.equal(result.preparedEncoding, "br");
    assert.equal(result.storedEncoding, "identity");
    assert.equal(result.storedByteLength, RAW.byteLength);
    assert.equal(bucket.manifestWrites().length, 1);
    assert.match(logs[0], /stored \d+ bytes as identity/);
    assert.match(logs[0], /reused existing object/);
  });

  it("reuses an object stored as gzip while br was prepared", async () => {
    const gzipped = gzipSync(RAW);
    const bucket = createBucket({
      seed: {
        bytes: gzipped,
        contentEncoding: "gzip",
        metadata: {
          sha256: MANIFEST.sha256,
          collectedat: COLLECTED_AT,
          rawbytes: String(RAW.byteLength),
          encoding: "gzip"
        }
      }
    });
    const result = await publish(bucket, "br");

    assert.equal(result.reusedExistingObject, true);
    assert.equal(result.storedEncoding, "gzip");
    assert.equal(result.storedByteLength, gzipped.byteLength);
    const [manifestWrite] = bucket.manifestWrites();
    assert.equal(JSON.parse(String(manifestWrite.input.Body)).sha256, MANIFEST.sha256);
  });

  it("reuses a same-codec object compressed at another quality", async () => {
    const q9 = brotliCompressSync(RAW, {
      params: {
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_QUALITY]: 9
      }
    });
    assert.notEqual(q9.byteLength, encodeSnapshotBody(BODY, "br").byteLength);
    const bucket = createBucket({
      seed: {
        bytes: q9,
        contentEncoding: "br",
        metadata: {
          sha256: MANIFEST.sha256,
          collectedat: COLLECTED_AT,
          rawbytes: String(RAW.byteLength),
          encoding: "br"
        }
      }
    });
    const result = await publish(bucket, "br");

    assert.equal(result.reusedExistingObject, true);
    assert.equal(result.storedEncoding, "br");
    assert.equal(result.storedByteLength, q9.byteLength);
    assert.equal(bucket.manifestWrites().length, 1);
  });

  it("rethrows a PutObject failure other than 412 without touching current.json", async () => {
    const failure = Object.assign(new Error("Internal error"), {
      $metadata: { httpStatusCode: 500 }
    });
    const bucket = createBucket({ putError: failure });
    await assert.rejects(publish(bucket, "br"), (error) => error === failure);
    assert.deepEqual(
      bucket.calls.map((call) => call.name),
      ["put"]
    );
  });
});

describe("publishSnapshotBundle HeadObject failures", () => {
  it("rejects a fresh upload stored with another encoding", async () => {
    const bucket = createBucket({
      head: (response) => ({ ...response, ContentEncoding: "gzip" })
    });
    await assertRejectsWithoutManifest(
      bucket,
      /encoding verification failed: uploaded br, stored gzip/,
      "br"
    );
  });

  it("rejects a fresh upload whose HeadObject lost its Content-Encoding", async () => {
    const bucket = createBucket({
      head: (response) => ({ ...response, ContentEncoding: undefined })
    });
    await assertRejectsWithoutManifest(
      bucket,
      /encoding verification failed: uploaded br, stored identity/,
      "br"
    );
  });

  it("rejects a fresh identity upload whose ContentLength is not the raw size", async () => {
    const bucket = createBucket({
      head: (response) => ({ ...response, ContentLength: RAW.byteLength + 1 })
    });
    await assertRejectsWithoutManifest(
      bucket,
      new RegExp(`expected ${RAW.byteLength} identity bytes`),
      "identity"
    );
  });

  it("rejects a fresh upload without rawbytes metadata", async () => {
    const bucket = createBucket({
      head: (response) => {
        const metadata = { ...response.Metadata };
        delete metadata.rawbytes;
        return { ...response, Metadata: metadata };
      }
    });
    await assertRejectsWithoutManifest(
      bucket,
      /raw size metadata verification failed: expected \d+, received none/,
      "br"
    );
  });

  it("rejects a wrong ContentLength", async () => {
    const bucket = createBucket({
      head: (response) => ({ ...response, ContentLength: (response.ContentLength ?? 0) + 1 })
    });
    await assertRejectsWithoutManifest(bucket, /size verification failed: expected \d+ br bytes/, "br");
    assert.deepEqual(
      bucket.calls.map((call) => call.name),
      ["put", "head"]
    );
  });

  it("rejects a legacy object whose ContentLength is not the raw size", async () => {
    const bucket = createBucket({
      seed: { bytes: RAW, metadata: { sha256: MANIFEST.sha256 } },
      head: (response) => ({ ...response, ContentLength: RAW.byteLength - 1 })
    });
    await assertRejectsWithoutManifest(
      bucket,
      new RegExp(`expected ${RAW.byteLength} identity bytes`),
      "br"
    );
  });

  it("rejects a non-positive size for an object stored with another encoding", async () => {
    const bucket = createBucket({
      seed: {
        bytes: gzipSync(RAW),
        contentEncoding: "gzip",
        metadata: { sha256: MANIFEST.sha256 }
      },
      head: (response) => ({ ...response, ContentLength: 0 })
    });
    await assertRejectsWithoutManifest(bucket, /expected a positive gzip size/, "br");
  });

  it("rejects a wrong sha256 metadata", async () => {
    const bucket = createBucket({
      head: (response) => ({
        ...response,
        Metadata: { ...response.Metadata, sha256: "0".repeat(64) }
      })
    });
    await assertRejectsWithoutManifest(bucket, /checksum metadata verification failed/, "br");
  });

  it("rejects missing sha256 metadata", async () => {
    const bucket = createBucket({ head: (response) => ({ ...response, Metadata: {} }) });
    await assertRejectsWithoutManifest(bucket, /checksum metadata verification failed/, "br");
  });

  it("rejects a wrong rawbytes metadata", async () => {
    const bucket = createBucket({
      head: (response) => ({
        ...response,
        Metadata: { ...response.Metadata, rawbytes: String(RAW.byteLength + 1) }
      })
    });
    await assertRejectsWithoutManifest(bucket, /raw size metadata verification failed/, "br");
  });

  it("rejects an unknown ContentEncoding", async () => {
    const bucket = createBucket({
      head: (response) => ({ ...response, ContentEncoding: "zstd" })
    });
    await assertRejectsWithoutManifest(bucket, /unsupported Content-Encoding "zstd"/, "br");
  });
});

describe("publishSnapshotBundle GetObject failures", () => {
  it("rejects corrupted compressed bytes of the expected length", async () => {
    const bucket = createBucket({
      get: (response) => {
        const original = bucket.objects.get(MANIFEST.objectKey)?.bytes ?? new Uint8Array();
        const corrupted = Uint8Array.from(original, (byte) => byte ^ 0xff);
        return { ...response, Body: bodyOf(corrupted) };
      }
    });
    await assertRejectsWithoutManifest(bucket, /could not be decoded as br/, "br");
    assert.deepEqual(
      bucket.calls.map((call) => call.name),
      ["put", "head", "get"]
    );
  });

  it("rejects uncompressed bytes labelled as br", async () => {
    // A gzip publish meets an existing object that claims br but holds raw JSON.
    const bucket = createBucket({
      seed: {
        bytes: RAW,
        contentEncoding: "br",
        metadata: { sha256: MANIFEST.sha256, rawbytes: String(RAW.byteLength) }
      }
    });
    await assertRejectsWithoutManifest(bucket, /could not be decoded as br/, "gzip");
  });

  it("rejects valid compressed JSON whose SHA-256 differs from the manifest", async () => {
    const otherBody = makeBody("b");
    assert.equal(Buffer.byteLength(otherBody, "utf8"), RAW.byteLength);
    assert.notEqual(getSha256(otherBody), MANIFEST.sha256);
    const bucket = createBucket({
      seed: {
        bytes: brotliCompressSync(Buffer.from(otherBody, "utf8")),
        contentEncoding: "br",
        metadata: { sha256: MANIFEST.sha256, rawbytes: String(RAW.byteLength) }
      }
    });
    await assertRejectsWithoutManifest(bucket, /decoded checksum verification failed/, "gzip");
  });

  it("rejects valid compressed JSON whose raw size differs from the manifest", async () => {
    const bucket = createBucket({
      seed: {
        bytes: brotliCompressSync(Buffer.from(`${BODY} `, "utf8")),
        contentEncoding: "br",
        metadata: { sha256: MANIFEST.sha256 }
      }
    });
    await assertRejectsWithoutManifest(bucket, /decoded size verification failed/, "gzip");
  });

  it("rejects a body whose length differs from HeadObject", async () => {
    const bucket = createBucket({
      get: (response) => {
        const original = bucket.objects.get(MANIFEST.objectKey)?.bytes ?? new Uint8Array();
        return { ...response, Body: bodyOf(original.subarray(0, original.byteLength - 1)) };
      }
    });
    await assertRejectsWithoutManifest(bucket, /body length verification failed/, "br");
  });

  it("rejects a GetObject that returns already-decoded bytes and says so", async () => {
    const bucket = createBucket({ get: (response) => ({ ...response, Body: bodyOf(RAW) }) });
    await assertRejectsWithoutManifest(
      bucket,
      /body length verification failed: .*may have returned decoded bytes/,
      "br"
    );
  });

  it("rejects a Content-Encoding that differs between HeadObject and GetObject", async () => {
    const bucket = createBucket({
      get: (response) => ({ ...response, ContentEncoding: "gzip" })
    });
    await assertRejectsWithoutManifest(bucket, /Content-Encoding changed/, "br");
  });

  it("accepts a GetObject without Content-Encoding for an identity object", async () => {
    const bucket = createBucket({
      get: (response) => ({ Body: response.Body })
    });
    const result = await publish(bucket, "identity");
    assert.equal(result.storedEncoding, "identity");
    assert.equal(bucket.manifestWrites().length, 1);
  });

  it("accepts a GetObject without Content-Encoding for a reused legacy object", async () => {
    const bucket = createBucket({
      seed: { bytes: RAW, metadata: { sha256: MANIFEST.sha256 } },
      get: (response) => ({ Body: response.Body })
    });
    const result = await publish(bucket, "br");
    assert.equal(result.storedEncoding, "identity");
    assert.equal(bucket.manifestWrites().length, 1);
  });

  it("rejects a GetObject without Content-Encoding when HeadObject reported br", async () => {
    const bucket = createBucket({
      get: (response) => ({ Body: response.Body })
    });
    await assertRejectsWithoutManifest(
      bucket,
      /Content-Encoding changed between HeadObject \(br\) and GetObject \(none\)/,
      "br"
    );
  });

  it("rejects a body stream that fails while being read", async () => {
    const bucket = createBucket({
      get: (response) => ({
        ...response,
        Body: Readable.from(
          (async function* () {
            yield Buffer.from("partial");
            throw new Error("socket reset mid-body");
          })()
        )
      })
    });
    await assertRejectsWithoutManifest(bucket, /socket reset mid-body/, "br");
  });

  it("rejects a body whose transformToByteArray rejects", async () => {
    const bucket = createBucket({
      get: (response) => ({
        ...response,
        Body: { transformToByteArray: async () => Promise.reject(new Error("body aborted")) }
      })
    });
    await assertRejectsWithoutManifest(bucket, /body aborted/, "br");
  });

  it("rejects a missing body", async () => {
    const bucket = createBucket({ get: (response) => ({ ...response, Body: undefined }) });
    await assertRejectsWithoutManifest(bucket, /no readable body/, "br");
  });
});

describe("verification helpers", () => {
  it("treats a blank or identity Content-Encoding as identity on reuse", () => {
    for (const ContentEncoding of [undefined, "", " Identity "]) {
      const head = verifySnapshotHead(
        { ContentLength: RAW.byteLength, ContentEncoding, Metadata: { sha256: MANIFEST.sha256 } },
        { manifest: MANIFEST, encoding: "br", encodedByteLength: 1, reusedExistingObject: true }
      );
      assert.deepEqual(head, { encoding: "identity", contentLength: RAW.byteLength });
    }
  });

  it("normalises the case of a stored Content-Encoding", () => {
    const encoded = encodeSnapshotBody(BODY, "br");
    const head = verifySnapshotHead(
      {
        ContentLength: encoded.byteLength,
        ContentEncoding: " BR ",
        Metadata: { sha256: MANIFEST.sha256, rawbytes: String(RAW.byteLength) }
      },
      { manifest: MANIFEST, encoding: "br", encodedByteLength: encoded.byteLength }
    );
    assert.equal(head.encoding, "br");
    verifyStoredSnapshot(encoded, head, MANIFEST);
  });

  it("defaults to the strict fresh-upload checks", () => {
    const encoded = encodeSnapshotBody(BODY, "br");
    const object = {
      ContentLength: encoded.byteLength + 7,
      ContentEncoding: "br",
      Metadata: { sha256: MANIFEST.sha256, rawbytes: String(RAW.byteLength) }
    };
    const expected = { manifest: MANIFEST, encoding: "br" as const, encodedByteLength: encoded.byteLength };
    assert.throws(() => verifySnapshotHead(object, expected), /size verification failed/);
    assert.deepEqual(verifySnapshotHead(object, { ...expected, reusedExistingObject: true }), {
      encoding: "br",
      contentLength: encoded.byteLength + 7
    });
  });

  it("reads a stream body when transformToByteArray is absent", async () => {
    const encoded = encodeSnapshotBody(BODY, "gzip");
    const stream = Readable.from([encoded.subarray(0, 10), encoded.subarray(10)]);
    const bytes = await readStoredBody(stream);
    assert.deepEqual(Buffer.from(bytes), encoded);
    verifyStoredSnapshot(bytes, { encoding: "gzip", contentLength: encoded.byteLength }, MANIFEST);
  });
});

describe("scripts/publish-r2-data entrypoint", () => {
  const R2_ENV = [
    "CLOUDFLARE_ACCOUNT_ID",
    "R2_BUCKET_NAME",
    "R2_ACCESS_KEY_ID",
    "R2_SECRET_ACCESS_KEY",
    "R2_SNAPSHOT_ENCODING"
  ];

  it("is inert when imported without R2 credentials", async () => {
    const saved = R2_ENV.map((name) => [name, process.env[name]] as const);
    const exitCode = process.exitCode;
    for (const name of R2_ENV) {
      delete process.env[name];
    }
    try {
      const entry = await import("../scripts/publish-r2-data");
      // A publish started on import would fail on the missing variables and
      // set the exit code after a few ticks.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(process.exitCode, exitCode);
      assert.equal(entry.isExecutedDirectly(), false);
    } finally {
      process.exitCode = exitCode;
      for (const [name, value] of saved) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  });

  it("recognises the script as the entrypoint through a symlink", async () => {
    const { isExecutedDirectly } = await import("../scripts/publish-r2-data");
    const scriptUrl = new URL("../scripts/publish-r2-data.ts", import.meta.url).href;
    const scriptPath = fileURLToPath(scriptUrl);
    const directory = mkdtempSync(join(tmpdir(), "publish-r2-entry-"));
    try {
      const link = join(directory, "publish.ts");
      symlinkSync(scriptPath, link);
      assert.equal(isExecutedDirectly(scriptUrl, scriptPath), true);
      assert.equal(isExecutedDirectly(scriptUrl, link), true);
      assert.equal(isExecutedDirectly(scriptUrl, join(directory, "missing.ts")), false);
      assert.equal(isExecutedDirectly(scriptUrl, undefined), false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
