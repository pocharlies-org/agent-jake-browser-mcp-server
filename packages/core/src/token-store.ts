/**
 * Persistent store for browser tokens issued through the pairing web.
 *
 * Each install gets its own long-lived token: the pairing page issues it, the
 * extension stores it, and the WebSocket handshake accepts it. The JSON file
 * makes the tokens survive a container restart.
 */
import { createHash, randomBytes } from 'crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { dirname } from 'path';
import { logger } from './utils/logger.js';

export interface TokenRecord {
  token: string;
  createdAt: string;
  label?: string;
  connectionId?: string;
}

/** Public handle of a token: enough to name it, useless to connect with. */
export function tokenId(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 12);
}

export interface TokenStore {
  readonly filePath: string;
  /** Re-read the backing file (also performed lazily on construction). */
  load(): TokenRecord[];
  /** Generate a new random token and persist it. */
  issueToken(meta?: { label?: string; connectionId?: string }): string;
  /** Register an existing token (idempotent). Returns false when already present. */
  addToken(token: string, meta?: { label?: string; connectionId?: string }): boolean;
  find(token: string): TokenRecord | undefined;
  list(): TokenRecord[];
  /** Forget a token by id and tell the subscribers. Null when no token has that id; throws if it cannot be saved. */
  revoke(id: string): TokenRecord | null;
  /** Subscribe to revocations; returns the unsubscribe function. */
  onRevoke(listener: (id: string) => void): () => void;
}

export const DEFAULT_TOKEN_STORE_PATH = '/app/data/tokens.json';

/**
 * Create a token store backed by a JSON file.
 */
export function createTokenStore(
  filePath: string = process.env.BROWSER_TOKEN_STORE || DEFAULT_TOKEN_STORE_PATH,
): TokenStore {
  let records: TokenRecord[] = [];
  const revokeListeners = new Set<(id: string) => void>();

  function load(): TokenRecord[] {
    records = [];
    if (!existsSync(filePath)) return records;
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown;
      const items = Array.isArray(raw)
        ? raw
        : Array.isArray((raw as { tokens?: unknown })?.tokens)
          ? (raw as { tokens: unknown[] }).tokens
          : [];
      for (const item of items) {
        const record = item as Partial<TokenRecord>;
        if (record && typeof record.token === 'string' && record.token.length > 0) {
          records.push({
            token: record.token,
            createdAt: typeof record.createdAt === 'string' ? record.createdAt : new Date().toISOString(),
            ...(typeof record.label === 'string' ? { label: record.label } : {}),
            ...(typeof record.connectionId === 'string' ? { connectionId: record.connectionId } : {}),
          });
        }
      }
      logger.info(`[tokens] Loaded ${records.length} token(s) from ${filePath}`);
    } catch (err) {
      logger.error(`[tokens] Failed to read ${filePath}, starting empty`, err);
      records = [];
    }
    return records;
  }

  function write(next: TokenRecord[]): void {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${JSON.stringify({ tokens: next }, null, 2)}\n`, 'utf-8');
  }

  function persist(): void {
    try {
      write(records);
    } catch (err) {
      logger.error(`[tokens] Failed to persist ${filePath}`, err);
    }
  }

  // Read the backing file up front: tokens must survive a container restart
  // without every caller remembering to call load().
  load();

  return {
    filePath,
    load,
    issueToken(meta) {
      const token = randomBytes(32).toString('hex');
      records.push({
        token,
        createdAt: new Date().toISOString(),
        ...(meta?.label ? { label: meta.label } : {}),
        ...(meta?.connectionId ? { connectionId: meta.connectionId } : {}),
      });
      persist();
      return token;
    },
    addToken(token, meta) {
      if (!token || records.some((r) => r.token === token)) return false;
      records.push({
        token,
        createdAt: new Date().toISOString(),
        ...(meta?.label ? { label: meta.label } : {}),
        ...(meta?.connectionId ? { connectionId: meta.connectionId } : {}),
      });
      persist();
      return true;
    },
    find(token) {
      return records.find((r) => r.token === token);
    },
    list() {
      return records.map((r) => ({ ...r }));
    },
    revoke(id) {
      const record = records.find((r) => tokenId(r.token) === id);
      if (!record) return null;
      const next = records.filter((r) => r !== record);
      // Save first: a revocation that would come back after a restart must be reported as failed.
      write(next);
      records = next;
      for (const listener of revokeListeners) listener(id);
      return { ...record };
    },
    onRevoke(listener) {
      revokeListeners.add(listener);
      return () => void revokeListeners.delete(listener);
    },
  };
}

let shared: TokenStore | null = null;

/**
 * Process-wide store used by the WebSocket handshake and the pairing routes.
 */
export function getSharedTokenStore(): TokenStore {
  if (!shared) {
    shared = createTokenStore();
  }
  return shared;
}
