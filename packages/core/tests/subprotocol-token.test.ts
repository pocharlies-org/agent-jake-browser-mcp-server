/** The token offered as a WebSocket subprotocol: accepted, never echoed, never logged. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { AddressInfo } from 'net';
import { createHarnessServer } from '../src/harness-server.js';
import { createWSServer } from '../src/ws-server.js';

// '=' and '/' are not legal in a subprotocol: the encoding has to carry them.
const TOKEN = 'static/secret=token';
const OFFER = `ajb.token.${Buffer.from(TOKEN).toString('base64url')}`;
let logged: string[];

beforeEach(() => {
  vi.stubEnv('BROWSER_WS_TOKEN', TOKEN);
  logged = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void logged.push(args.join(' ')));
  }
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const servers = {
  legacy: () => {
    const srv = createWSServer({ port: 0 });
    return { wss: srv.server, path: '/', close: () => srv.close() };
  },
  harness: () => {
    const srv = createHarnessServer({ port: 0 });
    return { wss: srv.server, path: '/ws/harness', close: () => srv.close() };
  },
};

describe.each(Object.entries(servers))('%s endpoint', (_name, start) => {
  it('takes the token from the subprotocol and answers only the marker', async () => {
    const { wss, path, close } = start();
    await new Promise((resolve) => wss.once('listening', resolve));
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}${path}?connectionId=c1`;
    const open = (protocols: string[]) =>
      new Promise((resolve, reject) => {
        const socket = new WebSocket(url, protocols);
        socket.on('open', () => {
          resolve(socket.protocol);
          socket.close();
        });
        socket.on('error', reject);
      });

    await expect(open(['ajb', OFFER])).resolves.toBe('ajb');
    await expect(open(['ajb', 'ajb.token.d3Jvbmc'])).rejects.toThrow('401');
    await close();
    const output = logged.join('\n');
    expect(output).not.toContain(TOKEN);
    expect(output).not.toContain(OFFER.slice('ajb.token.'.length));
  });

  it('refuses a token in the URL, even the right one, and says to update', async () => {
    const { wss, path, close } = start();
    await new Promise((resolve) => wss.once('listening', resolve));
    const base = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}${path}`;
    const socket = new WebSocket(`${base}?token=${encodeURIComponent(TOKEN)}&connectionId=c1`);
    const frames: string[] = [];
    socket.on('message', (data) => frames.push(data.toString()));
    const reason = await new Promise<string>((resolve) => socket.on('close', (_code, why) => resolve(why.toString())));
    expect(frames.join() + reason).toContain('update the extension');
    await close();
    expect(logged.join('\n')).not.toContain(TOKEN);
  });
});
