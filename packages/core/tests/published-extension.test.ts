/**
 * What the extension CI published: latest.json (read by the installed extensions' update check) and the zip /download
 * serves. The module reads a folder (dev) or the S3 bucket (production, INFRA-1727); the HTTP routes expose it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createRawHttp } from 'node:http';
import AdmZip from 'adm-zip';
import {
  extensionZipPath,
  publishedZipKey,
  readPublishedVersion,
  s3ExtensionSource,
  PUBLISHED_ZIP_NAME,
  type ExtensionSource,
} from '../src/published-extension.js';
import { createHttpServer, type HttpServer } from '../src/http/server.js';

const dir = () => mkdtempSync(join(tmpdir(), 'ajb-pub-'));
const LATEST = { version: '2.4.0.119', build: 119, sha: '1e729af', publishedAt: '2026-10-03T10:00:00Z' };

describe('readPublishedVersion', () => {
  it('reads a published build', () => {
    const d = dir();
    writeFileSync(join(d, 'latest.json'), JSON.stringify({ ...LATEST, extra: 'ignored' }));
    expect(readPublishedVersion(d)).toEqual(LATEST);
  });

  it('reads nothing when nothing or garbage was published', () => {
    expect(readPublishedVersion(dir())).toBeNull();
    const d = dir();
    writeFileSync(join(d, 'latest.json'), '{not json');
    expect(readPublishedVersion(d)).toBeNull();
    writeFileSync(join(d, 'latest.json'), JSON.stringify({ ...LATEST, build: '119' }));
    expect(readPublishedVersion(d)).toBeNull();
  });
});

describe('extensionZipPath', () => {
  it('prefers an explicit BROWSER_EXTENSION_ZIP, then the published zip, then the image one', () => {
    const d = dir();
    expect(extensionZipPath({ BROWSER_EXTENSION_ZIP: '/x.zip' }, d)).toBe('/x.zip');
    expect(extensionZipPath({}, d)).toBe('/app/extension/agent-jake-browser-extension.zip');
    writeFileSync(join(d, PUBLISHED_ZIP_NAME), 'zip');
    expect(extensionZipPath({}, d)).toBe(join(d, PUBLISHED_ZIP_NAME));
  });
});

describe('GET /download/latest.json and /download', () => {
  let published: string;
  let http: HttpServer;
  let base: string;
  const prevZip = process.env.BROWSER_EXTENSION_ZIP;
  beforeAll(async () => {
    delete process.env.BROWSER_EXTENSION_ZIP;
    published = dir();
    http = createHttpServer({ port: 0, wsPort: 0, extensionDir: published });
    base = `http://127.0.0.1:${((await http.listen()).address() as { port: number }).port}`;
  });
  afterAll(async () => {
    await http.close();
    rmSync(published, { recursive: true, force: true });
    if (prevZip !== undefined) process.env.BROWSER_EXTENSION_ZIP = prevZip;
  });

  it('is a 404 with nothing published, and also for a malformed file', async () => {
    expect((await fetch(`${base}/download/latest.json`)).status).toBe(404);
    writeFileSync(join(published, 'latest.json'), '{not json');
    expect((await fetch(`${base}/download/latest.json`)).status).toBe(404);
  });

  it('serves the published build, uncached, readable from the extension origin, and points at the update artifact', async () => {
    writeFileSync(join(published, 'latest.json'), JSON.stringify(LATEST));
    const res = await fetch(`${base}/download/latest.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(await res.json()).toEqual({ ...LATEST, download: '/download/artifact.zip' });
  });

  it('/download/artifact.zip is a JSON 404 while nothing is published (no image fallback)', async () => {
    const res = await fetch(`${base}/download/artifact.zip`);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(await res.json()).toEqual({ error: 'no extension artifact published on this server' });
  });

  it('/download serves the published zip as soon as it appears, without a restart', async () => {
    writeFileSync(join(published, PUBLISHED_ZIP_NAME), 'published-zip-bytes');
    const res = await fetch(`${base}/download`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('published-zip-bytes');
  });

  it('/download/artifact.zip serves the published bytes untouched, even with BROWSER_PUBLIC_WS_URL set', async () => {
    const prevWs = process.env.BROWSER_PUBLIC_WS_URL;
    process.env.BROWSER_PUBLIC_WS_URL = 'wss://browser-mcp.example/ws';
    try {
      const bytes = Buffer.from([0x50, 0x4b, 0x05, 0x06, ...Array(18).fill(0)]);
      writeFileSync(join(published, PUBLISHED_ZIP_NAME), bytes);
      const res = await fetch(`${base}/download/artifact.zip`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('application/zip');
      expect(res.headers.get('cache-control')).toBe('no-cache');
      expect(res.headers.get('access-control-allow-origin')).toBe('*');
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);
    } finally {
      if (prevWs === undefined) delete process.env.BROWSER_PUBLIC_WS_URL;
      else process.env.BROWSER_PUBLIC_WS_URL = prevWs;
    }
  });
});

/**
 * INFRA-1727: in production the published build lives in the OVH bucket (keys
 * `extension/latest.json` and `extension/builds/<build>/<zip>`), not on the PVC.
 */
