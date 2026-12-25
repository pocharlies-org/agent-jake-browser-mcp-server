/**
 * Who may approve a pairing, what a pairing token may connect as, and token
 * administration. The HTTP app runs in-process so the socket peer can be chosen.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { createHttpServer, type HttpServer } from '../src/http/server.ts';
import { logger } from '../src/utils/logger.ts';
import { offer } from './harness-helpers.js';

const wsPort = 23000 + Math.floor(Math.random() * 1000);
const UNBOUND = 'a'.repeat(64);
let dir: string;
let app: HttpServer;
let front: Server;
let base: string;
const logs: string[] = [];
const sockets: WebSocket[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ajb-sec-'));
  writeFileSync(join(dir, 'tokens.json'), JSON.stringify({ tokens: [{ token: UNBOUND, createdAt: '2026-01-01T00:00:00Z' }] }));
  vi.stubEnv('BROWSER_TOKEN_STORE', join(dir, 'tokens.json'));
  vi.stubEnv('BROWSER_ALLOW_PAIRING', 'true');
  vi.stubEnv('BROWSER_WS_HOST', '127.0.0.1');
  for (const level of ['info', 'warn'] as const) {
    vi.spyOn(logger, level).mockImplementation((...args: unknown[]) => void logs.push(args.join(' ')));
  }
  app = createHttpServer({ wsPort });
  front = createServer((req, res) => {
    const peer = req.headers['x-test-peer'];
    if (peer) Object.defineProperty(req.socket, 'remoteAddress', { value: peer, configurable: true });
    app.app(req, res);
  });
  await new Promise<void>((resolve) => front.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(front.address() as { port: number }).port}`;
});

afterAll(async () => {
  for (const socket of sockets) socket.terminate();
  front.closeAllConnections();
  front.close();
  await app.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: (await res.json()) as any };
}

async function pair(otp: string, connectionId: string): Promise<string> {
  await call('POST', '/pair/start', { otp, connectionId });
  await call('POST', '/pair/approve', { otp });
  return (await call('GET', `/pair/status?otp=${otp}`)).json.token;
}

function connect(token: string, connectionId?: string): Promise<WebSocket> {
  const query = new URLSearchParams(connectionId ? { connectionId } : {});
  const socket = new WebSocket(`ws://127.0.0.1:${wsPort}/?${query}`, offer(token));
  sockets.push(socket);
  return new Promise((resolve, reject) => {
    socket.on('open', () => resolve(socket));
    socket.on('error', reject);
  });
}

const connections = async () => (await call('GET', '/connections')).json.connections as Array<{ connectionId: string; open: boolean }>;

describe('approval is loopback only', () => {
  const outside = { 'x-test-peer': '10.42.0.7' };

  it('answers 403 from outside, even with a valid code', async () => {
    await call('POST', '/pair/start', { otp: 'OUTSIDE1', connectionId: 'c-out' });
    expect((await call('POST', '/pair/approve', { otp: 'OUTSIDE1' }, outside)).status).toBe(403);
    expect((await call('GET', '/pair/status?otp=OUTSIDE1')).json.state).toBe('pending');
  });

  it('ignores X-Forwarded-For', async () => {
    const spoofed = { ...outside, 'x-forwarded-for': '127.0.0.1' };
    expect((await call('POST', '/pair/approve', { otp: 'OUTSIDE1' }, spoofed)).status).toBe(403);
  });

  it('works over loopback, IPv4-mapped included', async () => {
    const res = await call('POST', '/pair/approve', { otp: 'OUTSIDE1' }, { 'x-test-peer': '::ffff:127.0.0.1' });
    expect(res.status).toBe(200);
  });

  it('keeps token administration off the network too', async () => {
    expect((await call('GET', '/admin/tokens', undefined, outside)).status).toBe(403);
    expect((await call('POST', '/admin/tokens/revoke', { id: 'x' }, outside)).status).toBe(403);
  });
});

describe('a token belongs to one connection id', () => {
  it('rejects /pair/start without connectionId', async () => {
    expect((await call('POST', '/pair/start', { otp: 'NOCONN01' })).status).toBe(400);
    expect((await call('POST', '/pair/start', { otp: 'NOCONN01', connectionId: 'x'.repeat(129) })).status).toBe(400);
  });

  it('rejects another connectionId and leaves the good connection open', async () => {
    const mine = await pair('MINE0001', 'c-mine');
    const theirs = await pair('THEIRS01', 'c-theirs');
    const good = await connect(mine, 'c-mine');
    await expect(connect(theirs, 'c-mine')).rejects.toThrow(/401/);
    await expect(connect(theirs)).rejects.toThrow(/401/);
    expect(good.readyState).toBe(WebSocket.OPEN);
    expect(await connections()).toMatchObject([{ connectionId: 'c-mine', open: true }]);
  });

  it('accepts an unbound token with a warning until the switch rejects it', async () => {
    const old = await connect(UNBOUND, 'c-old');
    expect(logs.join('\n')).toContain('Token not bound to a connection, accepted for now (connectionId="c-old")');
    old.close();
    vi.stubEnv('BROWSER_REJECT_UNBOUND_TOKENS', 'true');
    await expect(connect(UNBOUND, 'c-old')).rejects.toThrow(/401/);
    vi.stubEnv('BROWSER_REJECT_UNBOUND_TOKENS', '');
  });
});

describe('token administration', () => {
  it('lists without values, revokes without a restart and logs no secret', async () => {
    const token = await pair('REVOKE01', 'c-revoke');
    const socket = await connect(token, 'c-revoke');
    const closed = new Promise((resolve) => socket.on('close', resolve));

    const listed = await call('GET', '/admin/tokens');
    expect(JSON.stringify(listed.json)).not.toContain(token);
    const { id } = listed.json.tokens.find((t: { connectionId?: string }) => t.connectionId === 'c-revoke');

    expect((await call('POST', '/admin/tokens/revoke', { id })).status).toBe(200);
    await closed;
    await expect(connect(token, 'c-revoke')).rejects.toThrow(/401/);
    expect((await call('POST', '/admin/tokens/revoke', { id })).status).toBe(404);

    const text = logs.join('\n');
    expect(text).toContain('[pairing] approved (connectionId="c-revoke")');
    expect(text).toContain(`[tokens] revoked ${id} (connectionId="c-revoke")`);
    expect(text).toContain('Handshake rejected: missing or invalid token (connectionId="c-revoke")');
    for (const secret of [token, 'REVOKE01', UNBOUND]) expect(text).not.toContain(secret);
  });
});
