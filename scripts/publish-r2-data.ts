import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { S3Client } from "@aws-sdk/client-s3";

import { serializeDataSnapshot } from "../lib/data-snapshot";
import {
  readCollectionState,
  readIssues,
  readItems,
  readPeople,
  readSources,
  readStoryClusters
} from "./data-io";
import { publishSnapshotBundle, resolveSnapshotEncoding } from "./r2-snapshot-upload";

function requireEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

async function publishR2Data(): Promise<void> {
  const accountId = requireEnvironment("CLOUDFLARE_ACCOUNT_ID");
  const bucket = requireEnvironment("R2_BUCKET_NAME");
  const accessKeyId = requireEnvironment("R2_ACCESS_KEY_ID");
  const secretAccessKey = requireEnvironment("R2_SECRET_ACCESS_KEY");
  // Fail on an unknown override before any data is read or uploaded.
  const encoding = resolveSnapshotEncoding(process.env.R2_SNAPSHOT_ENCODING);
  const [items, people, issues, sources, collectionState, storyClusters] = await Promise.all([
    readItems(),
    readPeople(),
    readIssues(),
    readSources(),
    readCollectionState(),
    readStoryClusters()
  ]);
  const { body, manifest } = serializeDataSnapshot({
    items,
    people,
    issues,
    sources,
    collectionState,
    storyClusters
  });
  const client = new S3Client({
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId, secretAccessKey },
    maxAttempts: 3
  });

  await publishSnapshotBundle({ client, bucket, body, manifest, encoding });
}

/**
 * True only when this file is the process entrypoint. Both paths are resolved
 * through realpath so a symlinked checkout or script still counts, while an
 * import (for example from a test) leaves the publish untouched.
 */
export function isExecutedDirectly(
  moduleUrl: string = import.meta.url,
  entrypoint: string | undefined = process.argv[1]
): boolean {
  if (!entrypoint) {
    return false;
  }
  try {
    return realpathSync(fileURLToPath(moduleUrl)) === realpathSync(entrypoint);
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  publishR2Data().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
