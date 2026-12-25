import {propertyDeliveryAllowed} from '../pm/subscriptions.js';
import { workspaceHold } from '../launch/workspace-delivery.js';
// Outbound workflow webhooks (JobNimbus batch 4, JN-179 / JN-183 / JN-223). The workflow step only records intent:
// after its transaction commits it queues crm_webhook_deliver on RankHub's job table, and the job POSTs the JSON
// snapshot { event, contact, job, run_id } to the project's endpoint.
//
//   - Signed: X-RankHub-Signature: sha256=<HMAC-SHA256(endpoint secret, raw body) hex>. The receiver recomputes it.
//   - SSRF guard: http(s) only, no credentials in the URL, every DNS answer must be public (no 10/8, 172.16/12,
//     192.168/16, 127/8, 169.254/16, 0/8, 100.64/10, multicast; IPv6 only global unicast 2000::/3 minus Teredo and
//     documentation (6to4 by its embedded IPv4), IPv4-mapped by the IPv4 rules; see isPrivateIp), and
//     the socket connects to the address that was checked (no second lookup, so no DNS rebinding). No redirects.
//   - 10 s timeout. Four attempts (1 + 3 retries at 1, 5 and 25 minutes) through the job queue; every attempt is a
//     crm_webhook_deliveries row (status code, ms, error, attempt).
import crypto from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { q, one } from '../db.js';
import { registerJob } from '../jobs.js';
import { fail, str, idOf, activity, tx } from './store.js';

export const WEBHOOK_JOB = 'crm_webhook_deliver';
export const MAX_ATTEMPTS = 4;
export const BACKOFF_SECONDS = [60, 300, 1500];
export const TIMEOUT_MS = 10000;

// ---------- signing ----------
export const newSecret = () => crypto.randomBytes(32).toString('hex');
export function signBody(secret, body) {
  return `sha256=${crypto.createHmac('sha256', String(secret)).update(typeof body === 'string' ? body : JSON.stringify(body)).digest('hex')}`;
}
export function verifySignature(secret, body, header) {
  const want = Buffer.from(signBody(secret, body)); const got = Buffer.from(String(header || ''));
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

// ---------- SSRF guard ----------
function v4Private(ip) {
  const p = ip.split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0 && p[2] === 0) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}
// true for any address a webhook must never reach (and for anything that is not an IP at all).
export function isPrivateIp(ip) {
  const s = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const kind = net.isIP(s);
  if (kind === 4) return v4Private(s);
  if (kind !== 6) return true;
  // r6 photoai (2026-10-05) hardening: every spelling is expanded to 8 words first, so the compressed, expanded and
  // dotted-quad forms of one address classify the same. Only global unicast (2000::/3) can pass; that alone refuses
  // ::, ::1, IPv4-compatible ::a.b.c.d, SIIT ::ffff:0:a.b.c.d, NAT64 64:ff9b::/96 and 64:ff9b:1::/48, discard 100::/64,
  // ULA fc00::/7 (incl. the EC2 metadata fd00:ec2::254), link-local fe80::/10, site-local fec0::/10 and multicast.
  // IPv4-mapped ::ffff:a.b.c.d follows the IPv4 rules. Inside 2000::/3: Teredo 2001::/32, and documentation 2001:db8::/32
  // are refused too; 6to4 2002::/16 is judged by the IPv4 address it embeds.
  const w = v6Words(s);
  if (!w) return true;
  if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0xffff) return v4Private(`${w[6] >> 8}.${w[6] & 255}.${w[7] >> 8}.${w[7] & 255}`);
  if ((w[0] & 0xe000) !== 0x2000) return true;
  // 6to4 2002::/16 follows the IPv4 rules for the address it embeds (same policy as src/engines/broken-links-guard.js,
  // merged with main 2026-10-05): 2002:7f00:1:: (127.0.0.1) is refused, 2002:5db8:d822:: (93.184.216.34) passes.
  if (w[0] === 0x2002) return v4Private(`${w[1] >> 8}.${w[1] & 255}.${w[2] >> 8}.${w[2] & 255}`);
  return w[0] === 0x2001 && (w[1] === 0 || w[1] === 0x0db8);
}
// '2002:7f00:1::' -> [0x2002, 0x7f00, 1, 0, 0, 0, 0, 0]; a zone (%eth0) is dropped; a trailing dotted quad becomes two
// words. null when the text does not expand to exactly 8 words.
export function v6Words(ip) {
  let t = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const dotted = t.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (dotted) {
    const p = dotted.slice(1).map(Number);
    if (p.some(n => n > 255)) return null;
    t = `${t.slice(0, -dotted[0].length)}${((p[0] << 8) | p[1]).toString(16)}:${((p[2] << 8) | p[3]).toString(16)}`;
  }
  const parts = t.split('::');
  if (parts.length > 2) return null;
  const head = parts[0] ? parts[0].split(':') : [];
  const tail = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const fill = parts.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (parts.length === 2 && fill < 1)) return null;
  const words = [...head, ...Array(fill).fill('0'), ...tail];
  if (words.length !== 8 || words.some(x => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return words.map(x => parseInt(x, 16));
}
// Syntax only (used when an endpoint is saved): http(s), a host, no user:password@.
export function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { fail(400, 'Enter a full URL starting with https://'); }
  if (!['http:', 'https:'].includes(u.protocol)) fail(400, 'Webhook URLs must start with https:// (or http://)');
  if (u.username || u.password) fail(400, 'Put credentials in your receiver, not in the URL');
  if (!u.hostname) fail(400, 'The URL needs a host');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && isPrivateIp(host)) fail(400, 'Private, loopback and link-local addresses are not allowed');
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host)) fail(400, 'Local host names are not allowed');
  return u;
}
// Resolves the host and refuses unless every answer is public. Returns { url, address, family }.
export async function resolvePublic(raw, { lookup = dns.promises.lookup } = {}) {
  let u;
  try { u = checkUrl(raw); } catch (e) { throw new Error(e.message); }
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const answers = net.isIP(host) ? [{ address: host, family: net.isIP(host) }] : await lookup(host, { all: true, verbatim: true });
  const list = Array.isArray(answers) ? answers : [answers];
  if (!list.length) throw new Error(`${host} did not resolve`);
  const bad = list.find((a) => isPrivateIp(a.address));
  if (bad) throw new Error(`${host} resolves to a private or reserved address (${bad.address}); refused`);
  return { url: u, address: list[0].address, family: list[0].family || net.isIP(list[0].address) };
}

