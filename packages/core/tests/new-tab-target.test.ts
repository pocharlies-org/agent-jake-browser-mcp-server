/**
 * INFRA-1726: browser_new_tab opens in an existing window and in a named Chrome profile.
 * C1 windowId reaches the extension and the answer states it; C3 list_connections names the profile;
 * C4 an explicit profile routes there, or says it is unavailable; C5 the answer states profile + window;
 * C6 callers without the new fields keep the old behaviour. Legacy endpoint (the deployed one) and
 * negotiated endpoint (/ws/harness, browser-harness-v3).
 *
 * Profile precedence: the name the browser declares (handshake label / hello profileName) is the Chrome
 * profile; the deployment label (AGENT_BROWSER_CONNECTION_LABELS) is a connection alias that still
 * routes but never overwrites what the browser says about itself.
 */
import { afterEach, afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { createHttpServer, type HttpServer } from '../src/http/server.js';
import { TOKEN, offer, ready, type TestClient } from './harness-helpers.js';

const CLOUDBLUE = 'a1b2c3d4-0001-4000-8000-0000000000c1';
const PERSONAL = 'a1b2c3d4-0002-4000-8000-0000000000c2';
const UNLABELED = 'a1b2c3d4-0003-4000-8000-0000000000c3';
const LABELS = { [UNLABELED]: 'work' };

const sockets: WebSocket[] = [];
const open: TestClient[] = [];
const prevToken = process.env.BROWSER_WS_TOKEN;

const wsPortOf = (http: HttpServer) => (http.context.wsServer.server.address() as AddressInfo).port;

/** Legacy fake extension: records commands, answers new_tab with the tab in the window it was given. */
async function connectExtension(http: HttpServer, connectionId: string, label?: string) {
  const query = new URLSearchParams({ connectionId, ...(label ? { label } : {}) });
  const socket = new WebSocket(`ws://127.0.0.1:${wsPortOf(http)}/?${query}`, offer(TOKEN));
  sockets.push(socket);
  const messages: Array<Record<string, any>> = [];
  socket.on('message', (data) => {
    const m = JSON.parse(data.toString());
    // The server probes browser_list_tabs once per connection (windowPerSession). Routing noise, not a command.
    if (m.type === 'browser_list_tabs') {
      socket.send(JSON.stringify({ id: m.id, success: true, result: { tabs: [], closeById: true } }));
      return;
    }
    messages.push(m);
    const windowId = typeof m.payload?.windowId === 'number' ? m.payload.windowId : 900;
    socket.send(JSON.stringify({ id: m.id, success: true, result: { tab: { id: 7, windowId } } }));
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.once('open', () => resolve());
  });
  return { socket, messages };
}

const ACCEPT = 'application/json, text/event-stream';
const payload = (text: string): any => {
  const t = text.trim();
  if (t.startsWith('{')) return JSON.parse(t);
  const line = t.split('\n').find((l) => l.startsWith('data:'));
  return line ? JSON.parse(line.slice(5)) : null;
};

async function mcpSession(base: string) {
  const post = (body: unknown, sid?: string) =>
    fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: ACCEPT, ...(sid ? { 'mcp-session-id': sid } : {}) }, body: JSON.stringify(body) });
  const init = await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'vitest', version: '1' } } });
  const sid = init.headers.get('mcp-session-id')!;
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid);
  let n = 1;
  return async (name: string, args: Record<string, unknown> = {}) => {
    n += 1;
    const res = await post({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name, arguments: args } }, sid);
    return payload(await res.text()).result;
  };
}

const textOf = (r: any) => r.content[0].text as string;

let legacy: HttpServer;
let legacyBase: string;

beforeAll(async () => {
  process.env.BROWSER_WS_TOKEN = TOKEN;
  legacy = createHttpServer({ port: 0, wsPort: 0, connectionLabels: LABELS });
  legacyBase = `http://127.0.0.1:${((await legacy.listen()).address() as AddressInfo).port}`;
});
afterAll(async () => {
  for (const s of sockets.splice(0)) s.close();
  for (const c of open.splice(0)) c.close();
  await legacy.close();
  await negotiated.close();
  if (prevToken === undefined) delete process.env.BROWSER_WS_TOKEN;
  else process.env.BROWSER_WS_TOKEN = prevToken;
});
afterEach(() => {
  for (const s of sockets.splice(0)) s.close();
  for (const c of open.splice(0)) c.close();
});

