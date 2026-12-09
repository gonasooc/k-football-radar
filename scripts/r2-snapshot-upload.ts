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
  type HeadObjectCommandOutput
} from "@aws-sdk/client-s3";

import { getSha256, type DataSnapshotManifest } from "../lib/data-snapshot";

/**
 * Storage encodings the publisher can write and the verifier accepts. The
 * object key, manifest and checksum always describe the raw UTF-8 JSON, so a
 * snapshot keeps the same v1 key whichever encoding it is stored with.
 */
export const SNAPSHOT_ENCODINGS = ["br", "gzip", "identity"] as const;
export type SnapshotEncoding = (typeof SNAPSHOT_ENCODINGS)[number];

/**
 * Identity until the live canary passes and the operator opts in by setting
 * the GitHub Variable R2_SNAPSHOT_ENCODING=br. Clearing the variable rolls back.
 */
export const DEFAULT_SNAPSHOT_ENCODING: SnapshotEncoding = "identity";

const SNAPSHOT_CONTENT_TYPE = "application/json; charset=utf-8";
const SNAPSHOT_CACHE_CONTROL = "public, max-age=31536000, immutable";
const MANIFEST_OBJECT_KEY = "current.json";
const MANIFEST_CACHE_CONTROL = "public, max-age=60, s-maxage=60, stale-while-revalidate=300";

type HeadResult = Pick<HeadObjectCommandOutput, "ContentLength" | "ContentEncoding" | "Metadata">;
type GetResult = { Body?: unknown; ContentEncoding?: string };

/**
 * The part of S3Client the publisher uses. A real S3Client satisfies it, and
 * tests pass an in-memory double that records each command.
 */
export interface SnapshotS3Client {
  send(command: PutObjectCommand): Promise<unknown>;
  send(command: HeadObjectCommand): Promise<HeadResult>;
  send(command: GetObjectCommand): Promise<GetResult>;
}

function isSnapshotEncoding(value: string): value is SnapshotEncoding {
  return (SNAPSHOT_ENCODINGS as readonly string[]).includes(value);
}

/**
 * Parses an R2_SNAPSHOT_ENCODING value. Unset or blank means the default,
 * because GitHub Actions passes an unset variable as an empty string. The
 * caller passes the value explicitly so the environment never leaks in here.
 */
export function resolveSnapshotEncoding(value: string | undefined): SnapshotEncoding {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (normalized === "") {
    return DEFAULT_SNAPSHOT_ENCODING;
  }
  if (!isSnapshotEncoding(normalized)) {
    throw new Error(
      `Unsupported R2_SNAPSHOT_ENCODING "${value}": expected one of ${SNAPSHOT_ENCODINGS.join(", ")}`
    );
  }
  return normalized;
}

