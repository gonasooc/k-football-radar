import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { it, type TestContext } from "node:test";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";

import { serializeDataSnapshot } from "../lib/data-snapshot";
import { buildCanaryBundle, parseCanaryArgs, runCanaryCheck } from "../scripts/canary-r2-compression";

type Command = DeleteObjectCommand | GetObjectCommand | HeadObjectCommand | PutObjectCommand;
type Fault = "http-500" | "corrupt" | "head-length" | "lost-put" | "delete" | "identity-encoded"
  | "br-only-failure" | "decoded-get" | "missing-get-encoding";

async function fixture(t: TestContext, fault?: Fault) {
  const { body, manifest } = serializeDataSnapshot(buildCanaryBundle());
  const stored = new Map<string, { bytes: Buffer; encoding: string; metadata: Record<string, string> }>();
  const commands: Command[] = [];
  const requests: { key: string; accept?: string; encoding?: string }[] = [];
  const fetchOptions: (RequestInit | undefined)[] = [];
  const logs: string[] = [];
  const client = {
    async send(command: Command) {
      const key = command.input.Key;
      assert.ok(key);
      assert.match(key, /^canary\/compression-check-\d+-[0-9a-f]+-(br|gzip)\.json$/);
      commands.push(command);
      if (command instanceof PutObjectCommand) {
        const { Body: bytes, ContentEncoding: encoding } = command.input;
        assert.ok(Buffer.isBuffer(bytes));
        assert.ok(encoding === "br" || encoding === "gzip");
        assert.equal(command.input.CacheControl, "public, max-age=31536000, immutable");
        assert.equal(command.input.ContentType, "application/json; charset=utf-8");
        assert.deepEqual(command.input.Metadata, {
          sha256: manifest.sha256, collectedat: manifest.collectedAt, rawbytes: String(manifest.byteLength), encoding
        });
        assert.equal((encoding === "br" ? brotliDecompressSync(bytes) : gunzipSync(bytes)).toString(), body);
        stored.set(key, { bytes, encoding, metadata: command.input.Metadata });
        if (fault === "lost-put") throw new Error("PUT acknowledgement lost");
      } else if (command instanceof HeadObjectCommand) {
        const object = stored.get(key);
        assert.ok(object);
        return {
          ContentLength: object.bytes.length + Number(fault === "head-length"),
          ContentEncoding: object.encoding,
          Metadata: object.metadata
        };
      } else if (command instanceof GetObjectCommand) {
        const object = stored.get(key);
        assert.ok(object);
        return {
          ContentEncoding: fault === "missing-get-encoding" ? undefined : object.encoding,
          Body: { transformToByteArray: async () => fault === "decoded-get" ? Buffer.from(body) : object.bytes }
        };
      } else {
        assert.ok(command instanceof DeleteObjectCommand);
        if (fault === "delete") throw new Error("delete unavailable");
        stored.delete(key);
      }
      return {};
    }
  };
  const server = createServer((req, res) => {
    const key = req.url!.slice(1);
    const object = stored.get(key);
    const encoding = req.headers["accept-encoding"];
    requests.push({ key, accept: req.headers.accept, encoding });
    if (!object) return void res.writeHead(404).end();
    if (fault === "http-500" || (fault === "br-only-failure" && object.encoding === "br")) {
      return void res.writeHead(500).end();
    }
    res.setHeader("ETag", '"canary"');
    res.setHeader("CF-Cache-Status", requests.filter((req) => req.key === key).length === 1 ? "MISS" : "HIT");
    if (fault === "corrupt") return void res.end(body.replace("canary", "broken"));
    if (encoding === "identity") return void res.end(fault === "identity-encoded" ? object.bytes : body);
    res.setHeader("Content-Encoding", object.encoding);
    res.end(object.bytes);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const run = (args: string[] = []) => runCanaryCheck({
    ...parseCanaryArgs(args), bucket: "test", client, baseUrl: `http://127.0.0.1:${address.port}`,
    fetchImpl: (input, init) => {
      fetchOptions.push(init);
      return fetch(input, init);
    },
    log: (line) => logs.push(line)
  });
  return { run, client, commands, requests, fetchOptions, stored, logs, manifest, address };
}

it("verifies stored and decoded bytes, observes the edge twice and deletes each canary", async (t) => {
  const { run, commands, requests, fetchOptions, stored, logs } = await fixture(t);
  const { ok, results, recommended } = await run();
  assert.ok(ok);
  assert.equal(recommended, "br");
  assert.deepEqual(results.map((row) => [row.encoding, row.s3Get, row.passed, row.cleanup]), [
    ["br", "passed", true, "deleted"], ["gzip", "passed", true, "deleted"]
  ]);
  for (const { key } of results) {
    assert.deepEqual(commands.filter((cmd) => cmd.input.Key === key).map((cmd) => cmd.constructor.name),
      ["PutObjectCommand", "HeadObjectCommand", "GetObjectCommand", "DeleteObjectCommand"]);
    const profiles = requests.filter((req) => req.key === key);
    assert.equal(profiles.length, 4);
    assert.ok(profiles.every((req) => req.accept === "application/json"));
    assert.deepEqual(profiles.slice(0, 2).map((req) => req.encoding), ["gzip, br", "gzip, br"]);
    assert.equal(profiles[3].encoding, "identity");
  }
  for (const offset of [0, 4]) {
    assert.deepEqual(fetchOptions.slice(offset, offset + 4).map((options) => options?.cache),
      ["default", "default", "no-store", "no-store"]);
    assert.deepEqual(fetchOptions[offset + 2]?.headers, { Accept: "application/json" });
  }
  assert.match(logs.join("\n"), /br compressed initial: HTTP 200 content-encoding=br cf-cache-status=MISS etag="canary"/);
  assert.match(logs.join("\n"), /br compressed repeat: HTTP 200 content-encoding=br cf-cache-status=HIT etag="canary"/);
  assert.match(logs.join("\n"), /edge served identity bytes, raw SHA-256 matches/);
  assert.equal(stored.size, 0);
  const nextRun = await run(["--encodings", "br"]);
  assert.notEqual(nextRun.results[0].key, results[0].key);
});

for (const [fault, expected, getStatus] of [
  ["http-500", /node: HTTP 500/, "passed"], ["head-length", /size verification failed/, "skipped"],
  ["corrupt", /node: .*checksum mismatch/, "passed"], ["lost-put", /PUT acknowledgement lost/, "skipped"],
  ["decoded-get", /body length verification failed.*decoded bytes/, "failed"],
  ["missing-get-encoding", /GET Content-Encoding \(none\) differs from HEAD/, "failed"]
] as const) {
  it(`reports ${fault} and cleans up every object`, async (t) => {
    const { run, commands, stored, logs } = await fixture(t, fault);
    const { results, recommended, ok } = await run();
    assert.equal(ok, false);
    assert.equal(recommended, undefined);
    assert.deepEqual(results.map((row) => [row.passed, row.cleanup, row.s3Get]),
      [[false, "deleted", getStatus], [false, "deleted", getStatus]]);
    assert.equal(commands.filter((cmd) => cmd instanceof DeleteObjectCommand).length, 2);
    assert.equal(stored.size, 0);
    assert.match(logs.join("\n"), expected);
    assert.ok(logs.includes("Recommendation: fallback to app-first v2"));
  });
}

it("--keep reports the retained URL, checksum, size and deletion command", async (t) => {
  const { run, commands, stored, logs, manifest, address } = await fixture(t);
  const { results, ok } = await run(["--keep", "--encodings", "gzip"]);
  assert.ok(ok);
  const [{ key, cleanup }] = results;
  assert.equal(cleanup, "kept");
  assert.deepEqual([...stored.keys()], [key]);
  assert.ok(commands.every((cmd) => !(cmd instanceof DeleteObjectCommand)));
  assert.ok(logs.some((line) => line.includes(`http://127.0.0.1:${address.port}/${key}`) &&
    line.includes(manifest.sha256) && line.includes(`byteLength=${manifest.byteLength}`)));
  assert.ok(logs.some((line) => line.includes("aws s3api delete-object") && line.endsWith(`--key '${key}'`)));
});

it("reports a cleanup failure with the exact leftover key", async (t) => {
  const { run, logs, stored } = await fixture(t, "delete");
  const { results, ok } = await run(["--encodings", "br"]);
  assert.equal(ok, false);
  const [{ key, passed, cleanup }] = results;
  assert.equal(passed, true);
  assert.equal(cleanup, "failed");
  assert.deepEqual([...stored.keys()], [key]);
  assert.ok(logs.includes(`Cleanup failed for ${key}: delete unavailable`));
});

it("uses gzip when Brotli fails, and treats the identity profile as diagnostic", async (t) => {
  const partial = await fixture(t, "br-only-failure");
  const { ok, recommended } = await partial.run();
  assert.equal(ok, false);
  assert.equal(recommended, "gzip");
  const identity = await fixture(t, "identity-encoded");
  assert.ok((await identity.run()).ok);
  assert.match(identity.logs.join("\n"), /encoded bytes passed through, raw SHA-256 mismatch/);
});

it("uses the public data domain for a blank base URL", async (t) => {
  const { client } = await fixture(t);
  const { body } = serializeDataSnapshot(buildCanaryBundle());
  for (const baseUrl of ["", "  \t  "]) {
    const urls: string[] = [];
    const { ok, results } = await runCanaryCheck({
      ...parseCanaryArgs(["--encodings", "br"]), baseUrl, bucket: "test", client,
      fetchImpl: async (input) => {
        urls.push(String(input));
        return new Response(body);
      },
      log: () => {}
    });
    assert.ok(ok);
    assert.equal(urls.length, 4);
    assert.deepEqual([...new Set(urls)], [`https://data.k-football-radar.app/${results[0].key}`]);
  }
});

it("rejects invalid flags and non-HTTPS remote base URLs before writing", async () => {
  for (const args of [["--encodings", "../snapshots"], ["--encodings"], ["--retain"]]) {
    assert.throws(() => parseCanaryArgs(args));
  }
  for (const baseUrl of ["http://example.org", "https://user@example.org", "ftp://localhost"]) {
    await assert.rejects(runCanaryCheck({
      ...parseCanaryArgs([]), baseUrl, bucket: "test", client: { send: () => assert.fail("unexpected S3 call") }
    }), /RADAR_DATA_BASE_URL/);
  }
});
