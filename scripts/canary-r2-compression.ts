import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client,
  type HeadObjectCommandOutput
} from "@aws-sdk/client-s3";

import { parseDataSnapshot, serializeDataSnapshot, type DataSnapshotManifest } from "../lib/data-snapshot";
import type { DataBundle } from "../lib/schema";
import {
  encodeSnapshotBody, normalizeStoredEncoding, readStoredBody, verifySnapshotHead, verifyStoredSnapshot
} from "./r2-snapshot-upload";

type Encoding = "br" | "gzip";
type CanaryArgs = { encodings: Encoding[]; keep: boolean };
type Command = DeleteObjectCommand | GetObjectCommand | HeadObjectCommand | PutObjectCommand;
type CanaryClient = {
  send(command: Command): Promise<Partial<HeadObjectCommandOutput> & { Body?: unknown }>;
};
const defaultBaseUrl = "https://data.k-football-radar.app";

export function parseCanaryArgs(args: string[]): CanaryArgs {
  const { values } = parseArgs({
    args,
    options: {
      encodings: { type: "string", default: "br,gzip" },
      keep: { type: "boolean", default: false }
    }
  });
  const encodings = values.encodings.split(",").map((s) => s.trim());
  if (!encodings.every((e): e is Encoding => e === "br" || e === "gzip")) {
    throw new Error("--encodings accepts br,gzip, br or gzip");
  }
  return { encodings: [...new Set(encodings)], keep: values.keep };
}

export function buildCanaryBundle(): DataBundle {
  return {
    items: [],
    issues: [],
    people: [],
    storyClusters: { version: 1, clusters: [] },
    sources: [{
      id: "canary", name: "압축 확인", type: "official", url: "https://example.org", enabled: true
    }],
    collectionState: {
      lastCollectedAt: "2026-01-01T00:00:00.000Z", lastRunStatus: "success",
      lastRunNewItems: 0, totalItems: 0
    }
  };
}

function publicBaseUrl(value: string): URL {
  const url = new URL(value.trim() || defaultBaseUrl);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("RADAR_DATA_BASE_URL requires HTTPS or local HTTP");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("RADAR_DATA_BASE_URL cannot contain credentials, query or fragment");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

const profiles = {
  node: { Accept: "application/json" },
  compressed: { Accept: "application/json", "Accept-Encoding": "gzip, br" },
  identity: { Accept: "application/json", "Accept-Encoding": "identity" }
};

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function checkHttp(
  profile: keyof typeof profiles, url: URL, fetchImpl: typeof fetch,
  manifest: DataSnapshotManifest, compressed: Buffer
) {
  let observed = "";
  try {
    const response = await fetchImpl(url, {
      headers: profiles[profile],
      cache: profile === "compressed" ? "default" : "no-store",
      signal: AbortSignal.timeout(30_000)
    });
    const encoding = response.headers.get("content-encoding");
    observed = [
      `HTTP ${response.status}`,
      `content-encoding=${encoding ?? "(none)"}`,
      `cf-cache-status=${response.headers.get("cf-cache-status") ?? "(none)"}`,
      `etag=${response.headers.get("etag") ?? "(none)"}`
    ].join(" ");
    if (!response.ok) {
      await response.body?.cancel();
      return { ok: false, detail: observed };
    }
    if (profile === "identity") {
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.equals(compressed)) {
        return { ok: false, detail: `${observed} | encoded bytes passed through, raw SHA-256 mismatch` };
      }
      parseDataSnapshot(bytes.toString("utf8"), manifest);
      const delivery = encoding && encoding !== "identity"
        ? "edge sent encoded bytes, Node decoded"
        : "edge served identity bytes";
      return { ok: true, detail: `${observed} | ${delivery}, raw SHA-256 matches` };
    }
    parseDataSnapshot(await response.text(), manifest);
    return { ok: true, detail: `${observed} | decoded snapshot verified` };
  } catch (error) {
    return { ok: false, detail: `${observed} ${message(error)}`.trim() };
  }
}

