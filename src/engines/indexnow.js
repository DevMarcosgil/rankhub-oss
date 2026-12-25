// IndexNow for one project (SEO indexing lane; flag SEO_INDEXNOW, default off).
//
// The protocol, as the open-seo port and the measured notes in the JARVIS indexnow-submit-v2 skill describe it:
//   - The key is made by us (8 to 128 letters, digits or dashes). The owner hosts it at https://<host>/<key>.txt with
//     only the key in the file. The engine fetches that file before it trusts a submission.
//   - One POST per host: {host, key, urlList}. Every URL must be on that host. Up to 10,000 URLs per request (we send
//     at most MAX_URLS per press).
//   - Engines share submissions with each other, so one accepted request reaches all of them. A 429, a 5xx or no answer
//     moves on to the next engine. Google does not take part in IndexNow.
//   - 202 means the JSON was parsed, not that the key file was verified, so we check the file ourselves first.
//
// Every number and status on the page is what the engine answered, with the time it was logged. A host whose key file
// is not found is never sent to an engine: it is logged as refused.
import crypto from 'node:crypto';
import { domainToASCII } from 'node:url';
import { q, one } from '../db.js';
import { safeFetch } from '../util/safe-fetch.js';
import { consumeRateLimit } from '../security.js';

export const ENDPOINTS = ['https://www.bing.com/indexnow', 'https://yandex.com/indexnow', 'https://indexnow.yep.com/indexnow'];
export const MAX_URLS = 500;      // per press; IndexNow itself accepts 10,000 per request
export const MAX_URL_LENGTH = 2048;
export const TIMEOUT_MS = 10_000;
export const KEY_RX = /^[A-Za-z0-9-]{8,128}$/;

// Test seams: the engine POST and the key-file fetch. Production uses fetch and the public-address-only fetch.
export const deps = {
  fetch: (url, init) => globalThis.fetch(url, init),
  keyFetch: (url) => safeFetch(url, { timeoutMs: TIMEOUT_MS, maxBytes: 4096, redirect: 'manual' }),
};