// The JSON a receiver gets. Integer cents; only the fields a Zap needs, never internal columns.
export function webhookBody({ event, contact, job, runId }) {
  return {
    event: String(event || ''),
    contact: contact ? { id: contact.id, name: contact.name, email: contact.email || '', phone: contact.phone || '', company: contact.company || '', source: contact.source || '' } : null,
    job: job ? { id: job.id, job_code: job.job_code, status: job.status, type: job.type || '', price_cents: job.price_cents == null ? null : Number(job.price_cents), lead_source: job.lead_source || '', sales_rep: job.sales_rep || '', address: job.address || '' } : null,
    run_id: runId ?? null,
  };
}

// One signed POST. Never throws: { ok, statusCode, ms, error }.
export async function postSigned({ url, secret, body, deliveryKey = '', event = '', timeoutMs = TIMEOUT_MS, lookup }) {
  const t0 = Date.now();
  let target;
  try { target = await resolvePublic(url, lookup ? { lookup } : {}); } catch (e) { return { ok: false, statusCode: null, ms: Date.now() - t0, error: e.message.slice(0, 500) }; }
  const { url: u, address, family } = target;
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve) => {
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ ...r, ms: Date.now() - t0 }); } };
    const req = mod.request({
      protocol: u.protocol, hostname: u.hostname.replace(/^\[|\]$/g, ''), port: u.port || undefined, path: `${u.pathname}${u.search}`, method: 'POST',
      servername: net.isIP(u.hostname) ? undefined : u.hostname,
      // Connect to the address that passed the guard; never look the name up a second time.
      lookup: (_h, opts, cb) => (opts && opts.all ? cb(null, [{ address, family }]) : cb(null, address, family)),
      headers: { 'content-type': 'application/json', 'user-agent': 'RankHub-Webhooks/1', 'x-rankhub-signature': signBody(secret, body), 'x-rankhub-delivery': deliveryKey, 'x-rankhub-event': event, 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      let seen = 0;
      res.on('data', (d) => { seen += d.length; if (seen > 65536) res.destroy(); });
      const good = res.statusCode >= 200 && res.statusCode < 300;
      // 'close' also fires when an oversized reply was cut off above; the status line is what counts.
      res.on('close', () => done({ ok: good, statusCode: res.statusCode, error: good ? '' : `HTTP ${res.statusCode}` }));
      res.on('error', () => {});
    });
    const timer = setTimeout(() => { req.destroy(new Error(`Timed out after ${Math.round(timeoutMs / 1000)} s`)); }, timeoutMs);
    req.on('error', (e) => done({ ok: false, statusCode: null, error: String(e.message || e).slice(0, 500) }));
    req.end(body);
  });
}
// Seconds to wait before attempt n+1 (n = the attempt that just failed), or null when it was the last.
export const backoffAfter = (attempt) => (attempt < MAX_ATTEMPTS ? BACKOFF_SECONDS[Math.min(attempt - 1, BACKOFF_SECONDS.length - 1)] : null);