describe('browser_new_tab on the legacy endpoint (the deployed one)', () => {
  it('C1: a named existing window reaches the extension and the answer states it', async () => {
    const { messages } = await connectExtension(legacy, CLOUDBLUE, 'CloudBlue');
    const call = await mcpSession(legacyBase);
    const result = await call('browser_new_tab', { url: 'https://example.com/a', windowId: 42 });
    expect(result.isError).toBeUndefined();
    const cmd = messages.find((m) => m.type === 'browser_new_tab');
    expect(cmd?.payload?.windowId).toBe(42);
    expect(textOf(result)).toContain('window 42');
  });

  it('C3: browser_list_connections says which Chrome profile each connection is', async () => {
    await connectExtension(legacy, CLOUDBLUE, 'CloudBlue');
    await connectExtension(legacy, UNLABELED);
    const call = await mcpSession(legacyBase);
    const rows = JSON.parse(textOf(await call('browser_list_connections')));
    const byId = Object.fromEntries(rows.map((r: any) => [r.connectionId, r]));
    expect(byId[CLOUDBLUE].profile).toBe('CloudBlue');
    // nothing declared by the browser: the deployment label names it
    expect(byId[UNLABELED].profile).toBe('work');
  });

  it('C4: an explicit profile opens there; an unavailable profile says so instead of opening elsewhere', async () => {
    const cloud = await connectExtension(legacy, CLOUDBLUE, 'CloudBlue');
    const personal = await connectExtension(legacy, PERSONAL, 'personal');
    const call = await mcpSession(legacyBase);

    const ok = await call('browser_new_tab', { url: 'https://example.com/b', profile: 'personal' });
    expect(ok.isError).toBeUndefined();
    expect(personal.messages.some((m) => m.type === 'browser_new_tab')).toBe(true);
    expect(cloud.messages.some((m) => m.type === 'browser_new_tab')).toBe(false);
    expect(textOf(ok)).toContain('personal');

    const miss = await call('browser_new_tab', { url: 'https://example.com/c', profile: 'ghost' });
    expect(miss.isError).toBe(true);
    expect(textOf(miss)).toMatch(/not available|No browser connection/i);
    expect(textOf(miss)).toContain('ghost');
    expect(personal.messages.some((m) => m.payload?.url === 'https://example.com/c')).toBe(false);
    expect(cloud.messages.some((m) => m.payload?.url === 'https://example.com/c')).toBe(false);
  });

  it('C5: the answer states the profile and the window without being asked', async () => {
    await connectExtension(legacy, CLOUDBLUE, 'CloudBlue');
    const call = await mcpSession(legacyBase);
    const result = await call('browser_new_tab', { url: 'https://example.com/d', windowId: 7 });
    expect(textOf(result)).toContain('CloudBlue');
    expect(textOf(result)).toContain('window 7');
  });

  it('C5: a connection named only by the deployment label still states the profile in the answer', async () => {
    // UNLABELED declares no handshake label; AGENT_BROWSER_CONNECTION_LABELS names it "work".
    // The answer must say the profile the call ran on, not only when the browser declared one.
    await connectExtension(legacy, UNLABELED);
    const call = await mcpSession(legacyBase);
    const result = await call('browser_new_tab', { url: 'https://example.com/f', windowId: 8 });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toContain('profile "work"');
    expect(textOf(result)).toContain('window 8');
  });

  it('C6: a caller without the new fields gets the old behaviour: one tab, no error', async () => {
    const { messages } = await connectExtension(legacy, CLOUDBLUE, 'CloudBlue');
    const call = await mcpSession(legacyBase);
    const result = await call('browser_new_tab', { url: 'https://example.com/e' });
    expect(result.isError).toBeUndefined();
    const cmd = messages.find((m) => m.type === 'browser_new_tab');
    expect(cmd?.payload).toEqual({ url: 'https://example.com/e', switchTo: false });
    expect(textOf(result)).toContain('Opened new tab (id: 7)');
  });
});

