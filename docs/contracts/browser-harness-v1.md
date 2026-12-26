# Current Browser Harness wire contract

> **Status: deprecated (INFRA-386).** This is the unversioned legacy wire. It is kept unchanged and executable
> (legacy fixtures and wire tests) until the legacy-retirement rule of M1B is met, and is superseded by
> [`browser-harness-v2.md`](browser-harness-v2.md), the negotiated surface. Do not add behavior here; a breaking
> change is a new `.vN+1` document next to this one.

This document describes the existing M1A behavior. The filename is a documentation
identifier; no protocol version is negotiated or advertised by this change.

## Processes and configuration

Stdio runs as `node dist/index.js` with existing `--port`, `--verbose` and
`--kill-existing` options. The WebSocket default remains 8765. HTTP runs as
`node dist/http-server.js`, or the compatible `node http-server.js` shim.
HTTP defaults to port 8000 and host `127.0.0.1`; WebSocket also defaults to
loopback. Existing `MCP_*`, `BROWSER_*` and `AGENT_BROWSER_*` variables retain
their behavior. URLs and token storage paths come from runtime configuration.

## WebSocket

> **Authentication changed (INFRA-1931).** The token travels as the subprotocols `ajb` + `ajb.token.<base64url>`,
> and only `ajb` is answered. A `token` query parameter is refused: the socket opens and closes with 4426 and a
> message asking to update the extension. This applies to `/ws/harness` too (there as a `hello_reject`). The frames
> do not change.

The upgrade URL carries optional `token`, `connectionId` and `label` query
parameters. Authentication is enabled by `BROWSER_WS_TOKEN` or
`BROWSER_ALLOW_PAIRING=true`; failed authentication rejects the upgrade with 401.
With neither configured, the existing unauthenticated mode remains available.
There is no hello/version/capability exchange. Missing connection IDs receive an
anonymous ID; reconnecting the same ID replaces its previous socket.

Server requests are `{ id: string, type: ToolName, payload: object }`.
Extension replies are `{ id: string, success: boolean, result?: unknown,
error?: { code: string, message: string } }`. Heartbeat messages with
`type: 'heartbeat'` are accepted separately. M1A preserves the current correlation
and selection behavior; session binding belongs to M1B.

Since INFRA-413 the server may add `targetTabId` to a `tool_request` payload on this wire: routing metadata telling the
extension which tab to attach to before it parses the payload. The extension strips it before parsing, and an extension that
does not know the field ignores it. It is not a tool argument and adds no behavior to this wire; its contract is documented
in "Per-session tab routing (`targetTabId`)" in [`browser-harness-v3.md`](browser-harness-v3.md).

## MCP and selection

Both transports expose MCP `tools/list` and `tools/call` with standard JSON-RPC
and MCP result envelopes. HTTP retains its existing per-tool `connection` schema
annotation and sessionless `tools/list` convenience route. The catalogs are not
unified in this extraction. The `connection` argument is stripped before the
tool reaches the extension. An explicit unknown connection is rejected; without
selection, the existing most recently used/single-browser behavior applies, except that explicit-only browsers
(`AGENT_BROWSER_EXPLICIT_ONLY_CONNECTIONS`) are never chosen implicitly.
`browser_list_connections` is server-side and needs no connected browser.
Extension error responses, including its Copilot busy gate, retain the same
result mapping; no lease or routing code is changed here.

## HTTP distribution and pairing

Routes remain `/`, `/healthz`, `/connections`, `/download`, `/pair`,
`POST /pair/start`, `POST /pair/approve`, `GET /pair/status`, and
`POST/GET/DELETE /mcp`. The MCP HTTP endpoint has no intrinsic authentication;
operators provide its proxy/network boundary when exposing it.

Pairing uses an OTP with the existing expiry and one-time approval behavior.
Approval issues a token through the existing persistent JSON token store.
`BROWSER_PUBLIC_WS_URL` overrides the URL served to the extension; proxy headers
and direct-access defaults retain their existing precedence. Download patches
`config.json` in memory when a public WebSocket URL is configured, without
altering the mounted ZIP. Credentials are not embedded in this document or in
house packages.

Pinned-directory file safety and unsafe-code defaults remain shared product
behavior. This extraction does not change their platform guarantees.
