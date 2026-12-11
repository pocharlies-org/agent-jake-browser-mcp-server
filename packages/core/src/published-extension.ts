/**
 * The extension build the CI published after a merge to master of
 * agent-jake-browser-mcp-extension: `latest.json` describes it and the zip is what
 * /download serves. Every installed extension reads latest.json when the browser starts and
 * every 30 minutes, and tells its user when a newer build exists.
 *
 * Production reads both from the OVH bucket (INFRA-1727, BROWSER_EXTENSION_S3_BUCKET); dev and
 * tests read the folder the CI wrote into the pod (BROWSER_EXTENSION_DIR). A missing or
 * malformed latest.json reads as "nothing published" in either source.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';

export const PUBLISHED_ZIP_NAME = 'agent-jake-browser-extension.zip';

export interface PublishedVersion {
  /** Manifest version, e.g. "2.4.0.118". */
  version: string;
  /** Monotonic build number on main (commit count): what extensions compare. */
  build: number;
  sha: string;
  publishedAt: string;
}

/** The one latest.json contract (INFRA-1727): extra fields (zipSha256) are ignored, never required. */
function parsePublishedVersion(raw: unknown): PublishedVersion | null {
  const o = raw as Partial<PublishedVersion> | null;
  if (!o || typeof o.version !== 'string' || !o.version) return null;
  if (typeof o.build !== 'number' || !Number.isInteger(o.build) || o.build < 1) return null;
  if (typeof o.sha !== 'string' || typeof o.publishedAt !== 'string') return null;
  return { version: o.version, build: o.build, sha: o.sha, publishedAt: o.publishedAt };
}

export function readPublishedVersion(dir: string): PublishedVersion | null {
  try {
    return parsePublishedVersion(JSON.parse(readFileSync(path.join(dir, 'latest.json'), 'utf-8')));
  } catch {
    return null;
  }
}

/** The zip /download serves: an explicit BROWSER_EXTENSION_ZIP, else the published one, else the image's. */
export function extensionZipPath(env: NodeJS.ProcessEnv, dir: string): string {
  if (env.BROWSER_EXTENSION_ZIP) return env.BROWSER_EXTENSION_ZIP;
  const published = path.join(dir, PUBLISHED_ZIP_NAME);
  return existsSync(published) ? published : '/app/extension/agent-jake-browser-extension.zip';
}

/** Where the extension repo's publish job writes (INFRA-1727): `extension/latest.json` + one immutable zip per build. */
const S3_PREFIX = 'extension/';
const LATEST_TTL_MS = 60_000;

export function publishedZipKey(build: number): string {
  return `${S3_PREFIX}builds/${build}/${PUBLISHED_ZIP_NAME}`;
}

/** The published build, from the bucket (production) or the folder (dev). */
export interface ExtensionSource {
  /** null = nothing published; a throw = the source failed, and /download must answer 503, never fall back. */
  latest(): Promise<PublishedVersion | null>;
  /** The exact bytes the CI published for that build; a throw = source failure. */
  zip(build: number): Promise<Buffer>;
}

/** The narrow GetObject surface this module uses; S3Client satisfies it, tests inject a fake. */
interface GetObjectClient {
  send(command: GetObjectCommand): Promise<{ Body?: unknown }>;
}

export function s3ExtensionSource(
  env: NodeJS.ProcessEnv,
  client: GetObjectClient = new S3Client({
    region: env.BROWSER_EXTENSION_S3_REGION || 'sbg',
    ...(env.BROWSER_EXTENSION_S3_ENDPOINT ? { endpoint: env.BROWSER_EXTENSION_S3_ENDPOINT, forcePathStyle: true } : {}),
  }),
): ExtensionSource {
  const bucket = env.BROWSER_EXTENSION_S3_BUCKET as string;

  async function getObject(key: string): Promise<Buffer | null> {
    try {
      const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const body = out.Body as { transformToByteArray?: () => Promise<Uint8Array> } | undefined;
      if (!body?.transformToByteArray) throw new Error(`S3 GetObject returned no body for ${key}`);
      return Buffer.from(await body.transformToByteArray());
    } catch (err) {
      // OVH answers 403 AccessDenied (not 404) for a missing key without ListBucket, and the
      // server's subuser has no ListBucket: only a real NoSuchKey reads as "nothing published";
      // a 403 is a source failure (503), never a silent fallback to the image's zip.
      const e = err as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (e.name === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) return null;
      throw err;
    }
  }

  let latestCache: { at: number; value: PublishedVersion | null } | null = null;
  // shortcut: zips are cached unbounded per build; one pod lives days and the publish job adds one build per merge.
  const zipCache = new Map<number, Buffer>();

  return {
    async latest() {
      if (latestCache && Date.now() - latestCache.at < LATEST_TTL_MS) return latestCache.value;
      const raw = await getObject(`${S3_PREFIX}latest.json`);
      let value: PublishedVersion | null = null;
      if (raw !== null) {
        try {
          value = parsePublishedVersion(JSON.parse(raw.toString('utf-8')));
        } catch {
          value = null;
        }
      }
      latestCache = { at: Date.now(), value };
      return value;
    },
    async zip(build) {
      const cached = zipCache.get(build);
      if (cached) return cached;
      const bytes = await getObject(publishedZipKey(build));
      if (bytes === null) throw new Error(`published zip missing in S3: ${publishedZipKey(build)}`);
      zipCache.set(build, bytes);
      return bytes;
    },
  };
}
