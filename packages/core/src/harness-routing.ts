/**
 * Adapter between the MCP tool handlers (which speak `Context.send`) and the negotiated broker.
 * Tool code stays untouched; identity (session, principal) comes from the verified transport, never from args.
 */
import { ProtocolError } from '@agent-jake-browser/protocol';
import type { BrowserConnectionInfo, Context, ExtensionResponse, Tool, ToolName, ToolResult } from './types.js';
import type { HarnessServer } from './harness-server.js';
import { randomUUID } from 'crypto';

export interface HarnessCall {
  sessionId: string;
  principal?: string;
  signal?: AbortSignal;
}

function connectionInfos(
  harness: HarnessServer,
  sessionId: string,
  principal: string | undefined,
  labels: Record<string, string>,
): BrowserConnectionInfo[] {
  const now = Date.now();
  return harness.broker.list(sessionId, principal).map((b) => ({
    connectionId: b.connectionId,
    label: b.label,
    // What the browser says about its Chrome profile wins; the deployment label and the installation
    // hint are the fallbacks (INFRA-1726).
    profile: b.profile || labels[b.installationId] || b.installationId,
    userAgent: '',
    connectedAt: b.connectedAt,
    lastActiveAt: b.lastActiveAt,
    open: true,
    active: b.selected,
    secondsSinceLastActivity: Math.max(0, Math.round((now - b.lastActiveAt) / 1000)),
  }));
}

export function harnessContext(harness: HarnessServer, call: HarnessCall, labels: Record<string, string> = {}): Context {
  return {
    async send(type: ToolName, payload: Record<string, unknown> = {}): Promise<ExtensionResponse> {
      const r = await harness.broker.call(call.sessionId, type, payload, { principal: call.principal, signal: call.signal });
      const id = randomUUID();
      return r.ok ? { id, success: true, result: r.data } : { id, success: false, error: r.error };
    },
    isConnected: () => harness.broker.list(call.sessionId, call.principal).length > 0,
    listConnections: () => connectionInfos(harness, call.sessionId, call.principal, labels),
  };
}

const text = (message: string, isError = false): ToolResult => ({
  content: [{ type: 'text', text: message }],
  ...(isError ? { isError: true } : {}),
});

/** Run one MCP tool call against the session's bound browser. Stable error codes are visible in the text. */
export async function callToolViaHarness(
  harness: HarnessServer,
  tool: Tool | undefined,
  name: string,
  rawArgs: Record<string, unknown> | undefined,
  call: HarnessCall,
  labels: Record<string, string> = {},
): Promise<ToolResult> {
  if (!tool) return text(`Unknown tool: ${name}`, true);
  const args = { ...(rawArgs ?? {}) };
  const connection = typeof args.connection === 'string' && args.connection.trim() ? args.connection.trim() : undefined;
  const profile = typeof args.profile === 'string' && args.profile.trim() ? args.profile.trim() : undefined;
  // `connection` and `profile` select the browser for this session and never reach the extension.
  delete args.connection;
  delete args.profile;
  try {
    if (profile) {
      const wanted = profile.toLowerCase();
      const hit = harness.broker.list(call.sessionId, call.principal).find((b) => {
        const name = (b.profile || labels[b.installationId] || b.installationId).toLowerCase();
        return name === wanted || b.connectionId.toLowerCase() === wanted;
      });
      if (!hit) {
        const open = harness.broker.list(call.sessionId, call.principal)
          .map((b) => b.profile || labels[b.installationId] || b.installationId)
          .join(', ') || 'none';
        return text(`Profile "${profile}" is not available (connected: ${open}). Call browser_list_connections to see the current ones.`, true);
      }
      harness.broker.select(call.sessionId, hit.connectionId, call.principal);
    } else if (connection) {
      harness.broker.select(call.sessionId, connection, call.principal);
    }
    return await tool.handle(harnessContext(harness, call, labels), args);
  } catch (err) {
    if (err instanceof ProtocolError) return text(`${err.code}: ${err.message}`, true);
    return text(`Error: ${err instanceof Error ? err.message : String(err)}`, true);
  }
}
