import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { describe, it, type TestContext } from "node:test";

import { getDataBundle } from "../lib/data";
import {
  getSha256,
  normalizeDataBundle,
  parseDataSnapshot,
  serializeDataSnapshot,
  toPublicDataBundle
} from "../lib/data-snapshot";
import { createRemoteDataLoader } from "../lib/remote-data";
import { encodeSnapshotBody, type SnapshotEncoding } from "../scripts/r2-snapshot-upload";

describe("R2 data snapshots", () => {
  it("round-trips completed and empty collection cursors independently of the displayed timestamp", () => {
    for (const collectionCursor of [null, "2026-07-10T00:00:00.000Z"]) {
      const lastCollectedAt = "2026-07-17T00:00:00.000Z";
      const snapshot = serializeDataSnapshot({
        items: [], people: [], issues: [],
        sources: [{
          id: "official", name: "공식자료", type: "official",
          url: "https://example.com", enabled: true
        }],
        collectionState: {
          lastCollectedAt, lastRunStatus: "partial", lastRunNewItems: 0, totalItems: 0,
          collectors: { youtube: {
            lastCollectedAt, collectionCursor,
            lastRunStatus: "partial", lastRunNewItems: 0, totalItems: 0
          } }
        }
      });
      const parsed = parseDataSnapshot(snapshot.body, snapshot.manifest);
      assert.equal(parsed.collectionState.collectors?.youtube?.collectionCursor, collectionCursor);
      assert.equal(snapshot.manifest.collectedAt, lastCollectedAt);
    }
  });

  it("defaults old snapshots without story relationships to an empty v1 file", async () => {
    const oldBundle: Partial<Awaited<ReturnType<typeof getDataBundle>>> = {
      ...(await getDataBundle())
    };
    delete oldBundle.storyClusters;

    assert.deepEqual(normalizeDataBundle(oldBundle).storyClusters, {
      version: 1,
      clusters: []
    });
  });

  it("creates a content-addressed manifest and validates the snapshot", async () => {
    const bundle = await getDataBundle();
    const first = serializeDataSnapshot(bundle);
    const second = serializeDataSnapshot(bundle);

    assert.deepEqual(first, second);
    assert.equal(first.manifest.objectKey, `snapshots/${first.manifest.sha256}.json`);
    assert.deepEqual(
      parseDataSnapshot(first.body, first.manifest),
      toPublicDataBundle(bundle)
    );
  });

  it("keeps internal dedupe evidence out of every public snapshot projection", async () => {
    const bundle = await getDataBundle();
    const item = bundle.items[0];
    assert.ok(item);
    const publishedAt = Date.parse(item.publishedAt);
    const collectedAt = Date.parse(item.collectedAt);
    const internalBundle = {
      ...bundle,
      items: [
        {
          ...item,
          dedupeState: {
            version: 1 as const,
            urls: [item.url, item.originalUrl],
            stories: ["internal-story-key"],
            nearKeys: ["internal-near-key"],
            earliestPublishedAt: publishedAt,
            latestPublishedAt: publishedAt,
            representativeCollectedAt: collectedAt,
            latestCollectedAt: collectedAt
          }
        },
        ...bundle.items.slice(1)
      ]
    };

    const publicBundle = toPublicDataBundle(internalBundle);
    const snapshot = serializeDataSnapshot(internalBundle);
    const serializedBundle = JSON.parse(snapshot.body) as typeof publicBundle;
    const publicItem = publicBundle.items.find(({ id }) => id === item.id);
    const serializedItem = serializedBundle.items.find(({ id }) => id === item.id);

    assert.equal(internalBundle.items[0]?.dedupeState?.version, 1);
    assert.equal(publicItem && "dedupeState" in publicItem, false);
    assert.equal(serializedItem && "dedupeState" in serializedItem, false);
    assert.doesNotMatch(snapshot.body, /dedupeState|internal-story-key|internal-near-key/);
    assert.deepEqual(parseDataSnapshot(snapshot.body, snapshot.manifest), publicBundle);
  });

  it("rejects a content-addressed public snapshot containing internal dedupe state", async () => {
    const bundle = await getDataBundle();
    const item = bundle.items[0];
    assert.ok(item);
    const publishedAt = Date.parse(item.publishedAt);
    const leakedBody = `${JSON.stringify({
      ...bundle,
      items: [
        {
          ...item,
          dedupeState: {
            version: 1,
            urls: [item.url],
            stories: ["internal-story-key"],
            nearKeys: ["internal-near-key"],
            earliestPublishedAt: publishedAt,
            latestPublishedAt: publishedAt,
            representativeCollectedAt: Date.parse(item.collectedAt),
            latestCollectedAt: Date.parse(item.collectedAt)
          }
        },
        ...bundle.items.slice(1)
      ]
    })}\n`;
    const sha256 = getSha256(leakedBody);

    assert.throws(
      () =>
        parseDataSnapshot(leakedBody, {
          version: 1,
          objectKey: `snapshots/${sha256}.json`,
          collectedAt: bundle.collectionState.lastCollectedAt,
          sha256,
          byteLength: Buffer.byteLength(leakedBody, "utf8")
        }),
      /Internal dedupe state is not allowed/
    );
  });

  it("rejects a snapshot whose bytes do not match its manifest", async () => {
    const snapshot = serializeDataSnapshot(await getDataBundle());

    assert.throws(
      () => parseDataSnapshot(`${snapshot.body} `, snapshot.manifest),
      /size mismatch/
    );
  });

  it("rejects a manifest that points at the wrong content-addressed object", async () => {
    const snapshot = serializeDataSnapshot(await getDataBundle());

    assert.throws(
      () =>
        parseDataSnapshot(snapshot.body, {
          ...snapshot.manifest,
          objectKey: `${"snapshots/"}${"0".repeat(64)}.json`
        }),
      /object key/
    );
  });

  it("caches a valid R2 snapshot and revalidates it in the background after the TTL", async () => {
    const snapshot = serializeDataSnapshot(await getDataBundle());
    let now = 1_000;
    let requests = 0;
    let blockedRefresh: Promise<void> | null = null;
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      requests += 1;
      if (blockedRefresh) {
        await blockedRefresh;
      }
      const pathname = new URL(input instanceof Request ? input.url : input).pathname;
      if (pathname.endsWith("/current.json")) {
        return Response.json(snapshot.manifest);
      }
      if (pathname.endsWith(`/${snapshot.manifest.objectKey}`)) {
        return new Response(snapshot.body, { status: 200 });
      }
      return new Response(null, { status: 404 });
    };
    const loader = createRemoteDataLoader({
      baseUrl: "https://data.example.com",
      cacheTtlMs: 1_000,
      fetchImpl,
      now: () => now
    });

    const first = await loader.getDataBundle();
    const cached = await loader.getDataBundle();
    assert.equal(requests, 2);
    assert.strictEqual(cached, first);

    now += 1_001;
    let releaseRefresh = () => undefined as void;
    blockedRefresh = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    // The expired snapshot is served straight away even while R2 is still
    // answering, so no request pays for the round trip.
    const revalidating = await loader.getDataBundle();
    assert.strictEqual(revalidating, first);

    releaseRefresh();
    blockedRefresh = null;
    await loader.whenRefreshed();
    assert.equal(requests, 3);
    assert.strictEqual(await loader.getDataBundle(), first);
    assert.equal(loader.getStatus().stale, false);
  });

  it("starts one background refresh for every request that finds the cache expired", async () => {
    const snapshot = serializeDataSnapshot(await getDataBundle());
    let now = 1_000;
    let manifestRequests = 0;
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      const pathname = new URL(input instanceof Request ? input.url : input).pathname;
      if (pathname.endsWith("/current.json")) {
        manifestRequests += 1;
        return Response.json(snapshot.manifest);
      }
      return new Response(snapshot.body, { status: 200 });
    };
    const loader = createRemoteDataLoader({
      baseUrl: "https://data.example.com",
      cacheTtlMs: 1_000,
      fetchImpl,
      now: () => now
    });

    await loader.getDataBundle();
    now += 1_001;
    await Promise.all([
      loader.getDataBundle(),
      loader.getDataBundle(),
      loader.getDataBundle()
    ]);
    await loader.whenRefreshed();

    assert.equal(manifestRequests, 2);
  });

  it("downloads a new snapshot only when current.json changes", async () => {
    const bundle = await getDataBundle();
    const firstSnapshot = serializeDataSnapshot(bundle);
    const secondSnapshot = serializeDataSnapshot({
      ...bundle,
      collectionState: {
        ...bundle.collectionState,
        lastCollectedAt: "2026-07-15T12:00:00.000Z"
      }
    });
    let currentSnapshot = firstSnapshot;
    let now = 1_000;
    let requests = 0;
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      requests += 1;
      const pathname = new URL(input instanceof Request ? input.url : input).pathname;
      if (pathname.endsWith("/current.json")) {
        return Response.json(currentSnapshot.manifest);
      }
      const snapshot = [firstSnapshot, secondSnapshot].find(({ manifest }) =>
        pathname.endsWith(`/${manifest.objectKey}`)
      );
      return snapshot
        ? new Response(snapshot.body, { status: 200 })
        : new Response(null, { status: 404 });
    };
    const loader = createRemoteDataLoader({
      baseUrl: "https://data.example.com",
      cacheTtlMs: 1_000,
      fetchImpl,
      now: () => now
    });

    const first = await loader.getDataBundle();
    currentSnapshot = secondSnapshot;
    now += 1_001;
    const revalidating = await loader.getDataBundle();
    await loader.whenRefreshed();
    const refreshed = await loader.getDataBundle();

    assert.strictEqual(revalidating, first);
    assert.equal(requests, 4);
    assert.equal(
      refreshed.collectionState.lastCollectedAt,
      secondSnapshot.manifest.collectedAt
    );
  });

  it("serves the last valid snapshot when an R2 refresh fails", async () => {
    const snapshot = serializeDataSnapshot(await getDataBundle());
    let now = 1_000;
    let fail = false;
    const errors: string[] = [];
    const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
      if (fail) {
        return new Response(null, { status: 503 });
      }
      const pathname = new URL(input instanceof Request ? input.url : input).pathname;
      return pathname.endsWith("/current.json")
        ? Response.json(snapshot.manifest)
        : new Response(snapshot.body, { status: 200 });
    };
    const loader = createRemoteDataLoader({
      baseUrl: "https://data.example.com",
      cacheTtlMs: 1_000,
      fetchImpl,
      now: () => now,
      onRefreshError: (message) => errors.push(message)
    });

    const current = await loader.getDataBundle();
    now += 1_001;
    fail = true;
    const stale = await loader.getDataBundle();
    await loader.whenRefreshed();

    assert.strictEqual(stale, current);
    assert.equal(loader.getStatus().stale, true);
    assert.match(loader.getStatus().lastError ?? "", /status 503/);
    assert.equal(errors.length, 1);
    // A failed background refresh must not take the served snapshot down with
    // it: health reports the failure while the app keeps answering.
    assert.strictEqual(await loader.getDataBundle(), current);
  });

  it("waits for R2 only when it has no snapshot to serve yet", async () => {
    const loader = createRemoteDataLoader({
      baseUrl: "https://data.example.com",
      cacheTtlMs: 1_000,
      fetchImpl: async () => new Response(null, { status: 503 }),
      now: () => 1_000,
      onRefreshError: () => undefined
    });

    await assert.rejects(loader.getDataBundle(), /status 503/);
  });
});

