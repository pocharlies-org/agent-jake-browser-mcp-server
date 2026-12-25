/**
 * WebSocket server for Chrome extension communication.
 *
 * Several browsers can be connected at the same time: every socket is stored in
 * a registry keyed by the connectionId the extension sends in the handshake, and
 * each tool call targets one of them (explicit id, most recently used, or the
 * single open one).
 */
import { WebSocketServer, WebSocket } from 'ws';
import { randomUUID, timingSafeEqual } from 'crypto';
import { logger } from './utils/logger.js';
import { getSharedTokenStore, tokenId, type TokenStore } from './token-store.js';
import { ConnectionRegistry, type ManagedConnection } from './connection-registry.js';
import type { BrowserConnectionInfo, ExtensionMessage, ExtensionResponse } from './types.js';

export interface WSServerOptions {
  port: number;
  host?: string;
  tokenStore?: TokenStore;
  onConnection?: (ws: WebSocket, connectionId: string) => void;
  onDisconnection?: (connectionId: string) => void;
  onMessage?: (message: ExtensionResponse) => void;
  /** How long a request waits for the extension's reply (default 30 s). */
  requestTimeoutMs?: number;
  /** Liveness watchdog tuning; defaults are for the real extension (25 s heartbeats). */
  liveness?: {
    /** Silence after which an open-but-unanswered connection is evicted (default 90 s). */
    deadlineMs?: number;
    /** How often the watchdog scans the registry (default 15 s). */
    checkIntervalMs?: number;
  };
}

/** The extension heartbeats every 25 s; 90 s of silence is > 3 missed beats. */
const DEFAULT_LIVENESS_DEADLINE_MS = 90_000;
const DEFAULT_LIVENESS_CHECK_INTERVAL_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/**
 * A repeat of these is harmless, so a timeout — the reply got lost, not the
 * effect — is retried once. Anything that can act twice (click, type, navigate,
 * close) is never retried.
 */
const RETRY_ON_TIMEOUT = new Set<string>([
  'browser_new_tab',
  'browser_list_tabs',
  'browser_state',
  'browser_snapshot',
  'browser_find',
  'browser_get_text',
  'browser_get_html',
  'browser_get_console_logs',
  'browser_screenshot',
  'browser_is_visible',
  'browser_network_requests',
  'browser_pdf',
]);

export interface HandshakeParams {
  token: string | null;
  /** The request still puts a token in the URL: an extension older than the subprotocol. */
  tokenInUrl: boolean;
  connectionId: string | null;
  label: string | null;
}

export interface WSServer {
  server: WebSocketServer;
  registry: ConnectionRegistry;
  getConnection(connectionId?: string): WebSocket | null;
  listConnectionInfos(): BrowserConnectionInfo[];
  /** Send and await the extension response, targeting one connection. */
  sendTo(connectionId: string | undefined, message: ExtensionMessage): Promise<ExtensionResponse>;
  /** Back-compatible alias used by the stdio path. */
  send(message: ExtensionMessage, connectionId?: string): Promise<ExtensionResponse>;
  close(): Promise<void>;
}

/**
 * Auth is on when a static token is configured or pairing tokens are accepted.
 * With neither, the socket stays open (LAN / ssh-tunnel compatibility).
 */
export function isAuthEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.BROWSER_WS_TOKEN || '') !== '' || env.BROWSER_ALLOW_PAIRING === 'true';
}

/**
 * Browsers cannot set headers on a WebSocket, so the token travels as a subprotocol
 * offer: `ajb` plus `ajb.token.[base64url of the token]`. Only `ajb` is ever answered.
 */
export const WS_SUBPROTOCOL = 'ajb';
const TOKEN_SUBPROTOCOL = 'ajb.token.';

export function selectSubprotocol(offered: Set<string>): string | false {
  return offered.has(WS_SUBPROTOCOL) ? WS_SUBPROTOCOL : false;
}

function subprotocolToken(header: string | undefined): string | null {
  const offer = header?.split(',').map((p) => p.trim()).find((p) => p.startsWith(TOKEN_SUBPROTOCOL));
  return offer ? Buffer.from(offer.slice(TOKEN_SUBPROTOCOL.length), 'base64url').toString() : null;
}

export function parseHandshakeParams(
  reqUrl: string,
  hostHeader?: string,
  protocolHeader?: string,
): HandshakeParams {
  try {
    const url = new URL(reqUrl || '/', `http://${hostHeader || 'localhost'}`);
    return {
      token: subprotocolToken(protocolHeader),
      tokenInUrl: url.searchParams.has('token'),
      connectionId: url.searchParams.get('connectionId'),
      label: url.searchParams.get('label'),
    };
  } catch {
    return { token: null, tokenInUrl: false, connectionId: null, label: null };
  }
}

