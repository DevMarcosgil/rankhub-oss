// FlexMLS official MCP server (https://mcp.flexmls.com/mcp) called as an MCP CLIENT over Streamable HTTP with
// Authorization: Bearer <token>. The token is per project (project_connections kind "flexmls") or, for the internal
// workspace only, FLEXMLS_MCP_TOKEN (src/connections.js connectionFor). This module never logs or returns the token.
//   callFlexmls(token, tool, args) -> parsed JSON of the tool's result, or { error, message, how_to? }
// One short-lived client per token (closed after IDLE_MS without use), 30 s timeout per call.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHash } from 'node:crypto';

export const FLEXMLS_MCP_URL = 'https://mcp.flexmls.com/mcp';
export const TIMEOUT_MS = 30000;
const IDLE_MS = 60000;
export const NOT_CONNECTED = Object.freeze({ error: 'flexmls_not_connected', message: 'No FlexMLS MCP token for this project.', how_to: 'Settings > Connections > FlexMLS' });

const pool = new Map(); // sha256(token) -> { client, timer }

// Test seam: replace how a client is made (tests pass a fake with callTool/close). null restores the real one.
let factory = null;
export function setFlexmlsClientFactory(fn) { factory = fn; for (const k of [...pool.keys()]) drop(k); }

async function realClient(token) {
  const transport = new StreamableHTTPClientTransport(new URL(FLEXMLS_MCP_URL), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
  const client = new Client({ name: 'rankhub-realty', version: '1.0.0' });
  await client.connect(transport, { timeout: TIMEOUT_MS });
  return client;
}

function drop(key) {
  const e = pool.get(key);
  if (!e) return;
  pool.delete(key);
  clearTimeout(e.timer);
  Promise.resolve(e.client).then((c) => c?.close?.()).catch(() => {});
}

async function clientFor(token) {
  const key = createHash('sha256').update(token).digest('hex');
  let e = pool.get(key);
  if (!e) {
    e = { client: (factory || realClient)(token), timer: null };
    pool.set(key, e);
  }
  clearTimeout(e.timer);
  e.timer = setTimeout(() => drop(key), IDLE_MS);
  e.timer.unref?.();
  try { return { key, client: await e.client }; } catch (err) { drop(key); throw err; }
}

/** Strip "Bearer " if a pasted value carries it; never echo the value anywhere. */
export function normalizeToken(raw) {
  const t = String(raw || '').trim().replace(/^Bearer\s+/i, '');
  return t || null;
}

/** Parse an MCP CallToolResult: structuredContent first, then the JSON text content. */
export function parseToolResult(r) {
  if (!r) return null;
  const text = (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (r.isError) return { error: 'flexmls_tool_error', message: text.slice(0, 2000) || 'FlexMLS returned an error.' };
  // An array result (photos, open houses) arrives as text only; structuredContent wraps objects.
  if (text) { try { return JSON.parse(text); } catch { /* not JSON */ } }
  if (r.structuredContent) return r.structuredContent;
  return { text };
}

export function classifyError(err) {
  const msg = String(err?.message || err || '');
  const code = err?.code;
  if (code === 401 || code === 403 || /\b401\b|unauthori[sz]ed|invalid[_ ]token|expired/i.test(msg)) {
    return { error: 'flexmls_token_expired', message: 'FlexMLS rejected the token (401). It is expired or revoked.', how_to: 'Get a new token from FlexMLS (AI Settings / MCP) and save it in Settings > Connections > FlexMLS.' };
  }
  if (/timed? ?out|RequestTimeout|-32001/i.test(msg)) return { error: 'flexmls_timeout', message: `FlexMLS did not answer within ${TIMEOUT_MS / 1000}s.` };
  return { error: 'flexmls_failed', message: msg.slice(0, 500) || 'FlexMLS call failed.' };
}

/** Call one FlexMLS MCP tool. Returns parsed JSON or an { error } object; never throws. */
export async function callFlexmls(token, tool, args = {}) {
  const t = normalizeToken(token);
  if (!t) return { ...NOT_CONNECTED };
  let key;
  try {
    const c = await clientFor(t);
    key = c.key;
    const r = await c.client.callTool({ name: tool, arguments: args }, undefined, { timeout: TIMEOUT_MS });
    return parseToolResult(r);
  } catch (err) {
    if (key) drop(key); // a broken session is not reused
    return classifyError(err);
  }
}

/** tools/list of the FlexMLS server (for docs and the smoke script). */
export async function listFlexmlsTools(token) {
  const t = normalizeToken(token);
  if (!t) return { ...NOT_CONNECTED };
  try { const { client } = await clientFor(t); return await client.listTools(undefined, { timeout: TIMEOUT_MS }); } catch (err) { return classifyError(err); }
}

export function closeFlexmlsClients() { for (const k of [...pool.keys()]) drop(k); }
