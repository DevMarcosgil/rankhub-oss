// GHL parity W4.3 GHL-548: a workflow Webhook step can send its own request (GET, POST or PUT) to an https address the owner
// types, with custom headers, query parameters and a body. This file holds the request rules and the one network call. The
// address rules are the endpoint rules in src/crm/webhooks.js (resolvePublic: every answer must be public, and the socket connects
// to the address that was checked, so no second lookup). On top of those:
//   - https only; no redirects are followed (a 3xx is reported as a failure); 10 s deadline over the whole exchange; the reply
//     read is capped at 64 KB.
//   - Host, Content-Length, Transfer-Encoding and Cookie cannot be set as custom headers.
//   - Merge fields are filled in only after the owner's lines are parsed. Never in the scheme, host or port. Path and query values
//     are encoded per merge field; header values lose every control character; Cc / Bcc and the media list take none.
//   - Nothing about a header is logged or returned: a failure reports the HTTP status or a connection code, never the request.
//   - One attempt. A workflow POST is not idempotent, so a failed request is not retried.
// The step queues a job after its transaction commits (src/crm/workflows.js); the job rebuilds the request from the published
// definition, so the owner's headers are not copied into the job row.
import https from 'node:https';
import net from 'node:net';
import { resolvePublic, checkUrl, TIMEOUT_MS } from './webhooks.js';
import { config } from '../config.js';

export const CUSTOM_WEBHOOK_JOB = 'crm_custom_webhook_send';
export const METHODS = ['GET', 'POST', 'PUT'];
export const MAX_HEADERS = 20;
export const MAX_QUERY = 20;
export const MAX_BODY = 4000; // the step config keeps 4000 characters (validateDefinition)
export const MAX_BODY_MERGED = 10000; // the body after its merge fields are filled in
export const RESPONSE_CAP = 65536;
export const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'cookie']);
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/; // an HTTP header name (RFC 7230 token)
const PRINTABLE = /^[\t\x20-\x7e]*$/; // header values are printable ASCII; anything else would fail inside Node
const QUERY_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
const HAS_MERGE = (s) => /\{\{[^{}]*\}\}/.test(String(s ?? ''));
const MERGE_TOKEN = /\{\{[^{}]*\}\}/g;
const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '');

// "Name: value" lines -> { list } or { error }. Names are checked against the forbidden list; values may not hold line breaks.
export function parseHeaderLines(text) {
  const list = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const i = t.indexOf(':');
    if (i < 1) return { error: 'Headers: each line is Name: value' };
    const name = t.slice(0, i).trim();
    const value = t.slice(i + 1).trim();
    if (!TOKEN.test(name)) return { error: `Headers: ${name.slice(0, 40)} is not a valid header name` };
    if (FORBIDDEN_HEADERS.has(name.toLowerCase())) return { error: `Headers: ${name} cannot be set by a workflow` };
    if (!PRINTABLE.test(value) || value.length > 500) return { error: `Headers: the value for ${name} must be plain text under 500 characters` };
    list.push({ name, value });
  }
  if (list.length > MAX_HEADERS) return { error: `Headers: use at most ${MAX_HEADERS}` };
  return { list };
}

// "key=value" lines -> { list } or { error }. Names are simple words; values may hold merge fields.
export function parseQueryLines(text) {
  const list = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const i = t.indexOf('=');
    const key = (i < 0 ? t : t.slice(0, i)).trim();
    const value = i < 0 ? '' : t.slice(i + 1).trim();
    if (!QUERY_KEY.test(key)) return { error: `Query: ${key.slice(0, 40)} is not a valid parameter name` };
    if (value.length > 500) return { error: `Query: the value for ${key} is over 500 characters` };
    list.push({ key, value });
  }
  if (list.length > MAX_QUERY) return { error: `Query: use at most ${MAX_QUERY} parameters` };
  return { list };
}