let negotiated: HttpServer;
let negotiatedBase: string;

beforeAll(async () => {
  negotiated = createHttpServer({
    port: 0,
    wsPort: 0,
    connectionLabels: LABELS,
    harness: { port: 0, house: 'house-a', verifier: () => 'alice' },
  });
  const listener = await negotiated.listen();
  negotiatedBase = `http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`;
  await negotiated.harness!.listening;
});

const headers = (sid?: string) => ({
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  authorization: 'Bearer alice',
  ...(sid ? { 'mcp-session-id': sid } : {}),
});
const rpc = async (body: unknown, sid?: string) => {
  const res = await fetch(negotiatedBase, { method: 'POST', headers: headers(sid), body: JSON.stringify(body) });
  return { res, json: payload(await res.text()) };
};
async function session() {
  const init = await fetch(negotiatedBase, { method: 'POST', headers: headers(), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) });
  const sid = init.headers.get('mcp-session-id')!;
  await fetch(negotiatedBase, { method: 'POST', headers: headers(sid), body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  let n = 1;
  return async (name: string, args: Record<string, unknown> = {}) => {
    n += 1;
    const { json } = await rpc({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name, arguments: args } }, sid);
    return json.result;
  };
}
/** Negotiated fake browser: answers tool_request with the tab in the window it was asked for. */
async function browser(hello: Record<string, unknown>) {
  const r = await ready(negotiated.harness!.port(), hello);
  open.push(r.client);
  const requests: Array<Record<string, any>> = [];
  const loop = async () => {
    for (;;) {
      const frame = await r.client.next(3000).catch(() => null);
      if (!frame) return;
      if (frame.type !== 'tool_request') continue;
      requests.push(frame);
      const windowId = typeof frame.args?.windowId === 'number' ? frame.args.windowId : 900;
      r.client.send({ type: 'tool_result', id: frame.id, sessionId: frame.sessionId, connectionId: r.ack.connectionId, house: r.ack.house, ok: true, data: { tab: { id: 7, windowId } } });
    }
  };
  void loop();
  return { ack: r.ack, requests };
}

describe('browser_new_tab on the negotiated endpoint (browser-harness-v3)', () => {
  it('C6+contract: a hello without profileName is accepted; the connection lists under its deployment label', async () => {
    await browser({ installationId: UNLABELED });
    const call = await session();
    const rows = JSON.parse(textOf(await call('browser_list_connections')));
    expect(rows.length).toBe(1);
    expect(rows[0].profile).toBe('work');
  });

  it('C3: profileName in the hello names the profile in browser_list_connections', async () => {
    await browser({ installationId: 'inst-old', profileName: 'CloudBlue' });
    const call = await session();
    const rows = JSON.parse(textOf(await call('browser_list_connections')));
    expect(rows.some((r: any) => r.profile === 'CloudBlue')).toBe(true);
  });

  it('C1+C4+C5: windowId reaches the browser, profile routes there, the answer states both', async () => {
    const cb = await browser({ installationId: 'inst-x', profileName: 'CloudBlue' });
    const at = await browser({ installationId: 'inst-p', profileName: 'personal' });
    const call = await session();
    const result = await call('browser_new_tab', { url: 'https://example.com/f', profile: 'personal', windowId: 42 });
    expect(result.isError).toBeUndefined();
    const cmd = at.requests.find((m) => m.tool === 'browser_new_tab');
    expect(cmd?.args?.windowId).toBe(42);
    expect(cb.requests.some((m) => m.tool === 'browser_new_tab')).toBe(false);
    expect(textOf(result)).toContain('personal');
    expect(textOf(result)).toContain('window 42');

    const miss = await call('browser_new_tab', { url: 'https://example.com/g', profile: 'ghost' });
    expect(miss.isError).toBe(true);
    expect(textOf(miss)).toMatch(/not available/i);
    expect(at.requests.some((m) => m.args?.url === 'https://example.com/g')).toBe(false);
    expect(cb.requests.some((m) => m.args?.url === 'https://example.com/g')).toBe(false);
  });
});
