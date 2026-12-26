/**
 * Which browser a tool call drives.
 *
 * Several browsers can be attached at once (one extension per Chrome). The old default,
 * "the most recently used", is global to the server: one MCP client choosing a browser
 * silently moved every other client onto it. Here the choice belongs to the MCP session:
 *
 *   1. `connection` in the call (an id or a friendly name) wins, and becomes this session's
 *      default for the calls that follow.
 *   2. Otherwise the session's own default, if that browser is still connected.
 *   3. Otherwise the configured default (AGENT_BROWSER_DEFAULT_CONNECTION, id or name).
 *   4. Otherwise, when the deployment configured no default, the only connected browser.
 *   5. Otherwise `lastUsed`, when the caller passes one: the legacy rule (browser-harness-v1.md), offered only when the
 *      deployment configured no default.
 *   6. Otherwise an error listing the choices — never a guess.
 *
 * Explicit-only browsers (JAKE-9: a person's own Chrome) are outside rules 2-5: they are driven only by the calls that
 * name them, and naming one never sticks. AGENT_BROWSER_EXPLICIT_ONLY_CONNECTIONS lists them (ids or names,
 * comma-separated); empty or unset means the default below.
 *
 * Friendly names come from AGENT_BROWSER_CONNECTION_LABELS ({"<connectionId>": "work"}) or
 * from the label the extension sent in the handshake.
 */

export interface OpenConnection {
  connectionId: string;
  label?: string;
  /** Chrome profile name the browser declared (INFRA-1726); also a way to address the connection. */
  profile?: string;
}

export type TargetResult =
  | { ok: true; connectionId: string; sticky: boolean }
  | { ok: false; error: string };

// By name and by id: the name is lost if the deployment drops its labels.
const DEFAULT_EXPLICIT_ONLY = 'mac,259bc3e6-a078-4c8a-b001-05a3315220af';

export function parseExplicitOnly(raw: string | undefined): string[] {
  const list = (value: string) => value.split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
  const configured = list(raw ?? '');
  return configured.length ? configured : list(DEFAULT_EXPLICIT_ONLY);
}

/** True when any of the things that identify a browser is on the explicit-only list. */
export function isExplicitOnly(keys: Array<string | undefined>, explicitOnly: string[]): boolean {
  return keys.some((k) => !!k && explicitOnly.includes(k.toLowerCase()));
}

export function parseLabels(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>)
        .filter(([, v]) => typeof v === 'string' && v.trim())
        .map(([k, v]) => [k, (v as string).trim()]),
    );
  } catch {
    return {};
  }
}

export function nameOf(c: OpenConnection, labels: Record<string, string>): string {
  return labels[c.connectionId] || c.label || '';
}

/** Match an id or a friendly name (case-insensitive) against the open connections. */
export function findConnection(
  wanted: string,
  open: OpenConnection[],
  labels: Record<string, string>,
): OpenConnection | undefined {
  const w = wanted.trim().toLowerCase();
  return (
    open.find((c) => c.connectionId.toLowerCase() === w) ??
    open.find((c) => nameOf(c, labels).toLowerCase() === w) ??
    open.find((c) => (c.profile ?? '').toLowerCase() === w)
  );
}

function describe(open: OpenConnection[], labels: Record<string, string>): string {
  if (!open.length) return 'none';
  return open.map((c) => (nameOf(c, labels) ? `${nameOf(c, labels)} (${c.connectionId})` : c.connectionId)).join(', ');
}

export function resolveTarget(input: {
  requested?: string;
  sessionDefault?: string;
  configuredDefault?: string;
  lastUsed?: string;
  open: OpenConnection[];
  labels: Record<string, string>;
  explicitOnly?: string[];
}): TargetResult {
  const { requested, sessionDefault, configuredDefault, lastUsed, open, labels } = input;
  const explicitOnly = input.explicitOnly ?? parseExplicitOnly(undefined);
  const reserved = (c: OpenConnection) =>
    isExplicitOnly([c.connectionId, nameOf(c, labels), c.label, c.profile], explicitOnly);
  // Everything below the explicit request chooses among these only.
  const implicit = open.filter((c) => !reserved(c));

  if (requested) {
    const hit = findConnection(requested, open, labels);
    if (hit) return { ok: true, connectionId: hit.connectionId, sticky: !reserved(hit) };
    return {
      ok: false,
      error: `No browser connection "${requested}" (open: ${describe(open, labels)}). Call browser_list_connections to see the current ones.`,
    };
  }

  if (sessionDefault && implicit.some((c) => c.connectionId === sessionDefault)) {
    return { ok: true, connectionId: sessionDefault, sticky: false };
  }

  if (configuredDefault) {
    const hit = findConnection(configuredDefault, implicit, labels);
    if (hit) return { ok: true, connectionId: hit.connectionId, sticky: false };
  }

  // With a default configured, a browser nobody chose is never picked just for being the one left (JAKE-9).
  if (!configuredDefault && implicit.length === 1) return { ok: true, connectionId: implicit[0].connectionId, sticky: false };

  if (!open.length) return { ok: false, error: 'No browser connected.' };
  if (lastUsed && implicit.some((c) => c.connectionId === lastUsed)) return { ok: true, connectionId: lastUsed, sticky: false };
  return {
    ok: false,
    error: `Pick a browser with "connection": ${describe(open, labels)}. The choice sticks for this session, except for explicit-only browsers (${explicitOnly.join(', ')}), which every call must name.`,
  };
}
