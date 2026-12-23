/**
 * `node dist/http-server.js tokens list | revoke <id>`, run inside the pod. It asks
 * the running server over loopback, so a revocation applies without a restart.
 */
export async function tokensCommand([action, id]: string[]): Promise<void> {
  const base = `http://127.0.0.1:${process.env.MCP_HTTP_PORT || 8000}/admin/tokens`;
  if (action !== 'list' && !(action === 'revoke' && id)) {
    console.error('usage: tokens list | tokens revoke <id>');
    process.exitCode = 2;
    return;
  }
  try {
    const res = action === 'list'
      ? await fetch(base)
      : await fetch(`${base}/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id }),
        });
    console.log(await res.text());
    if (!res.ok) process.exitCode = 1;
  } catch (error) {
    console.error(`cannot reach the server on ${base}: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