export function encodeSnapshotBody(body: string, encoding: SnapshotEncoding): Buffer {
  const raw = Buffer.from(body, "utf8");
  switch (encoding) {
    case "br":
      return brotliCompressSync(raw, {
        params: {
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          [zlibConstants.BROTLI_PARAM_QUALITY]: 6,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength
        }
      });
    case "gzip":
      return gzipSync(raw, { level: 6 });
    case "identity":
      return raw;
  }
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function decodeSnapshotBody(stored: Uint8Array, encoding: SnapshotEncoding): string {
  let raw: Uint8Array;
  try {
    switch (encoding) {
      case "br":
        raw = brotliDecompressSync(stored);
        break;
      case "gzip":
        raw = gunzipSync(stored);
        break;
      case "identity":
        raw = stored;
        break;
    }
  } catch (error) {
    throw new Error(
      `R2 snapshot could not be decoded as ${encoding}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  try {
    return utf8Decoder.decode(raw);
  } catch {
    throw new Error(`R2 snapshot decoded as ${encoding} is not valid UTF-8`);
  }
}

/**
 * Maps a stored Content-Encoding header onto a supported encoding. A missing,
 * empty or "identity" header is a plain object, such as one published before
 * compression existed. Anything else unknown is rejected rather than guessed.
 */
export function normalizeStoredEncoding(value: string | undefined): SnapshotEncoding {
  const normalized = value?.trim().toLowerCase() ?? "";
  if (normalized === "" || normalized === "identity") {
    return "identity";
  }
  if (!isSnapshotEncoding(normalized)) {
    throw new Error(`R2 snapshot has unsupported Content-Encoding "${value}"`);
  }
  return normalized;
}

export type VerifiedSnapshotHead = {
  encoding: SnapshotEncoding;
  contentLength: number;
};

/**
 * Checks the stored object's metadata before its bytes are read.
 *
 * After a fresh PUT the object must be exactly what was just sent: same
 * encoding, same encoded size, and rawbytes metadata. After a 412 the key
 * already existed, written by an older publisher (uncompressed, no rawbytes)
 * or with another encoding or compression level, so only an identity object's
 * size is predictable. Other sizes are checked by GetObject, which decodes the
 * bytes and verifies the raw size and SHA-256.
 */
export function verifySnapshotHead(
  object: HeadResult,
  expected: {
    manifest: Pick<DataSnapshotManifest, "sha256" | "byteLength">;
    encoding: SnapshotEncoding;
    encodedByteLength: number;
    reusedExistingObject?: boolean;
  }
): VerifiedSnapshotHead {
  const { manifest, reusedExistingObject = false } = expected;
  if (object.Metadata?.sha256 !== manifest.sha256) {
    throw new Error("R2 snapshot checksum metadata verification failed");
  }

  const rawBytes = object.Metadata?.rawbytes;
  if (
    (rawBytes !== undefined || !reusedExistingObject) &&
    rawBytes !== String(manifest.byteLength)
  ) {
    throw new Error(
      `R2 snapshot raw size metadata verification failed: expected ${manifest.byteLength}, received ${rawBytes ?? "none"}`
    );
  }

  const encoding = normalizeStoredEncoding(object.ContentEncoding);
  if (!reusedExistingObject && encoding !== expected.encoding) {
    throw new Error(
      `R2 snapshot encoding verification failed: uploaded ${expected.encoding}, stored ${encoding}`
    );
  }

  const contentLength = object.ContentLength;
  let expectedLength: number | null;
  if (!reusedExistingObject) {
    expectedLength = expected.encodedByteLength;
  } else if (encoding === "identity") {
    expectedLength = manifest.byteLength;
  } else {
    expectedLength = null;
  }

  if (expectedLength === null) {
    if (contentLength === undefined || !Number.isInteger(contentLength) || contentLength <= 0) {
      throw new Error(
        `R2 snapshot size verification failed: expected a positive ${encoding} size, received ${contentLength ?? "unknown"}`
      );
    }
  } else if (contentLength !== expectedLength) {
    throw new Error(
      `R2 snapshot size verification failed: expected ${expectedLength} ${encoding} bytes, received ${contentLength ?? "unknown"}`
    );
  }

  return { encoding, contentLength };
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof value[Symbol.asyncIterator] === "function"
  );
}

/**
 * Reads a GetObject body as stored bytes: the SDK's transformToByteArray when
 * present, otherwise a byte stream such as a Node Readable.
 */
export async function readStoredBody(body: unknown): Promise<Uint8Array> {
  if (body instanceof Uint8Array) {
    return body;
  }
  if (
    typeof body === "object" &&
    body !== null &&
    "transformToByteArray" in body &&
    typeof body.transformToByteArray === "function"
  ) {
    const bytes: unknown = await body.transformToByteArray();
    if (!(bytes instanceof Uint8Array)) {
      throw new Error("R2 snapshot body did not return bytes");
    }
    return bytes;
  }
  if (isAsyncIterable(body)) {
    const chunks: Uint8Array[] = [];
    for await (const chunk of body) {
      if (!(chunk instanceof Uint8Array)) {
        throw new Error("R2 snapshot body stream returned a non-byte chunk");
      }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  throw new Error("R2 snapshot GetObject returned no readable body");
}

/**
 * Verifies the bytes actually stored in R2, independent of any CDN: their
 * length against HeadObject, then the decoded UTF-8 JSON against the raw size
 * and SHA-256 that current.json will advertise.
 */
export function verifyStoredSnapshot(
  stored: Uint8Array,
  head: VerifiedSnapshotHead,
  manifest: Pick<DataSnapshotManifest, "sha256" | "byteLength">
): void {
  if (stored.byteLength !== head.contentLength) {
    // Fail closed, but name the likely cause when the bytes look already decoded.
    const hint =
      head.encoding !== "identity" && stored.byteLength === manifest.byteLength
        ? " (GetObject may have returned decoded bytes instead of the stored encoding)"
        : "";
    throw new Error(
      `R2 snapshot body length verification failed: HeadObject reported ${head.contentLength}, GetObject returned ${stored.byteLength}${hint}`
    );
  }

  const decoded = decodeSnapshotBody(stored, head.encoding);
  const byteLength = Buffer.byteLength(decoded, "utf8");
  if (byteLength !== manifest.byteLength) {
    throw new Error(
      `R2 snapshot decoded size verification failed: expected ${manifest.byteLength}, received ${byteLength}`
    );
  }

  const sha256 = getSha256(decoded);
  if (sha256 !== manifest.sha256) {
    throw new Error(
      `R2 snapshot decoded checksum verification failed: expected ${manifest.sha256}, received ${sha256}`
    );
  }
}

export function isPreconditionFailure(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "$metadata" in error &&
    typeof error.$metadata === "object" &&
    error.$metadata !== null &&
    "httpStatusCode" in error.$metadata &&
    error.$metadata.httpStatusCode === 412
  );
}

export type PublishSnapshotResult = {
  objectKey: string;
  preparedEncoding: SnapshotEncoding;
  storedEncoding: SnapshotEncoding;
  storedByteLength: number;
  rawByteLength: number;
  reusedExistingObject: boolean;
  collectedAt: string;
};

/**
 * Uploads the snapshot at its v1 key, verifies what R2 holds there with
 * HeadObject and GetObject, and only then points current.json at it. The
 * manifest is the unchanged v1 manifest of the raw JSON.
 */
export async function publishSnapshotBundle({
  client,
  bucket,
  body,
  manifest,
  encoding,
  log = (message: string) => console.log(message)
}: {
  client: SnapshotS3Client;
  bucket: string;
  body: string;
  manifest: DataSnapshotManifest;
  encoding?: string;
  log?: (message: string) => void;
}): Promise<PublishSnapshotResult> {
  const preparedEncoding = resolveSnapshotEncoding(encoding);
  const encodedBody = encodeSnapshotBody(body, preparedEncoding);

  let reusedExistingObject = false;
  try {
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: manifest.objectKey,
        Body: encodedBody,
        ContentType: SNAPSHOT_CONTENT_TYPE,
        CacheControl: SNAPSHOT_CACHE_CONTROL,
        ...(preparedEncoding === "identity" ? {} : { ContentEncoding: preparedEncoding }),
        Metadata: {
          sha256: manifest.sha256,
          collectedat: manifest.collectedAt,
          rawbytes: String(manifest.byteLength),
          encoding: preparedEncoding
        },
        IfNoneMatch: "*"
      })
    );
  } catch (error) {
    if (!isPreconditionFailure(error)) {
      throw error;
    }
    reusedExistingObject = true;
  }

  const head = verifySnapshotHead(
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: manifest.objectKey })),
    {
      manifest,
      encoding: preparedEncoding,
      encodedByteLength: encodedBody.byteLength,
      reusedExistingObject
    }
  );

  const object = await client.send(
    new GetObjectCommand({ Bucket: bucket, Key: manifest.objectKey })
  );
  // An absent header means identity, so a compressed HEAD paired with a GET
  // that lost its Content-Encoding fails here rather than being guessed.
  if (normalizeStoredEncoding(object.ContentEncoding) !== head.encoding) {
    throw new Error(
      `R2 snapshot Content-Encoding changed between HeadObject (${head.encoding}) and GetObject (${object.ContentEncoding ?? "none"})`
    );
  }
  verifyStoredSnapshot(await readStoredBody(object.Body), head, manifest);

  const manifestBody = `${JSON.stringify(manifest, null, 2)}\n`;
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: MANIFEST_OBJECT_KEY,
      Body: manifestBody,
      ContentType: SNAPSHOT_CONTENT_TYPE,
      CacheControl: MANIFEST_CACHE_CONTROL,
      Metadata: {
        sha256: manifest.sha256,
        collectedat: manifest.collectedAt
      }
    })
  );

  const result: PublishSnapshotResult = {
    objectKey: manifest.objectKey,
    preparedEncoding,
    storedEncoding: head.encoding,
    storedByteLength: head.contentLength,
    rawByteLength: manifest.byteLength,
    reusedExistingObject,
    collectedAt: manifest.collectedAt
  };
  log(
    `Published R2 snapshot ${result.objectKey} (stored ${result.storedByteLength} bytes as ${result.storedEncoding}, raw ${result.rawByteLength} bytes, prepared ${result.preparedEncoding}${result.reusedExistingObject ? ", reused existing object" : ""}, collected ${result.collectedAt})`
  );
  return result;
}
