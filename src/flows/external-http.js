// Production external HTTP adapter for RankHub Flows (G-21, 2026-12-28).
//
// Before G-21 the external nodes (external.http_request, external.webhook_out)
// only ever received an adapter in tests: neither the web plugin
// (src/routes/flows-plugin.js) nor the worker dispatcher
// (src/flows/dispatcher-job.js) constructed one, so FLOWS_EXTERNAL_LIVE_ENABLED
// could be on with every live node still dry-running. This module is the real
// adapter both production paths now wire in.
//
// Safety shape (fail closed, credential-seamed):
//   - The factory returns null unless FLOWS_EXTERNAL_LIVE_ENABLED === '1'.
//     Callers pass the result straight to the engine; a null adapter on the
//     live path makes nodes report needs_config instead of faking success.
//   - Secrets never pass through here as values to log or store: the node
//     registry resolves vault credentials into the adapter-bound request copy
//     only. This adapter never logs, and its error messages carry the target
//     HOST only — never the URL query string, where injected keys live.
//   - SSRF guard: non-http(s) schemes and private / loopback / link-local /
//     metadata targets are blocked, unless the owner explicitly allowlists
//     the host in FLOWS_EXTERNAL_ALLOW_HOSTS (comma-separated hostnames/IPs).
//     A non-empty allowlist also restricts: only listed hosts may be called.
//   - Bounded calls: FLOWS_EXTERNAL_TIMEOUT_MS (default 15000, cap 60000)
//     aborts the fetch; FLOWS_EXTERNAL_MAX_RESPONSE_BYTES (default 1048576,
//     cap 10485760) truncates oversized bodies and flags `truncated: true`.

import net from 'node:net';

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TIMEOUT_MS = 60000;
const DEFAULT_MAX_RESPONSE_BYTES = 1048576;
const MAX_RESPONSE_BYTES_CAP = 10485760;

export function parseAllowHosts(raw) {
  return String(raw || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

function codedError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isPrivateIp(host) {
  const family = net.isIP(host);
  if (!family) return false;
  if (family === 4) {
    const [a, b] = host.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true; // link-local incl. cloud metadata
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    return false;
  }
  const h = host.toLowerCase();
  return h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd') || h === '::';
}

function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  return isPrivateIp(host);
}

function buildUrl(request) {
  let url;
  try {
    url = new URL(String(request.url || ''));
  } catch {
    throw codedError('EXTERNAL_HTTP_BAD_URL', 'external_http_bad_url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw codedError('EXTERNAL_HTTP_BLOCKED_HOST', `external_http_blocked_scheme:${url.protocol.replace(':', '')}`);
  }
  const query = request.query && typeof request.query === 'object' ? request.query : {};
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  return url;
}

function assertHostAllowed(url, allowHosts) {
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  const allowlisted = allowHosts.includes(host);
  if (allowHosts.length && !allowlisted) {
    throw codedError('EXTERNAL_HTTP_HOST_NOT_ALLOWLISTED', `external_http_host_not_allowlisted:${host}`);
  }
  if (!allowlisted && isPrivateHost(host)) {
    throw codedError('EXTERNAL_HTTP_BLOCKED_HOST', `external_http_blocked_private_host:${host}`);
  }
}

function clampInt(raw, fallback, cap) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), cap);
}

export function createExternalHttpAdapter({ fetchImpl = fetch, env = process.env } = {}) {
  const allowHosts = parseAllowHosts(env?.FLOWS_EXTERNAL_ALLOW_HOSTS);
  const timeoutMs = clampInt(env?.FLOWS_EXTERNAL_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
  const maxBytes = clampInt(env?.FLOWS_EXTERNAL_MAX_RESPONSE_BYTES, DEFAULT_MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES_CAP);

  return async function externalHttpAdapter(request) {
    const url = buildUrl(request || {});
    assertHostAllowed(url, allowHosts);
    const method = String(request.method || 'GET').toUpperCase();
    const headers = { ...(request.headers && typeof request.headers === 'object' ? request.headers : {}) };
    let body;
    if (request.body !== undefined && request.body !== null && method !== 'GET' && method !== 'HEAD') {
      if (typeof request.body === 'string') {
        body = request.body;
      } else {
        body = JSON.stringify(request.body);
        if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) {
          headers['Content-Type'] = 'application/json';
        }
      }
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(url.toString(), { method, headers, body, signal: controller.signal, redirect: 'follow' });
    } catch (err) {
      // Host only in messages: the query string may carry an injected key.
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        throw codedError('EXTERNAL_HTTP_TIMEOUT', `external_http_timeout:${url.hostname} after ${timeoutMs}ms`);
      }
      throw codedError('EXTERNAL_HTTP_FAILED', `external_http_failed:${url.hostname}:${err?.code || err?.message?.slice(0, 80) || 'network_error'}`);
    } finally {
      clearTimeout(timer);
    }
    const rawText = await res.text();
    const truncated = rawText.length > maxBytes;
    const text = truncated ? rawText.slice(0, maxBytes) : rawText;
    const contentType = typeof res.headers?.get === 'function' ? String(res.headers.get('content-type') || '') : '';
    let parsed = text;
    if (contentType.includes('json')) {
      try { parsed = JSON.parse(text); } catch { parsed = text; }
    }
    const out = { status: res.status, body: parsed };
    if (truncated) out.truncated = true;
    return out;
  };
}

// The production seam: an adapter exists ONLY while the global live flag is
// on. Both production callers (web plugin, worker dispatcher) resolve through
// here so flag-off can never produce a live call, and an injected adapter
// (tests, future transports) always wins.
export function createProductionExternalHttpAdapter(env = process.env) {
  if (String(env?.FLOWS_EXTERNAL_LIVE_ENABLED ?? '0') !== '1') return null;
  return createExternalHttpAdapter({ env });
}

export function resolveExternalHttpAdapter({ injected = null, env = process.env } = {}) {
  if (injected) return injected;
  return createProductionExternalHttpAdapter(env);
}
