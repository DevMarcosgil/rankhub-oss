// src/realty/lux-client.js — the one server-side client for the lux-photo API (2026-11-01). Admin principal only:
// `Authorization: Bearer <LUX_ADMIN_TOKEN or LUX_API_KEY>`. Every failure becomes a LuxError whose message is a plain sentence built here
// (never the upstream URL, host or token, never a raw socket error), so a route may show it to the person as is.
// Streams (images, the original, the delivery zip, the upload) are piped, never buffered whole.
import http from 'node:http';
import https from 'node:https';
import { config } from '../config.js';
import { luxConfigured } from './lux-photos.js';

export class LuxError extends Error {
  constructor(code, message, { status = 0, problems = [] } = {}) {
    super(message);
    this.name = 'LuxError';
    this.code = code; // not_configured | unauthorized | not_found | blocked | too_large | unsupported | invalid | unavailable
    this.status = status; // the upstream HTTP status (0 = no answer)
    this.problems = problems;
  }
}

export const NOT_CONNECTED = 'Photos is not connected yet.';
const MESSAGES = {
  not_configured: NOT_CONNECTED,
  unauthorized: "The photo service refused RankHub's key. LUX_ADMIN_TOKEN or LUX_API_KEY in the app settings must match the one on the photo server.",
  not_found: 'That listing or photo is not on the photo service.',
  blocked: 'Not delivered. Fix the items below first.',
  too_large: 'That drop is too big for the photo service.',
  unsupported: 'The photo service does not read that file type.',
  invalid: 'The photo service did not accept those values.',
  unavailable: 'The photo service did not answer. Try again in a minute.',
};

