// GoHighLevel parity W9.3 (GHL-750 number pools and dynamic number insertion). A pool's tracking numbers go on a project's website
// through one script tag. The script asks the public endpoint for a number for this visitor; the same visitor always gets the same
// number of the pool (poolPick in rules.js), and the visit is written down with the keyword and source the page passed in.
// Owner or admin creates the key (shown once; only its SHA-256 is stored). Unknown keys, pools with no active numbers and bad input
// all get the same answer: { number: null }. Nothing here calls a carrier. Flag: CRM_PHONE_DNI=1 (config.crm.phoneDni), default off.
// Writes are bounded: one row per visitor, number and page per 30 minutes; a daily cap per pool; 90-day retention (purgeOldVisits).
// Not built yet (see the GHL-750 row in MASTER-LIST.tsv): tying an inbound call back to the visit that saw its number.
import crypto from 'node:crypto';
import { config } from '../../config.js';
import { q, one } from '../../db.js';
import { fail, activity, tx } from '../store.js';
import { consumeRateLimit } from '../../security.js';
import * as R from './rules.js';

export const KEY_RE = /^[a-f0-9]{32}$/;
const VISITOR_RE = /^[A-Za-z0-9_-]{8,64}$/;
const NONE = { number: null };
export const hashKey = (key) => crypto.createHash('sha256').update(String(key)).digest('hex');
export const visitorHash = (workspaceId, visitor) => crypto.createHash('sha256').update(`${workspaceId}:${visitor}`).digest('hex');