// A project domain as a bare host name, or '' when it is not one. Scheme and a leading www. are dropped; a path is cut
// at the first slash. Anything with a query, fragment, credentials, backslash, port or trailing dot is refused, and the
// rest is converted to ASCII (IDNA) and must match a host-name pattern.
const HOST_RX = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/;
export function normDomain(raw) {
  let s = String(raw ?? '').trim().toLowerCase().replace(/^https?:\/\//, '');
  if (/[?#@\\]/.test(s) || s.endsWith('.')) return '';
  s = s.split('/')[0];
  if (s.includes(':')) return '';
  s = s.replace(/^www\./, '');
  const ascii = domainToASCII(s);
  return ascii && HOST_RX.test(ascii) ? ascii : '';
}

export const keyFileUrl = (host, key) => `https://${host}/${key}.txt`;

export function newKey() { return crypto.randomBytes(16).toString('hex'); }

export async function getKey(scope) {
  return one('SELECT key_value, created_at, checked_at, check_status FROM seo_indexnow_keys WHERE workspace_id = ? AND project_id = ?', [scope.workspaceId, scope.projectId]);
}

// The project's key, made on first use. INSERT IGNORE keeps a concurrent first use from replacing the saved key.
export async function ensureKey(scope) {
  const have = await getKey(scope);
  if (have) return { ...have, created: false };
  const r = await q('INSERT IGNORE INTO seo_indexnow_keys (workspace_id, project_id, key_value) VALUES (?, ?, ?)', [scope.workspaceId, scope.projectId, newKey()]);
  return { ...(await getKey(scope)), created: r.affectedRows === 1 };
}

// Reads the key file once. Returns a status the page can say in plain words.
export async function checkKeyFile(host, key) {
  let res;
  try {
    res = await deps.keyFetch(keyFileUrl(host, key));
  } catch (e) {
    const timedOut = /timed out|timeout/i.test(String(e?.message || ''));
    return timedOut
      ? { status: 'unknown', message: `https://${host} did not answer in time, so the key file could not be checked. Try again.` }
      : { status: 'unreachable', message: `https://${host}/${key}.txt could not be reached.` };
  }
  if (res.status >= 300 && res.status < 400) return { status: 'redirects', message: `The key file on https://${host} redirects. It must sit at https://${host}/${key}.txt itself, with no redirect.` };
  if (res.status === 404 || res.status === 410) return { status: 'missing', message: `No key file at https://${host}/${key}.txt. Upload it there, then check again.` };
  if (!res.ok) return { status: 'unknown', message: `https://${host} answered HTTP ${res.status} for the key file. Try again later.` };
  const body = await res.text().catch(() => null);
  if (body === null) return { status: 'unknown', message: `The key file on https://${host} could not be read. Try again.` };
  if (body.trim() === key) return { status: 'found', message: `Key file found at https://${host}/${key}.txt.` };
  return { status: 'wrong_content', message: `The key file on https://${host} must contain only the key, nothing else.` };
}

export async function recordKeyCheck(scope, status) {
  await q('UPDATE seo_indexnow_keys SET checked_at = NOW(3), check_status = ? WHERE workspace_id = ? AND project_id = ?', [status, scope.workspaceId, scope.projectId]);
}

// Splits what the user typed into accepted URLs (grouped by host) and rejected lines with the reason.
export function parseUrls(domain, input) {
  const lines = Array.isArray(input) ? input : String(input || '').split(/[\r\n,]+/);
  const dom = normDomain(domain);
  const hosts = new Map();
  const rejected = [];
  const seen = new Set();
  for (const raw of lines) {
    const text = String(raw || '').trim();
    if (!text) continue;
    if (text.length > MAX_URL_LENGTH) { rejected.push({ input: text.slice(0, 80), reason: 'too long' }); continue; }
    const url = URL.parse(text);
    if (!url || !['http:', 'https:'].includes(url.protocol)) { rejected.push({ input: text.slice(0, 200), reason: 'not an http or https URL' }); continue; }
    if (url.username || url.password) { rejected.push({ input: text.slice(0, 200), reason: 'contains credentials' }); continue; }
    if (url.port) { rejected.push({ input: text.slice(0, 200), reason: 'uses a port other than the default' }); continue; }
    const host = url.hostname.toLowerCase();
    if (!dom || !(host === dom || host.endsWith(`.${dom}`))) { rejected.push({ input: text.slice(0, 200), reason: `not on ${dom || 'the project domain'}` }); continue; }
    url.hash = '';
    const clean = url.toString();
    if (seen.has(clean)) continue;
    seen.add(clean);
    if (!hosts.has(host)) hosts.set(host, []);
    hosts.get(host).push(clean);
  }
  const accepted = [...seen].length;
  return { hosts, accepted, rejected };
}

// Maps an engine's HTTP answer to an outcome and a sentence for the page.
export function describeStatus(status, count) {
  const n = `${count} URL${count === 1 ? '' : 's'}`;
  if (status === null || status === undefined) return { outcome: 'failed', message: 'No engine answered. Try again later.' };
  if (status === 200) return { outcome: 'submitted', message: `Accepted ${n}.` };
  if (status === 202) return { outcome: 'submitted', message: `Received ${n}. The engine checks the key file on its own schedule.` };
  if (status === 400) return { outcome: 'failed', message: 'The engine rejected the request as malformed.' };
  if (status === 403) return { outcome: 'failed', message: 'The engine rejected the key. Check that the key file holds only the key.' };
  if (status === 422) return { outcome: 'failed', message: 'The engine rejected the URLs or the key file. Every URL must sit on the host it is sent for.' };
  if (status === 429) return { outcome: 'failed', message: 'The engines are rate limiting. Try again later.' };
  return { outcome: 'failed', message: `The engine answered HTTP ${status}.` };
}

// One host, one POST. Falls through to the next engine only on no answer, 429 or 5xx.
export async function postToEngines(host, key, urlList) {
  const body = JSON.stringify({ host, key, urlList });
  let last = { endpoint: null, status: null };
  for (const endpoint of ENDPOINTS) {
    let status = null;
    try {
      const res = await deps.fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      status = res.status;
      await res.text().catch(() => '');
    } catch {
      status = null;
    }
    last = { endpoint, status };
    if (status !== null && status !== 429 && status < 500) break;
  }
  return { ...last, ...describeStatus(last.status, urlList.length) };
}

async function logRow(scope, row) {
  await q('INSERT INTO seo_indexnow_log (workspace_id, project_id, batch_id, host, endpoint, url_count, status_code, outcome, message, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [scope.workspaceId, scope.projectId, row.batchId, row.host, row.endpoint || null, row.urlCount, row.statusCode ?? null, row.outcome, String(row.message || '').slice(0, 255), scope.userId ?? null]);
}

// Rate limit: one submit per project per minute and 20 per UTC day. Counted in the shared security bucket, so a refused
// press still counts (no hammering by retrying).
export async function allowSubmit(scope) {
  const base = `indexnow:${scope.workspaceId}:${scope.projectId}`;
  if (!(await consumeRateLimit(`${base}:min`, { limit: 1, seconds: 60 }))) return { ok: false, message: 'One submit per minute per project. Wait a minute and try again.' };
  if (!(await consumeRateLimit(`${base}:day`, { limit: 20, seconds: 86400 }))) return { ok: false, message: 'Daily limit reached: 20 submits per project per day.' };
  return { ok: true };
}

// The whole submit. Caller has already checked the role and the confirm tick.
export async function submit(scope, { domain, urls }) {
  const parsed = parseUrls(domain, urls);
  if (!parsed.accepted) return { ok: false, message: 'No URL on this project\'s domain to send.', rejected: parsed.rejected };
  if (parsed.accepted > MAX_URLS) return { ok: false, message: `Send at most ${MAX_URLS} URLs per press (you gave ${parsed.accepted}).`, rejected: parsed.rejected };
  const limit = await allowSubmit(scope);
  if (!limit.ok) return { ok: false, message: limit.message, rejected: parsed.rejected };
  const key = (await ensureKey(scope)).key_value;
  const batchId = crypto.randomBytes(8).toString('hex');
  const hosts = [];
  for (const [host, list] of parsed.hosts) {
    const check = await checkKeyFile(host, key);
    if (host === normDomain(domain)) await recordKeyCheck(scope, check.status);
    if (check.status !== 'found') {
      const row = { batchId, host, endpoint: null, urlCount: list.length, statusCode: null, outcome: 'refused', message: check.message };
      await logRow(scope, row);
      hosts.push(row);
      continue;
    }
    const sent = await postToEngines(host, key, list);
    const row = { batchId, host, endpoint: sent.endpoint, urlCount: list.length, statusCode: sent.status, outcome: sent.outcome, message: sent.message };
    await logRow(scope, row);
    hosts.push(row);
  }
  return { ok: true, batchId, hosts, rejected: parsed.rejected };
}

export async function recentLog(scope, limit = 50) {
  const rows = await q('SELECT batch_id, host, endpoint, url_count, status_code, outcome, message, created_at FROM seo_indexnow_log WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT ?', [scope.workspaceId, scope.projectId, Math.max(1, Math.min(200, Number(limit) || 50))]);
  return rows;
}