function httpSnapshot(encoding: SnapshotEncoding, lastCollectedAt = "2026-07-17T00:00:00.000Z") {
  const snapshot = serializeDataSnapshot({
    items: [], issues: [], people: [],
    sources: [{ id: "official", name: "공식자료", type: "official", url: "https://example.org", enabled: true }],
    collectionState: { lastCollectedAt, lastRunStatus: "success", lastRunNewItems: 0, totalItems: 0 }
  });
  return { ...snapshot, encoding };
}

async function serveSnapshots(t: TestContext, initial: ReturnType<typeof httpSnapshot>) {
  let current = initial;
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url!);
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    if (request.url === "/current.json") return void response.end(JSON.stringify(current.manifest));
    if (request.url !== `/${current.manifest.objectKey}`) return void response.writeHead(404).end();
    const bytes = encodeSnapshotBody(current.body, current.encoding);
    if (current.encoding !== "identity") response.setHeader("Content-Encoding", current.encoding);
    response.setHeader("Content-Length", bytes.byteLength);
    response.end(bytes);
  });
  // The loader requires the localhost hostname for HTTP. Accept either loopback family.
  server.listen(0);
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://localhost:${address.port}`;
  return { baseUrl, paths, publish(snapshot: typeof current) { current = snapshot; } };
}