// What a site may pass in. Anything that does not fit is dropped, never stored or echoed.
export function cleanKeyword(v) { return String(v ?? '').replace(/[^\p{L}\p{N} '-]/gu, '').trim().slice(0, 80); }
export function cleanSource(v) { const s = String(v ?? '').trim().toLowerCase(); return /^[a-z0-9_-]{1,40}$/.test(s) ? s : ''; }
export function cleanPage(v) { const s = String(v ?? '').trim(); return s.startsWith('/') && s.length <= 200 && /^\/[A-Za-z0-9/_.~-]*$/.test(s) ? s : ''; }

// Owner or admin (the tool checks the role). Creating a key again replaces the old one: the old snippet stops working.
export async function createSnippet(scope, input) {
  if (!config.crm?.phoneDni) fail(409, 'Pool numbers on websites are off on this server (CRM_PHONE_DNI is not set).');
  const id = Number(input.pool_id) || 0;
  const pool = await one('SELECT id, name FROM crm_number_pools WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!pool) fail(404, 'Pool not found');
  const key = crypto.randomBytes(16).toString('hex');
  await q('UPDATE crm_number_pools SET dni_key_hash=? WHERE id=? AND workspace_id=? AND project_id=?', [hashKey(key), pool.id, scope.workspaceId, scope.projectId]);
  await activity({ run: q }, scope, 'phone.pool.snippet', pool.id, `website snippet key created for ${pool.name}`);
  const src = `${config.appUrl}/dni/${key}.js`;
  return {
    pool_id: Number(pool.id), key_shown_once: true,
    snippet: `<script src="${src}" async></script>`,
    example: '<a href="tel:" data-rh-number>(000) 000-0000</a>',
    note: 'Put the snippet once in the page head or before </body>. Mark each element that shows the number with data-rh-number (a link is also set to tel:). Its text is the number to show if the script does not run.',
  };
}

// Owner or admin (the tool checks the role). Clears the key: the snippet stops getting numbers. Same rule as creating a key.
export async function disableSnippet(scope, input) {
  const id = Number(input.pool_id) || 0;
  const pool = await one('SELECT id, name FROM crm_number_pools WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!pool) fail(404, 'Pool not found');
  await q('UPDATE crm_number_pools SET dni_key_hash=NULL WHERE id=? AND workspace_id=? AND project_id=?', [pool.id, scope.workspaceId, scope.projectId]);
  await activity({ run: q }, scope, 'phone.pool.snippet', pool.id, `website snippet disabled for ${pool.name}`);
  return { pool_id: Number(pool.id), disabled: true };
}

// For the Phone page: which pools have a snippet key. The hash itself never leaves the server.
export async function keyStatus(scope) {
  const rows = await q('SELECT id, dni_key_hash IS NOT NULL AS has_key FROM crm_number_pools WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  return new Map(rows.map((r) => [Number(r.id), Number(r.has_key) === 1]));
}

export const KEY_LIMIT_PER_HOUR = 3000; // visits per known key per hour; past it the key answers as for no number (never a 429)
export const IP_LIMIT_PER_MINUTE = 60; // every visit from one address, known key or not
export const DEDUPE_MINUTES = 30; // the same visitor, number and page inside this window is written once
export const DAILY_ROW_CAP = 5000; // visit rows per pool per rolling day; past it the number is still answered and nothing is written
export const RETENTION_DAYS = 90;

// Per address, for every request (known or unknown key). False when refused.
export function allowAddress(ip) {
  return consumeRateLimit(`dni-visit-ip:${ip}`, { limit: IP_LIMIT_PER_MINUTE, seconds: 60 });
}

// The public call. The key is looked up first. Only a known key uses its per-key budget, and only a known key can write a row.
export async function visit(key, input) {
  if (!config.crm?.phoneDni || !KEY_RE.test(String(key || ''))) return { status: 200, body: NONE };
  const kh = hashKey(key);
  // The key is the credential: its unique hash names one pool, and the pool row carries its own workspace and project. The
  // workspace_id>0 term is the same token-lookup convention as the carrier webhooks (webhooks.js), not a filter on the tenant.
  const pool = await one('SELECT id, workspace_id, project_id, tracking_source FROM crm_number_pools WHERE dni_key_hash=? AND workspace_id>0', [kh]);
  if (!pool) return { status: 200, body: NONE };
  const visitor = String(input?.visitor ?? '');
  if (!VISITOR_RE.test(visitor)) return { status: 200, body: NONE };
  // Past the per-key budget the answer is the same as for no number, so the answers never show which keys are real.
  if (!await consumeRateLimit(`dni-visit-key:${kh}`, { limit: KEY_LIMIT_PER_HOUR, seconds: 3600 })) return { status: 200, body: NONE };
  const ws = pool.workspace_id;
  const pj = pool.project_id;
  const nums = await q("SELECT id, e164, status FROM crm_phone_numbers WHERE workspace_id=? AND project_id=? AND pool_id=? AND status='active' ORDER BY id", [ws, pj, pool.id]);
  const vh = visitorHash(ws, visitor);
  const pick = R.poolPick(nums, vh);
  if (!pick) return { status: 200, body: NONE };
  const keyword = cleanKeyword(input?.keyword);
  const source = cleanSource(input?.source) || String(pool.tracking_source || '').slice(0, 40);
  const page = cleanPage(input?.page);
  // Call tracking (CALL_TRACKING): the visit also keeps the full attribution the page carried (medium, campaign,
  // click id, referring host), cleaned by call-tracking.js. With the flag off the extra columns stay '' as before.
  const attr = config.crm?.callTracking ? (await import('./call-tracking.js')).resolveAttribution(input) : null;
  // The 30-minute dedupe is a plain read, first, so a repeat costs no lock. Only a new row takes the pool lock for the cap count and the insert.
  const dup = await one('SELECT id FROM crm_number_visits WHERE workspace_id=? AND project_id=? AND pool_id=? AND number_id=? AND visitor_hash=? AND page=? AND created_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? MINUTE) LIMIT 1', [ws, pj, pool.id, pick.id, vh, page, DEDUPE_MINUTES]);
  if (!dup) await tx(async (db) => {
    // Row lock on the pool: the daily count and the insert happen together, so concurrent visits cannot pass the cap at once.
    await db.get('SELECT id FROM crm_number_pools WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [pool.id, ws, pj]);
    const today = Number((await db.get('SELECT COUNT(*) AS n FROM crm_number_visits WHERE workspace_id=? AND project_id=? AND pool_id=? AND created_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 1 DAY)', [ws, pj, pool.id])).n);
    if (today >= DAILY_ROW_CAP) return;
    // The first dedupe read was unlocked, so two visits at the same moment could both pass it. Under the lock this one decides.
    const again = await db.get('SELECT id FROM crm_number_visits WHERE workspace_id=? AND project_id=? AND pool_id=? AND number_id=? AND visitor_hash=? AND page=? AND created_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? MINUTE) LIMIT 1', [ws, pj, pool.id, pick.id, vh, page, DEDUPE_MINUTES]);
    if (again) return;
    await db.run('INSERT INTO crm_number_visits (workspace_id, project_id, pool_id, number_id, visitor_hash, keyword, source, page, utm_medium, utm_campaign, gclid, referrer) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', [ws, pj, pool.id, pick.id, vh, keyword, source, page, attr?.utm_medium || '', attr?.utm_campaign || '', attr?.gclid || '', attr?.referrer || '']);
  });
  return { status: 200, body: { number: { e164: pick.e164, display: R.pretty(pick.e164) } } };
}

// Retention: rows older than RETENTION_DAYS are deleted pool by pool. The sweep finds the pools across workspaces (workspace_id>0 is
// the maintenance-sweep convention, as for the carrier webhooks); every delete names its workspace, project and pool.
// Called from the scheduler (src/worker.js), at most once an hour, and only while CRM_PHONE_DNI is on.
export async function purgeOldVisits({ batch = 1000 } = {}) {
  if (!config.crm?.phoneDni) return 0;
  if (!await consumeRateLimit('dni-visit-purge', { limit: 1, seconds: 3600 })) return 0;
  const pools = await q('SELECT DISTINCT workspace_id, project_id, pool_id FROM crm_number_visits WHERE workspace_id>0 AND created_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY) LIMIT 500', [RETENTION_DAYS]);
  let removed = 0;
  for (const p of pools) {
    const r = await q('DELETE FROM crm_number_visits WHERE workspace_id=? AND project_id=? AND pool_id=? AND created_at < DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY) LIMIT ?', [p.workspace_id, p.project_id, p.pool_id, RETENTION_DAYS, batch]);
    removed += Number(r.affectedRows || 0);
  }
  return removed;
}

// The same script for every key. It reads its key from its own address, so the script itself carries no data about any pool.
export const SNIPPET_JS = `(function () {
  var s = document.currentScript;
  var m = s && s.src && s.src.match(/^(https?:\\/\\/[^/]+)\\/dni\\/([a-f0-9]{32})\\.js/);
  if (!m) return;
  function rand() {
    var a = new Uint8Array(16); crypto.getRandomValues(a);
    return Array.prototype.map.call(a, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
  }
  var vid = '';
  try {
    vid = localStorage.getItem('rh_dni_visitor') || '';
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(vid)) { vid = rand(); localStorage.setItem('rh_dni_visitor', vid); }
  } catch (e) { vid = rand(); }
  var p = new URLSearchParams(location.search);
  var body = JSON.stringify({
    visitor: vid,
    keyword: p.get('utm_term') || p.get('kw') || '',
    source: p.get('utm_source') || '',
    utm_source: p.get('utm_source') || '',
    utm_medium: p.get('utm_medium') || '',
    utm_campaign: p.get('utm_campaign') || '',
    gclid: p.get('gclid') || '',
    referrer: document.referrer || '',
    page: location.pathname
  });
  fetch(m[1] + '/dni/' + m[2] + '/visit', { method: 'POST', body: body, mode: 'cors', credentials: 'omit', keepalive: true, headers: { 'content-type': 'text/plain;charset=UTF-8' } })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (!d || !d.number) return;
      var els = document.querySelectorAll('[data-rh-number]');
      Array.prototype.forEach.call(els, function (el) {
        el.textContent = d.number.display;
        if (el.tagName === 'A') el.setAttribute('href', 'tel:' + d.number.e164);
      });
    })
    .catch(function () {});
})();
`;