// ---------- endpoints (owner/admin manage) ----------
export async function listEndpoints(scope) {
  return q('SELECT id, name, url, secret, active, created_at FROM crm_webhook_endpoints WHERE workspace_id=? AND project_id=? ORDER BY id LIMIT 50', [scope.workspaceId, scope.projectId]);
}
export async function createEndpoint(scope, input) {
  const u = checkUrl(input.url);
  const name = str(input.name, { max: 80, label: 'Name' }) || u.hostname;
  return tx(async (db) => {
    const n = await db.get('SELECT COUNT(*) AS n FROM crm_webhook_endpoints WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
    if (Number(n.n) >= 20) fail(400, 'Use up to 20 webhook endpoints per project');
    const r = await db.run('INSERT INTO crm_webhook_endpoints (workspace_id, project_id, name, url, secret, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, u.toString().slice(0, 500), newSecret(), scope.userId ?? null]);
    await activity(db, scope, 'webhook.endpoint.created', r.insertId, name);
    return { id: r.insertId };
  });
}
export async function setEndpoint(scope, input) {
  const id = idOf(input.endpoint_id, 'Endpoint');
  const row = await one('SELECT id FROM crm_webhook_endpoints WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Endpoint not found');
  if (input.rotate) await q('UPDATE crm_webhook_endpoints SET secret=? WHERE id=?', [newSecret(), id]);
  else await q('UPDATE crm_webhook_endpoints SET active=? WHERE id=?', [['1', 'true', 'on', 1, true].includes(input.active) ? 1 : 0, id]);
  return { id };
}
export async function recentDeliveries(scope, limit = 50) {
  return q(`SELECT d.id, d.endpoint_id, e.name AS endpoint, d.delivery_key, d.run_id, d.event, d.attempt, d.status, d.status_code, d.ms, d.error, d.created_at
    FROM crm_webhook_deliveries d LEFT JOIN crm_webhook_endpoints e ON e.id=d.endpoint_id WHERE d.workspace_id=? AND d.project_id=? ORDER BY d.id DESC LIMIT ${Math.max(1, Math.min(200, Number(limit) || 50))}`, [scope.workspaceId, scope.projectId]);
}

// ---------- delivery job ----------
// payload: { key, endpointId, deliveryKey, body (string), attempt, runId, event, projectId }
export async function deliver(job, { post = postSigned } = {}) {
  const p = job.payload || {};
  const attempt = Math.max(1, Number(p.attempt) || 1);
  const ep = await one('SELECT * FROM crm_webhook_endpoints WHERE id=? AND workspace_id=?', [Number(p.endpointId) || 0, job.workspace_id]);
  const log = (r, status) => q('INSERT IGNORE INTO crm_webhook_deliveries (workspace_id, project_id, endpoint_id, delivery_key, run_id, event, attempt, status, status_code, ms, error) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [job.workspace_id, ep?.project_id ?? (Number(p.projectId) || 0), Number(p.endpointId) || 0, String(p.deliveryKey || '').slice(0, 80), p.runId ?? null, String(p.event || '').slice(0, 48), attempt, status, r.statusCode ?? null, r.ms ?? null, String(r.error || '').slice(0, 500)]);
  if (!ep || !ep.active) { await log({ error: ep ? 'Endpoint is turned off' : 'Endpoint was removed' }, 'skipped'); return { done: true, result: { skipped: true } }; }
  const propertyJob=p.pmSubscription||String(p.deliveryKey||'').startsWith('property:')||String(p.event||'').startsWith('pm.');
  if(propertyJob && !await propertyDeliveryAllowed(job.workspace_id,ep,p)){
    await log({error:'Property subscription inactive'},'skipped');
    return {done:true,result:{skipped:true}};
  }
  const paused = await workspaceHold(job.workspace_id, 'crm_workflow_webhooks');
  if (paused) { await log({ error: paused }, 'skipped'); return { done: true, result: { skipped: true, error: paused } }; }
  const r = await post({ url: ep.url, secret: ep.secret, body: String(p.body || '{}'), deliveryKey: String(p.deliveryKey || ''), event: String(p.event || '') });
  const wait = r.ok || (propertyJob && p.manual===true) ? null : backoffAfter(attempt);
  await log(r, r.ok ? 'ok' : wait ? 'retrying' : 'failed');
  if (r.ok || wait == null) return { done: true, result: { ok: r.ok, attempt, statusCode: r.statusCode } };
  const next = new Date(Date.now() + wait * 1000).toISOString().slice(0, 19).replace('T', ' ');
  return { done: false, next, payload: { ...p, attempt: attempt + 1 } };
}
registerJob(WEBHOOK_JOB, (job) => deliver(job));

// ---------- W10.4 (GHL-246): search and filter the delivery log ----------
// Every filter is optional. The query is always limited to the workspace and the project; a delivery row of another
// project never matches. text is matched against the event name (LIKE, wildcards escaped). Rows carry error_class, not the error text.
export const DELIVERY_STATUSES = ['ok', 'retrying', 'failed', 'skipped'];
export async function searchDeliveries(scope, f = {}) {
  const where = ['d.workspace_id=?', 'd.project_id=?'];
  const args = [scope.workspaceId, scope.projectId];
  if (f.endpointId != null && f.endpointId !== '') { where.push('d.endpoint_id=?'); args.push(idOf(f.endpointId, 'Endpoint')); }
  if (f.status) {
    if (!DELIVERY_STATUSES.includes(String(f.status))) fail(400, `Status must be one of ${DELIVERY_STATUSES.join(', ')}`);
    where.push('d.status=?'); args.push(String(f.status));
  }
  if (f.event) { where.push('d.event=?'); args.push(String(f.event).slice(0, 48)); }
  // text matches the event name only: the stored error text can name a host, so it is never searched or returned.
  const text = String(f.text || '').trim().slice(0, 80);
  if (text) { const like = `%${text.replace(/[\\%_]/g, '\\$&')}%`; where.push('d.event LIKE ?'); args.push(like); }
  const limit = Math.max(1, Math.min(100, Number(f.limit) || 25));
  const offset = Math.max(0, Number(f.offset) || 0);
  const from = 'FROM crm_webhook_deliveries d LEFT JOIN crm_webhook_endpoints e ON e.id=d.endpoint_id AND e.workspace_id=d.workspace_id';
  const rows = await q(`SELECT d.id, d.endpoint_id, e.name AS endpoint, d.delivery_key, d.run_id, d.event, d.attempt, d.status, d.status_code, d.ms, d.error, d.created_at ${from} WHERE ${where.join(' AND ')} ORDER BY d.id DESC LIMIT ${limit} OFFSET ${offset}`, args);
  // keepError is for the signed-in Connections page only (it already shows the error text in the unfiltered log); the API never sets it.
  const items = rows.map(({ error, ...r }) => ({ ...r, error_class: errorClass(r.status, r.status_code, error), ...(f.keepError ? { error } : {}) }));
  const n = await one(`SELECT COUNT(*) AS n ${from} WHERE ${where.join(' AND ')}`, args);
  return { items, total: Number(n?.n || 0), limit, offset };
}
// W10.9 GHL-246: the delivery counts per result for the Connections page header (this project only), so "3 failed" is one click away.
export async function deliveryCounts(scope) {
  // One row is stored per attempt, so only the latest attempt of each delivery counts: a delivery that failed twice and then succeeded is one "ok".
  const rows = await q(`SELECT d.status, COUNT(*) AS n FROM crm_webhook_deliveries d WHERE d.workspace_id=? AND d.project_id=?
    AND d.attempt=(SELECT MAX(d2.attempt) FROM crm_webhook_deliveries d2 WHERE d2.workspace_id=d.workspace_id AND d2.project_id=d.project_id AND d2.endpoint_id=d.endpoint_id AND d2.delivery_key=d.delivery_key) GROUP BY d.status`, [scope.workspaceId, scope.projectId]);
  const out = Object.fromEntries(DELIVERY_STATUSES.map((k) => [k, 0]));
  for (const r of rows) if (r.status in out) out[r.status] = Number(r.n);
  return out;
}
// The class of a delivery's failure, from its stored error text. The text is not returned (it can name a host).
export function errorClass(status, statusCode, text = '') {
  if (status === 'ok') return null;
  if (statusCode != null) return 'http_status';
  const t = String(text || '');
  if (!t) return null;
  if (/timed out/i.test(t)) return 'timeout';
  if (/private|reserved|did not resolve/i.test(t)) return 'address_refused';
  if (/turned off|was removed/i.test(t)) return 'endpoint_inactive';
  return 'connection_error';
}