const redact = (text, token) => {
  let s = String(text ?? '');
  if (token && token.length >= 4) s = s.split(token).join('[hidden]');
  return s.replace(/https?:\/\/[^\s"']+/gi, '[address hidden]').slice(0, 500);
};

// FastAPI answers {detail}: a string, {problems:[...]} (deliver 409) or a validation list (422).
export function errorFromResponse(status, body, token = '') {
  const detail = body && typeof body === 'object' ? body.detail : undefined;
  const text = typeof detail === 'string' ? redact(detail, token) : '';
  if (status === 401 || status === 403) return new LuxError('unauthorized', MESSAGES.unauthorized, { status });
  if (status === 404) return new LuxError('not_found', MESSAGES.not_found, { status });
  if (status === 409) {
    const problems = Array.isArray(detail?.problems) ? detail.problems.map((p) => redact(p, token)) : text ? [text] : [];
    return new LuxError('blocked', MESSAGES.blocked, { status, problems });
  }
  if (status === 413) return new LuxError('too_large', text ? `${MESSAGES.too_large} (${text})` : MESSAGES.too_large, { status });
  if (status === 415) return new LuxError('unsupported', text ? `${MESSAGES.unsupported} (${text})` : MESSAGES.unsupported, { status });
  if (status === 400 || status === 422) return new LuxError('invalid', text ? `${MESSAGES.invalid} (${text})` : MESSAGES.invalid, { status });
  return new LuxError('unavailable', status >= 500 ? `The photo service had a problem (error ${status}). Try again in a minute.` : MESSAGES.unavailable, { status });
}

export function notConfigured() { return new LuxError('not_configured', MESSAGES.not_configured); }
export const luxSettings = (cfg = config.lux) => (luxConfigured(cfg) ? { url: cfg.apiUrl, token: cfg.adminToken } : null);

async function readBody(res, max = 256 * 1024) {
  const chunks = []; let n = 0;
  for await (const c of res) { n += c.length; if (n <= max) chunks.push(c); }
  const text = Buffer.concat(chunks).toString('utf8');
  try { return JSON.parse(text); } catch { return null; }
}

// settings: { url, token }. timeoutMs: idle time with no bytes either way before the call is given up (an upload or a large
// zip keeps going as long as bytes move); totalMs: hard cap for small JSON calls.
export function createLuxClient(settings, { timeoutMs = 15000, uploadIdleMs = 120000 } = {}) {
  if (!settings) throw notConfigured();
  const base = new URL(settings.url.endsWith('/') ? settings.url : `${settings.url}/`);
  const token = settings.token;

  // Resolves with the upstream response once a 2xx head arrives; any other status is read (small) and thrown as a LuxError.
  function open(method, path, { headers = {}, body = null, idleMs = timeoutMs } = {}) {
    const url = new URL(path.replace(/^\//, ''), base);
    const mod = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (e) => { if (!settled) { settled = true; reject(e); } };
      const req = mod.request(url, { method, headers: { Accept: 'application/json', ...headers, Authorization: `Bearer ${token}` } }, (res) => {
        if (res.statusCode >= 200 && res.statusCode < 300) { settled = true; res.setTimeout?.(idleMs, () => res.destroy(new Error('idle'))); return resolve({ res, status: res.statusCode, headers: res.headers, abort: () => req.destroy() }); }
        readBody(res).then((b) => fail(errorFromResponse(res.statusCode, b, token)), () => fail(errorFromResponse(res.statusCode, null, token)));
      });
      req.setTimeout(idleMs, () => req.destroy(new Error('timeout')));
      req.on('error', () => fail(new LuxError('unavailable', MESSAGES.unavailable))); // never the socket text: it names the host
      if (body && typeof body.pipe === 'function') {
        body.on('error', () => { req.destroy(); fail(new LuxError('unavailable', 'The upload stopped before it finished.')); });
        body.pipe(req);
      } else if (body != null) req.end(body);
      else req.end();
    });
  }

  async function json(method, path, payload) {
    const body = payload === undefined ? null : Buffer.from(JSON.stringify(payload));
    const { res } = await open(method, path, { headers: body ? { 'Content-Type': 'application/json', 'Content-Length': String(body.length) } : {}, body });
    const out = await readBody(res, 8 * 1024 * 1024);
    if (out === null) throw new LuxError('unavailable', 'The photo service sent an answer RankHub could not read.');
    return out;
  }
  const seg = encodeURIComponent;

  return {
    listings: () => json('GET', '/api/listings'),
    createListing: (b) => json('POST', '/api/listings', b),
    listing: (lid) => json('GET', `/api/listings/${seg(lid)}`),
    patchListing: (lid, b) => json('PATCH', `/api/listings/${seg(lid)}`, b),
    queue: (lid) => json('GET', `/api/listings/${seg(lid)}/queue`),
    photo: (pid) => json('GET', `/api/photos/${seg(pid)}`),
    approve: (pid, versionId) => json('POST', `/api/photos/${seg(pid)}/approve`, { version_id: versionId }),
    unapprove: (pid) => json('DELETE', `/api/photos/${seg(pid)}/approve`),
    file: (pid, vid, kind) => open('GET', `/api/photos/${seg(pid)}/versions/${seg(vid)}/${seg(kind)}`, { headers: { Accept: '*/*' }, idleMs: 60000 }),
    original: (pid) => open('GET', `/api/photos/${seg(pid)}/original`, { headers: { Accept: '*/*' }, idleMs: 60000 }),
    deliver: (lid, set) => open('GET', `/api/listings/${seg(lid)}/deliver/${seg(set)}`, { headers: { Accept: 'application/zip, application/json' }, idleMs: 120000 }),
    // body: a Readable carrying multipart/form-data with the boundary in contentType. Chunked; lux reads it to disk.
    upload: async (lid, contentType, body) => {
      const { res } = await open('POST', `/api/listings/${seg(lid)}/photos`, { headers: { 'Content-Type': contentType, 'Transfer-Encoding': 'chunked' }, body, idleMs: uploadIdleMs });
      const out = await readBody(res);
      return out || { created: [] };
    },
  };
}

export const luxClient = (opts) => createLuxClient(luxSettings(), opts);