describe("v1 snapshots over HTTP", () => {
  for (const encoding of ["br", "gzip"] as const) {
    it(`decodes and caches a cold ${encoding} snapshot at its raw SHA-256 key`, async (t) => {
      const snapshot = httpSnapshot(encoding);
      const { baseUrl, paths } = await serveSnapshots(t, snapshot);
      const loader = createRemoteDataLoader({ baseUrl });
      const first = await loader.getDataBundle();
      assert.deepEqual(first, JSON.parse(snapshot.body));
      assert.strictEqual(await loader.getDataBundle(), first);
      assert.equal(loader.getStatus().stale, false);
      assert.deepEqual(paths, ["/current.json", `/snapshots/${getSha256(snapshot.body)}.json`]);
    });
  }

  it("refreshes a cached legacy snapshot to a new Brotli snapshot in the background", async (t) => {
    const legacy = httpSnapshot("identity");
    const compressed = httpSnapshot("br", "2026-07-18T00:00:00.000Z");
    const { baseUrl, publish, paths } = await serveSnapshots(t, legacy);
    let now = 1_000;
    const loader = createRemoteDataLoader({ baseUrl, cacheTtlMs: 1_000, now: () => now });
    const first = await loader.getDataBundle();
    assert.deepEqual(first, JSON.parse(legacy.body));
    publish(compressed);
    now += 1_001;
    assert.strictEqual(await loader.getDataBundle(), first);
    await loader.whenRefreshed();
    const updated = await loader.getDataBundle();
    assert.deepEqual(updated, JSON.parse(compressed.body));
    assert.strictEqual(await loader.getDataBundle(), updated);
    assert.equal(loader.getStatus().stale, false);
    assert.equal(loader.getStatus().snapshot, compressed.manifest.collectedAt);
    assert.deepEqual(paths, ["/current.json", `/${legacy.manifest.objectKey}`, "/current.json", `/${compressed.manifest.objectKey}`]);
  });

  it("rejects compressed responses with the wrong decoded length, checksum or schema", async (t) => {
    const snapshot = httpSnapshot("br");
    const { baseUrl, publish } = await serveSnapshots(t, snapshot);
    const loader = createRemoteDataLoader({ baseUrl });
    publish({ ...snapshot, body: snapshot.body + " " });
    await assert.rejects(loader.getDataBundle(), /size mismatch/);
    publish({ ...snapshot, body: snapshot.body.replace("success", "partial") });
    await assert.rejects(loader.getDataBundle(), /checksum mismatch/);
    const body = snapshot.body.replace('"enabled":true', '"enabled":null');
    const sha256 = getSha256(body);
    publish({ ...snapshot, body, manifest: { ...snapshot.manifest, sha256, objectKey: `snapshots/${sha256}.json` } });
    await assert.rejects(loader.getDataBundle(), { name: "ZodError" });
    assert.equal(loader.getStatus().snapshot, null);
  });
});