// Splits an https URL into its origin (scheme, host, port: literal text the owner typed) and the rest (path and query).
export function splitCustomUrl(raw) {
  const t = String(raw ?? '').trim();
  const m = /^https:\/\/[^/?#]*/i.exec(t);
  if (!m) return null;
  return { origin: m[0], rest: t.slice(m[0].length) };
}

// The shape check on the owner's text, before any merge field is filled in. Returns an error message or null.
export function customShapeError({ url, method, headers, query, body }) {
  const raw = String(url ?? '').trim();
  if (!/^https:\/\//i.test(raw)) return 'The webhook URL must start with https://';
  const parts = splitCustomUrl(raw);
  if (HAS_MERGE(parts.origin)) return 'Merge fields are not allowed in the host of the webhook URL; type the host as text';
  try { checkUrl(parts.origin); } catch (e) { return String(e.message || 'The webhook URL is not allowed').slice(0, 160); }
  const m = String(method || 'POST').trim().toUpperCase();
  if (!METHODS.includes(m)) return 'The webhook method is GET, POST or PUT';
  const h = parseHeaderLines(headers);
  if (h.error) return h.error;
  const qs = parseQueryLines(query);
  if (qs.error) return qs.error;
  if (m !== 'GET' && String(body ?? '').length > MAX_BODY) return `The webhook body is over ${MAX_BODY} characters`;
  return null;
}

// Fills the merge fields of one text. `enc` writes a merged value; `literal` writes the owner's own text between them.
async function fillParts(text, merge, enc, literal = (s) => s) {
  const s = String(text ?? '');
  let out = ''; let last = 0;
  for (const m of s.matchAll(MERGE_TOKEN)) {
    out += literal(s.slice(last, m.index));
    out += enc(await merge(m[0]));
    last = m.index + m[0].length;
  }
  return out + literal(s.slice(last));
}

// The owner's step config -> the request to send, or { error }. `merge(token)` fills in one merge field (identity when none).
// A GET sends no body. The body is capped again after its merge fields are filled in.
export async function buildCustomSpec(cfg, merge = async (s) => s) {
  const shape = customShapeError(cfg);
  if (shape) return { error: shape };
  const parts = splitCustomUrl(cfg.url);
  const method = String(cfg.method || 'POST').trim().toUpperCase();
  const h = parseHeaderLines(cfg.headers);
  const qs = parseQueryLines(cfg.query);
  // Path: each segment that holds a merge field is filled and must not come out as "." or ".."; literal text is kept as typed.
  // Query: only merged values are encoded; the owner's own text is kept as typed (no double encoding).
  const qi = parts.rest.indexOf('?');
  const pathRaw = qi < 0 ? parts.rest : parts.rest.slice(0, qi);
  const queryRaw = qi < 0 ? '' : parts.rest.slice(qi);
  const pathSegs = [];
  for (const seg of pathRaw.split('/')) {
    const filled = await fillParts(seg, merge, (v) => encodeURIComponent(clean(v)));
    if (HAS_MERGE(seg) && (filled === '.' || filled === '..')) return { error: 'A merged path segment is . or .., which would move the request path; refused' };
    pathSegs.push(filled);
  }
  const restText = pathSegs.join('/') + await fillParts(queryRaw, merge, (v) => encodeURIComponent(clean(v)));
  const full = new URL(parts.origin + restText);
  const origin = new URL(parts.origin);
  if (full.protocol !== 'https:' || full.host !== origin.host || full.username || full.password) return { error: 'The webhook URL changed when its merge fields were filled in; check them' };
  full.hash = '';
  const extra = [];
  for (const { key, value } of qs.list) {
    extra.push(`${encodeURIComponent(key)}=${await fillParts(value, merge, (x) => encodeURIComponent(clean(x)))}`);
  }
  const search = [full.search.slice(1), ...extra].filter(Boolean).join('&');
  full.search = search;
  const headerList = [];
  for (const { name, value } of h.list) {
    const v = clean(await fillParts(value, merge, (x) => clean(x)));
    if (!PRINTABLE.test(v) || v.length > 500) return { error: `Headers: the value for ${name} must be plain text under 500 characters` };
    headerList.push({ name, value: v.trim() });
  }
  let text = '';
  if (method !== 'GET') {
    text = await fillParts(cfg.body, merge, (x) => x);
    if (text.length > MAX_BODY_MERGED) return { error: `The webhook body is over ${MAX_BODY_MERGED} characters once its merge fields are filled in` };
  }
  if (text && !headerList.some((x) => x.name.toLowerCase() === 'content-type')) headerList.push({ name: 'Content-Type', value: 'application/json' });
  return { url: full.toString(), method, headers: headerList, body: text };
}

// The media check for a workflow text, before it goes out. Only a text from a workflow can carry media set by the W4.3 step, so the
// flag decides for those; `check` is injectable for tests. Returns '' when the text may go, else the reason it may not.
export async function workflowMediaError(media, { flagOn = config.crm?.workflowSmsMedia === true, check = checkMediaUrl } = {}) {
  if (!Array.isArray(media) || !media.length) return '';
  if (!flagOn) return 'Attachments on workflow texts are turned off (CRM_WORKFLOW_SMS_MEDIA); this text was not sent';
  for (const url of media) {
    const chk = await check(url);
    if (!chk.ok) return `Attachment not sent: ${chk.error}`.slice(0, 255);
  }
  return '';
}

// The one network call. Never throws. Returns { ok, statusCode, ms, error }. lookup and request are injectable for tests.
// One deadline covers the whole exchange, the reply body included: when it passes, the socket is destroyed.
export async function sendCustomRequest(spec, { lookup, request = https.request, timeoutMs = TIMEOUT_MS } = {}) {
  const t0 = Date.now();
  const done = (r) => ({ ok: false, statusCode: null, error: '', ...r, ms: Date.now() - t0 });
  if (!spec || typeof spec.url !== 'string') return done({ error: 'No request to send' });
  let target;
  try { target = await resolvePublic(spec.url, lookup ? { lookup } : {}); }
  catch (e) { return done({ error: String(e.message || 'The address is not allowed').slice(0, 200) }); }
  const { url: u, address, family } = target;
  if (u.protocol !== 'https:') return done({ error: 'The webhook URL must start with https://' });
  const headers = {};
  for (const { name, value } of spec.headers || []) headers[name] = value;
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) headers['user-agent'] = 'RankHub-Workflow/1';
  if (spec.body) headers['content-length'] = Buffer.byteLength(spec.body);
  return new Promise((resolve) => {
    let settled = false;
    let req = null;
    const finish = (r) => { if (!settled) { settled = true; resolve(done(r)); } };
    const timer = setTimeout(() => { if (req) req.destroy(); finish({ error: `Timed out after ${Math.round(timeoutMs / 1000)} s` }); }, timeoutMs);
    const clear = () => clearTimeout(timer);
    req = request({
      protocol: 'https:', hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined, path: `${u.pathname}${u.search}`, method: spec.method || 'POST',
      servername: net.isIP(u.hostname) ? undefined : u.hostname,
      // Connect to the address that passed the guard; the name is never looked up a second time.
      lookup: (_h, opts, cb) => (opts && opts.all ? cb(null, [{ address, family }]) : cb(null, address, family)),
      headers,
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 200 && status < 300) finish({ ok: true, statusCode: status });
      else if (status >= 300 && status < 400) finish({ statusCode: status, error: `Redirect refused (HTTP ${status}); redirects are not followed` });
      else finish({ statusCode: status, error: `HTTP ${status}` });
      // The reply body is read only up to the cap and then dropped. The deadline still covers it: it is not cleared on headers.
      let seen = 0;
      res.on('data', (d) => { seen += d.length; if (seen > RESPONSE_CAP) { res.destroy(); if (req) req.destroy(); clear(); } });
      res.on('end', clear);
      res.on('close', clear);
      res.on('error', () => {});
      res.resume();
    });
    req.on('error', (e) => { clear(); finish({ error: `Could not complete the request${e?.code ? ` (${String(e.code).slice(0, 40)})` : ''}` }); });
    req.end(spec.body || undefined);
  });
}