/** An old extension can only be told why after the upgrade: browsers hide a refused handshake. */
export const UPDATE_REQUIRED = 'update the extension: this server no longer accepts the token in the URL';
const UPDATE_REQUIRED_CLOSE_CODE = 4426;

export function needsUpdate(params: HandshakeParams, env: NodeJS.ProcessEnv = process.env): boolean {
  return isAuthEnabled(env) && params.tokenInUrl;
}

/** Constant-time compare so the shared token does not leak through timing. */
function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export type HandshakeAuth =
  | { ok: true; tokenId?: string; unbound?: boolean }
  | { ok: false; reason: 'missing or invalid token' | 'token bound to another connection' | 'token not bound to a connection' };

/**
 * A pairing token only works for the connection id it was issued to. Tokens issued
 * before that binding carry none: accepted (and flagged) until
 * BROWSER_REJECT_UNBOUND_TOKENS=true. The static BROWSER_WS_TOKEN is not bound.
 */
export function checkHandshake(
  params: HandshakeParams,
  tokenStore: TokenStore,
  env: NodeJS.ProcessEnv = process.env,
): HandshakeAuth {
  if (!isAuthEnabled(env)) return { ok: true };
  const { token } = params;
  if (!token) return { ok: false, reason: 'missing or invalid token' };
  const staticToken = env.BROWSER_WS_TOKEN || '';
  if (staticToken && safeEqual(token, staticToken)) return { ok: true };
  const record = tokenStore.find(token);
  if (!record) return { ok: false, reason: 'missing or invalid token' };
  if (record.connectionId) {
    return record.connectionId === params.connectionId?.trim()
      ? { ok: true, tokenId: tokenId(token) }
      : { ok: false, reason: 'token bound to another connection' };
  }
  return env.BROWSER_REJECT_UNBOUND_TOKENS === 'true'
    ? { ok: false, reason: 'token not bound to a connection' }
    : { ok: true, tokenId: tokenId(token), unbound: true };
}

/** Connection ids come from the client: quoted and cut so they cannot forge log lines. */
export function logId(connectionId: string | null | undefined): string {
  return JSON.stringify((connectionId ?? '').trim().slice(0, 128));
}

/** Drop the socket as soon as its token is revoked. */
export function closeOnRevoke(ws: WebSocket, tokenStore: TokenStore, id: string | undefined): void {
  if (!id) return;
  const off = tokenStore.onRevoke((revoked) => {
    if (revoked === id) ws.terminate();
  });
  ws.on('close', off);
}

/**
 * Create a WebSocket server for extension communication.
 */