export async function runCanaryCheck({
  encodings, keep, client, bucket, baseUrl = defaultBaseUrl, fetchImpl = fetch, log = console.log
}: CanaryArgs & {
  client: CanaryClient; bucket: string; baseUrl?: string; fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}) {
  const base = publicBaseUrl(baseUrl);
  const { body, manifest } = serializeDataSnapshot(buildCanaryBundle());
  const prefix = `canary/compression-check-${Date.now()}-${randomBytes(12).toString("hex")}`;
  const results = [];
  for (const encoding of encodings) {
    const key = `${prefix}-${encoding}.json`;
    const url = new URL(key, base);
    const object = { Bucket: bucket, Key: key };
    const compressed = encodeSnapshotBody(body, encoding);
    let passed = false;
    let s3Get: "skipped" | "passed" | "failed" = "skipped";
    let cleanup: "deleted" | "kept" | "failed" = "failed";
    try {
      await client.send(new PutObjectCommand({
        ...object, Body: compressed, ContentType: "application/json; charset=utf-8",
        ContentEncoding: encoding, CacheControl: "public, max-age=31536000, immutable",
        Metadata: {
          sha256: manifest.sha256, collectedat: manifest.collectedAt, rawbytes: String(manifest.byteLength), encoding
        }
      }));
      const headObject = await client.send(new HeadObjectCommand(object));
      const expected = { manifest, encoding, encodedByteLength: compressed.byteLength, reusedExistingObject: false };
      const head = verifySnapshotHead(headObject, expected);
      log(`${encoding} HEAD verified ${head.contentLength} stored bytes`);
      s3Get = "failed";
      const getObject = await client.send(new GetObjectCommand(object));
      if (normalizeStoredEncoding(getObject.ContentEncoding) !== head.encoding) {
        throw new Error(`GET Content-Encoding ${getObject.ContentEncoding ?? "(none)"} differs from HEAD ${head.encoding}`);
      }
      verifyStoredSnapshot(await readStoredBody(getObject.Body), head, manifest);
      s3Get = "passed";
      log(`${encoding} GET verified stored bytes and raw SHA-256`);
      passed = true;
      // The first two requests to this unique URL can use the edge cache.
      for (const [profile, label] of [
        ["compressed", "compressed initial"], ["compressed", "compressed repeat"],
        ["node", "node"], ["identity", "identity"]
      ] as const) {
        const check = await checkHttp(profile, url, fetchImpl, manifest, compressed);
        log(`${encoding} ${label}: ${check.detail}`);
        if (profile !== "identity" && !check.ok) passed = false;
      }
    } catch (error) {
      log(`${encoding} failed: ${message(error)}`);
      passed = false;
    } finally {
      // A lost PUT acknowledgement may still leave an object in R2.
      if (keep) {
        cleanup = "kept";
      } else {
        try {
          await client.send(new DeleteObjectCommand(object));
          cleanup = "deleted";
          log(`Deleted ${key}`);
        } catch (error) {
          log(`Cleanup failed for ${key}: ${message(error)}`);
        }
      }
      if (cleanup !== "deleted") {
        log(`Check ${url.href} | raw SHA-256=${manifest.sha256} raw byteLength=${manifest.byteLength}`);
        log(`Cleanup: AWS_ACCESS_KEY_ID="$R2_ACCESS_KEY_ID" AWS_SECRET_ACCESS_KEY="$R2_SECRET_ACCESS_KEY" aws s3api delete-object --region auto --endpoint-url "https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com" --bucket "$R2_BUCKET_NAME" --key '${key}'`);
      }
    }
    results.push({ encoding, key, s3Get, passed, cleanup });
  }
  const passing = results.filter((row) => row.passed).map((row) => row.encoding);
  const recommended = (["br", "gzip"] as const).find((encoding) => passing.includes(encoding));
  log("encoding | S3 GET | verification | cleanup");
  for (const { encoding, s3Get, passed, cleanup } of results) {
    log(`${encoding} | ${s3Get} | ${passed ? "PASS" : "FAIL"} | ${cleanup}`);
  }
  log(`Recommendation: ${recommended ?? "fallback to app-first v2"}`);
  return { results, recommended, ok: results.every((result) => result.passed && result.cleanup !== "failed") };
}

function requiredEnv(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main() {
  const args = parseCanaryArgs(process.argv.slice(2));
  const accountId = requiredEnv("CLOUDFLARE_ACCOUNT_ID");
  const bucket = requiredEnv("R2_BUCKET_NAME");
  const client = new S3Client({
    region: "auto", endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: requiredEnv("R2_ACCESS_KEY_ID"),
      secretAccessKey: requiredEnv("R2_SECRET_ACCESS_KEY")
    }
  });
  try {
    const result = await runCanaryCheck({ ...args, client, bucket, baseUrl: process.env.RADAR_DATA_BASE_URL });
    if (!result.ok) process.exitCode = 1;
  } finally {
    client.destroy();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(message(error));
    process.exitCode = 1;
  });
}