// ---------- attachment check for a text (D-A3-062) ----------
// A HEAD request to one attachment URL, made the same guarded way (public addresses only, connect to the checked address, no
// redirects, 10 s). The file must answer 2xx, be one of MEDIA_TYPES and declare a Content-Length within MEDIA_MAX_BYTES.
// Returns { ok } or { ok: false, error }. Never throws.
export const MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/gif'];
export const MEDIA_MAX_BYTES = 5 * 1024 * 1024;
export async function checkMediaUrl(raw, { lookup, request = https.request, timeoutMs = TIMEOUT_MS } = {}) {
  let target;
  try { target = await resolvePublic(raw, lookup ? { lookup } : {}); }
  catch (e) { return { ok: false, error: String(e.message || 'Address not allowed').slice(0, 200) }; }
  const { url: u, address, family } = target;
  const head = await new Promise((resolve) => {
    let settled = false; let req = null;
    const finish = (r) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => { if (req) req.destroy(); finish({ error: 'Timed out' }); }, timeoutMs);
    req = request({
      protocol: 'https:', hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined, path: `${u.pathname}${u.search}`, method: 'HEAD',
      servername: net.isIP(u.hostname) ? undefined : u.hostname,
      lookup: (_h, opts, cb) => (opts && opts.all ? cb(null, [{ address, family }]) : cb(null, address, family)),
      headers: { 'user-agent': 'RankHub-Workflow/1' },
    }, (res) => { finish({ statusCode: res.statusCode || 0, headers: res.headers || {} }); res.resume(); });
    req.on('error', (e) => finish({ error: `Could not reach the file${e?.code ? ` (${String(e.code).slice(0, 40)})` : ''}` }));
    req.end();
  });
  if (head.error) return { ok: false, error: head.error };
  if (head.statusCode < 200 || head.statusCode >= 300) return { ok: false, error: `The file did not answer OK (HTTP ${head.statusCode})` };
  const type = String(head.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!MEDIA_TYPES.includes(type)) return { ok: false, error: `The file type ${type || 'unknown'} is not allowed (JPEG, PNG or GIF)` };
  const size = Number(head.headers['content-length']);
  if (!Number.isFinite(size) || size <= 0) return { ok: false, error: 'The file does not say how big it is' };
  if (size > MEDIA_MAX_BYTES) return { ok: false, error: 'The file is over 5 MB' };
  return { ok: true };
}