export function createWSServer(options: WSServerOptions): WSServer {
  const { port, onConnection, onDisconnection, onMessage } = options;
  const tokenStore = options.tokenStore ?? getSharedTokenStore();
  const registry = new ConnectionRegistry();
  const pendingRequests = new Map<string, {
    resolve: (response: ExtensionResponse) => void;
    reject: (error: Error) => void;
    timeout: NodeJS.Timeout;
  }>();

  // SECURITY: this used to listen on 0.0.0.0 with no auth and no origin check —
  // anyone on the LAN could impersonate the extension and pilot the browser.
  // Now: loopback by default, and a token (static BROWSER_WS_TOKEN or one issued
  // by the pairing page) is required whenever auth is enabled.
  const host = options.host || process.env.BROWSER_WS_HOST || '127.0.0.1';
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;

  const server = new WebSocketServer({
    port,
    host,
    handleProtocols: selectSubprotocol,
    // Reject at the HANDSHAKE (401), not after accepting, so the client cannot mistake a
    // refused connection for a live one; only a token in the URL opens, to be closed with why.
    verifyClient: (info, done) => {
      const params = parseHandshakeParams(
        info.req.url || '/',
        info.req.headers.host || 'localhost',
        info.req.headers['sec-websocket-protocol'],
      );
      if (needsUpdate(params)) return done(true); // closed with the reason on connection
      const auth = checkHandshake(params, tokenStore);
      if (auth.ok) return done(true);
      logger.warn(`Handshake rejected: ${auth.reason} (connectionId=${logId(params.connectionId)})`);
      return done(false, 401, 'unauthorized');
    },
  });

  logger.info(
    `WebSocket server listening on ws://${host}:${port}${
      isAuthEnabled() ? ' (token required)' : ' (NO TOKEN)'
    }`,
  );

  server.on('connection', (ws, req) => {
    const params = parseHandshakeParams(req.url || '/', req.headers.host || 'localhost', req.headers['sec-websocket-protocol']);

    if (needsUpdate(params)) {
      logger.warn(`Connection rejected: token in the URL (connectionId=${logId(params.connectionId)})`);
      ws.on('error', () => {}); // unauthenticated peer: a bad frame must not take the process down
      ws.close(UPDATE_REQUIRED_CLOSE_CODE, UPDATE_REQUIRED);
      return;
    }

    // Defense in depth: verifyClient already gated the upgrade, but a proxy that
    // replays or a future refactor must not turn the socket into a live session.
    const auth = checkHandshake(params, tokenStore);
    if (!auth.ok) {
      logger.warn(`Connection rejected: ${auth.reason} (connectionId=${logId(params.connectionId)})`);
      ws.close(4401, 'unauthorized');
      return;
    }
    if (auth.unbound) {
      logger.warn(`Token not bound to a connection, accepted for now (connectionId=${logId(params.connectionId)})`);
    }
    closeOnRevoke(ws, tokenStore, auth.tokenId);

    const connectionId = params.connectionId?.trim() || registry.nextAnonymousId();
    const { added, replaced } = registry.add({
      connectionId,
      ws,
      label: params.label?.trim() || undefined,
      userAgent: req.headers['user-agent'],
    });

    if (replaced) {
      logger.warn(
        `Connection ${connectionId} reconnected: closing stale socket (was open for ${Math.round(
          (Date.now() - replaced.connectedAt) / 1000,
        )}s)`,
      );
      try {
        replaced.ws.close(1000, 'Replaced by newer connection with the same id');
      } catch {
        // the stale socket is already gone; the registry entry is replaced anyway
      }
    }

    logger.info(
      `Extension connected (${connectionId})${added.label ? ` label=${added.label}` : ''} — ${
        registry.openIds().length
      } connection(s) active`,
    );
    onConnection?.(ws, connectionId);

    ws.on('message', (data) => {
      registry.touch(connectionId);
      try {
        const dataStr = data.toString();
        logger.info('[WS] Raw message received, length:', dataStr.length);

        const rawMessage = JSON.parse(dataStr);
        if ((rawMessage as { type?: string })?.type === 'heartbeat') {
          logger.debug('[WS] Heartbeat received');
          return;
        }

        const message = rawMessage as ExtensionResponse;
        logger.info('[WS] Parsed message id:', message.id, 'success:', message.success);
        logger.info('[WS] Pending request IDs:', Array.from(pendingRequests.keys()));

        // Handle response to a pending request
        if (message.id && pendingRequests.has(message.id)) {
          logger.info('[WS] Found matching pending request, resolving');
          const pending = pendingRequests.get(message.id)!;
          clearTimeout(pending.timeout);
          pendingRequests.delete(message.id);
          pending.resolve(message);
        } else {
          logger.warn('[WS] No matching pending request for id:', message.id);
        }

        onMessage?.(message);
      } catch {
        logger.error('Failed to parse WebSocket message');
      }
    });

    ws.on('close', () => {
      if (registry.remove(connectionId, ws)) {
        logger.info(`Extension disconnected (${connectionId})`);
        onDisconnection?.(connectionId);
      } else {
        logger.debug(`Stale socket closed for ${connectionId}, registry kept`);
      }
    });

    ws.on('error', (err) => {
      logger.error('WebSocket error', err);
    });
  });

  server.on('error', (err) => {
    logger.error('WebSocket server error', err);
  });

  // Liveness watchdog (SC-2858): a frozen extension service worker keeps its
  // socket OPEN while answering nothing, and every tool call routed to it dies
  // on the 30 s timeout — this hung the browser harness for ~22 h until Chrome
  // was restarted. The extension heartbeats every 25 s, so silence past the
  // deadline means the socket is a zombie: terminate it, which drops it from
  // the registry (close handler) and makes routing fail fast until the real
  // reconnect.
  const livenessDeadlineMs = options.liveness?.deadlineMs ?? DEFAULT_LIVENESS_DEADLINE_MS;
  const livenessCheckMs = options.liveness?.checkIntervalMs ?? DEFAULT_LIVENESS_CHECK_INTERVAL_MS;
  const livenessTimer = setInterval(() => {
    for (const conn of registry.staleConnections(livenessDeadlineMs)) {
      logger.warn(
        `[WS] Liveness: terminating ${conn.connectionId}, silent for ${Math.round(
          (Date.now() - conn.lastActiveAt) / 1000,
        )}s (> ${livenessDeadlineMs}ms)`,
      );
      conn.ws.terminate();
    }
  }, livenessCheckMs);
  livenessTimer.unref();

  function targetSocket(connectionId?: string): { ws: WebSocket; connectionId: string } | null {
    const resolved = registry.resolve(connectionId);
    if (!resolved.ok) return null;
    const conn = registry.get(resolved.connectionId);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return null;
    return { ws: conn.ws, connectionId: resolved.connectionId };
  }

  function resolutionError(connectionId?: string): Error {
    const resolved = registry.resolve(connectionId);
    if (resolved.ok) return new Error('No extension connected');
    const ids = resolved.openIds.join(', ');
    // An explicit id that cannot be targeted always deserves the list hint.
    if (connectionId) {
      return new Error(
        `No browser connection with id "${connectionId}" (open: ${ids || 'none'}). Call browser_list_connections to see the current ones.`,
      );
    }
    switch (resolved.reason) {
      case 'ambiguous':
        return new Error(
          `Multiple browser connections open (${ids}); pass the "connection" argument. Call browser_list_connections to see them.`,
        );
      default:
        return new Error('No extension connected');
    }
  }

  function sendOnce(
    connectionId: string | undefined,
    message: ExtensionMessage,
  ): Promise<ExtensionResponse> {
    return new Promise((resolve, reject) => {
      const target = targetSocket(connectionId);
      if (!target) {
        reject(resolutionError(connectionId));
        return;
      }

      logger.info(
        `[WS] Sending message id: ${message.id}, type: ${message.type} -> ${target.connectionId}`,
      );

      const timeout = setTimeout(() => {
        logger.error(`[WS] TIMEOUT for id: ${message.id}, type: ${message.type}`);
        pendingRequests.delete(message.id);
        reject(new Error(`Request timed out: ${message.type}`));
      }, requestTimeoutMs);

      pendingRequests.set(message.id, { resolve, reject, timeout });
      registry.markUsed(target.connectionId);
      registry.touch(target.connectionId);

      const jsonStr = JSON.stringify(message);
      logger.info('[WS] Sending JSON length:', jsonStr.length);
      target.ws.send(jsonStr);
    });
  }

  /**
   * A timed-out request leaves the session without an answer, and the next
   * command would land on whatever tab that connection has active — another
   * session's, on a shared browser (INFRA-1589). So a harmless request is
   * repeated once with a new id, and when that also times out the error says
   * the tab is unknown instead of letting the caller act blindly.
   */
  async function sendTo(
    connectionId: string | undefined,
    message: ExtensionMessage,
  ): Promise<ExtensionResponse> {
    try {
      return await sendOnce(connectionId, message);
    } catch (error) {
      const timedOut = error instanceof Error && error.message === `Request timed out: ${message.type}`;
      if (!timedOut || !RETRY_ON_TIMEOUT.has(message.type)) throw error;
      logger.warn(`[WS] Retrying ${message.type} once after timeout`);
      try {
        return await sendOnce(connectionId, { ...message, id: randomUUID() });
      } catch (retryError) {
        if (retryError instanceof Error && retryError.message === `Request timed out: ${message.type}`) {
          throw new Error(
            `${message.type} timed out twice (${requestTimeoutMs / 1000} s each); the current tab is unknown. ` +
              'Do not act on the active tab: call browser_list_tabs and pick the tab explicitly.',
          );
        }
        throw retryError;
      }
    }
  }

  return {
    server,
    registry,

    getConnection(connectionId?: string) {
      return targetSocket(connectionId)?.ws ?? null;
    },

    listConnectionInfos() {
      return registry.list();
    },

    sendTo,

    send(message: ExtensionMessage, connectionId?: string) {
      return sendTo(connectionId, message);
    },

    /**
     * Gracefully close the server.
     *
     * Waits for pending requests to complete (up to timeout) before
     * forcibly closing every connection.
     */
    async close(): Promise<void> {
      clearInterval(livenessTimer);
      logger.info(`[WS] Closing server, ${pendingRequests.size} pending requests`);

      // If there are pending requests, wait for them (up to 5s)
      if (pendingRequests.size > 0) {
        const pendingPromises = Array.from(pendingRequests.entries()).map(
          ([, pending]) =>
            new Promise<void>((resolve) => {
              // Wrap the original resolve/reject to also resolve our wait
              const originalResolve = pending.resolve;
              const originalReject = pending.reject;

              pending.resolve = (response) => {
                originalResolve(response);
                resolve();
              };
              pending.reject = (error) => {
                originalReject(error);
                resolve();
              };
            })
        );

        // Wait for all pending requests or timeout after 5s
        await Promise.race([
          Promise.all(pendingPromises),
          new Promise<void>((resolve) => setTimeout(resolve, 5000)),
        ]);

        logger.info(`[WS] Graceful wait complete, ${pendingRequests.size} requests remaining`);
      }

      // Clear any remaining pending requests
      for (const [id, pending] of pendingRequests) {
        clearTimeout(pending.timeout);
        pending.reject(new Error('Server closing'));
        pendingRequests.delete(id);
      }

      // Close every live connection
      const sockets: ManagedConnection[] = registry.all();
      for (const conn of sockets) {
        conn.ws.close();
      }
      pendingRequests.clear();

      // Close server
      return new Promise((resolve) => {
        server.close(() => {
          logger.info('WebSocket server closed');
          resolve();
        });
      });
    },
  };
}