const LATEST_JSON = Buffer.from(JSON.stringify(LATEST), 'utf-8');
const S3_ENV = { BROWSER_EXTENSION_S3_BUCKET: 'agent-jake-pocharlies' };
const accessDenied = () => Object.assign(new Error('AccessDenied'), { name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });

/** Simulated GetObject: key -> bytes; an Error value throws; an absent key is a 404 NoSuchKey. */
function fakeS3(responses: Record<string, Uint8Array | Error>) {
  const calls: string[] = [];
  return {
    calls,
    async send(command: { input: { Key?: string } }) {
      const key = command.input.Key as string;
      calls.push(key);
      const r = responses[key];
      if (r instanceof Error) throw r;
      if (r === undefined) throw Object.assign(new Error('NotFound'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
      return { Body: { transformToByteArray: async () => r } };
    },
  };
}

describe('s3ExtensionSource', () => {
  it('reads a valid latest.json and caches it for ~60s', async () => {
    const client = fakeS3({ 'extension/latest.json': LATEST_JSON });
    const src = s3ExtensionSource(S3_ENV, client);
    expect(await src.latest()).toEqual(LATEST);
    expect(await src.latest()).toEqual(LATEST);
    expect(client.calls.filter((k) => k === 'extension/latest.json')).toHaveLength(1);
  });

  it('invalid content and a missing key read as nothing published; a 403 is a source failure', async () => {
    const garbage = s3ExtensionSource(S3_ENV, fakeS3({ 'extension/latest.json': Buffer.from('{not json') }));
    expect(await garbage.latest()).toBeNull();
    const badBuild = s3ExtensionSource(S3_ENV, fakeS3({ 'extension/latest.json': Buffer.from(JSON.stringify({ ...LATEST, build: '119' })) }));
    expect(await badBuild.latest()).toBeNull();
    const missing = s3ExtensionSource(S3_ENV, fakeS3({}));
    expect(await missing.latest()).toBeNull();
    const denied = s3ExtensionSource(S3_ENV, fakeS3({ 'extension/latest.json': accessDenied() }));
    await expect(denied.latest()).rejects.toThrow();
  });

  it('serves the zip of the published build byte-identical, cached per immutable build key', async () => {
    expect(publishedZipKey(256)).toBe(`extension/builds/256/${PUBLISHED_ZIP_NAME}`);
    const zip = Buffer.from('s3-published-zip');
    const client = fakeS3({ 'extension/latest.json': LATEST_JSON, [publishedZipKey(LATEST.build)]: zip });
    const src = s3ExtensionSource(S3_ENV, client);
    expect((await src.zip(LATEST.build)).equals(zip)).toBe(true);
    expect((await src.zip(LATEST.build)).equals(zip)).toBe(true);
    expect(client.calls.filter((k) => k === publishedZipKey(LATEST.build))).toHaveLength(1);
  });

  it('a zip missing from the bucket is a source failure, never a silent fallback', async () => {
    const src = s3ExtensionSource(S3_ENV, fakeS3({ 'extension/latest.json': LATEST_JSON }));
    await expect(src.zip(LATEST.build)).rejects.toThrow();
  });
});

async function s3Server(source?: ExtensionSource): Promise<{ http: HttpServer; base: string }> {
  const http = createHttpServer({ port: 0, wsPort: 0, extensionSource: source });
  const base = `http://127.0.0.1:${((await http.listen()).address() as { port: number }).port}`;
  return { http, base };
}
const okSource = (): ExtensionSource => ({ latest: async () => LATEST, zip: async () => Buffer.from('s3-zip-bytes') });
const failingSource = (): ExtensionSource => ({
  latest: async () => { throw new Error('S3 down'); },
  zip: async () => { throw new Error('S3 down'); },
});
const emptySource = (): ExtensionSource => ({ latest: async () => null, zip: async () => Buffer.from('unused') });

describe('HTTP routes served from the S3 source', () => {
  let http: HttpServer;
  let base: string;
  const prevBucket = process.env.BROWSER_EXTENSION_S3_BUCKET;

  beforeAll(async () => {
    delete process.env.BROWSER_EXTENSION_S3_BUCKET;
    ({ http, base } = await s3Server(okSource()));
  });
  afterAll(async () => {
    await http.close();
    if (prevBucket !== undefined) process.env.BROWSER_EXTENSION_S3_BUCKET = prevBucket;
  });

  it('/download/latest.json answers from S3, pointing at the update artifact', async () => {
    const res = await fetch(`${base}/download/latest.json`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ...LATEST, download: '/download/artifact.zip' });
  });

  it('/download/artifact.zip serves the build zip byte-identical', async () => {
    const res = await fetch(`${base}/download/artifact.zip`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(Buffer.from(await res.arrayBuffer()).toString()).toBe('s3-zip-bytes');
  });

  it('/download injects config.json into the downloaded buffer', async () => {
    const prevWs = process.env.BROWSER_PUBLIC_WS_URL;
    process.env.BROWSER_PUBLIC_WS_URL = 'wss://browser.example/ws';
    try {
      const template = new AdmZip();
      template.addFile('manifest.json', Buffer.from('{"manifest_version":3,"name":"agent-jake"}'));
      const { http: h, base: b } = await s3Server({ latest: async () => LATEST, zip: async () => template.toBuffer() });
      const res = await fetch(`${b}/download`);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-disposition')).toContain(PUBLISHED_ZIP_NAME);
      const served = new AdmZip(Buffer.from(await res.arrayBuffer()));
      expect(JSON.parse(String(served.getEntry('config.json')?.getData()))).toEqual({
        version: 1,
        wsUrl: 'wss://browser.example/ws',
      });
      await h.close();
    } finally {
      if (prevWs === undefined) delete process.env.BROWSER_PUBLIC_WS_URL;
      else process.env.BROWSER_PUBLIC_WS_URL = prevWs;
    }
  });

  it('S3 failures are a 503 on all three routes, never the image zip', async () => {
    const { http: h, base: b } = await s3Server(failingSource());
    for (const route of ['/download/latest.json', '/download/artifact.zip', '/download']) {
      expect((await fetch(`${b}${route}`)).status).toBe(503);
    }
    await h.close();
  });

  it('nothing published in the bucket is a 404, not a fallback', async () => {
    const { http: h, base: b } = await s3Server(emptySource());
    expect((await fetch(`${b}/download/latest.json`)).status).toBe(404);
    expect((await fetch(`${b}/download/artifact.zip`)).status).toBe(404);
    expect((await fetch(`${b}/download`)).status).toBe(404);
    await h.close();
  });

  it('BROWSER_EXTENSION_S3_BUCKET alone selects the S3 source', async () => {
    const storage = createRawHttp((req, res) => {
      // The SDK appends ?x-id=GetObject to the request URL.
      if (new URL(req.url ?? '/', 'http://x').pathname === '/wiring-bucket/extension/latest.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(LATEST_JSON);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => storage.listen(0, '127.0.0.1', resolve));
    const prev = { ...process.env };
    process.env.BROWSER_EXTENSION_S3_BUCKET = 'wiring-bucket';
    process.env.BROWSER_EXTENSION_S3_ENDPOINT = `http://127.0.0.1:${(storage.address() as { port: number }).port}`;
    process.env.BROWSER_EXTENSION_S3_REGION = 'sbg';
    process.env.AWS_ACCESS_KEY_ID = 'test';
    process.env.AWS_SECRET_ACCESS_KEY = 'test';
    try {
      const { http: h, base: b } = await s3Server();
      const res = await fetch(`${b}/download/latest.json`);
      expect(res.status).toBe(200);
      expect((await res.json()).build).toBe(LATEST.build);
      await h.close();
    } finally {
      for (const k of ['BROWSER_EXTENSION_S3_BUCKET', 'BROWSER_EXTENSION_S3_ENDPOINT', 'BROWSER_EXTENSION_S3_REGION', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY']) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
      storage.close();
    }
  });
});
