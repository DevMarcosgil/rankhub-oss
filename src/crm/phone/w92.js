// GoHighLevel parity W9.2 (phone): allowed calling countries (D-A2-068), a second factor before a route or forward-number change
// (D-A2-019), the pool change log (D-A2-066), a keyword per tracking number and deals per call source (GHL-751), and a Google Business
// Profile tracking number (GHL-752). Every function takes the session scope { workspaceId, projectId, userId }. Each feature has its own
// flag in config.crm, all default off. Nothing here calls the carrier or sends anything.
import { config } from '../../config.js';
import { q, one } from '../../db.js';
import { tx, fail, activity } from '../store.js';
import { twoFactorStatus, checkSecondFactor } from '../../accounts.js';
import { consumeRateLimit } from '../../security.js';
import * as R from './rules.js';
import * as N from './nanp.js'; // lane C D-A2-068: Caribbean and Atlantic +1 area codes (CRM_PHONE_NANP_SPLIT)

// Calling codes for the countries a project can allow. Calling codes are public facts, not RankHub data. +1 is the North American
// Numbering Plan: US and Canada share it, and the Caribbean +1 countries do too. An allowed-list entry for US or CA lets every +1
// number through, so this check cannot yet separate Caribbean area codes (see the W9.2 row in MASTER-LIST.tsv).
export const CALLING_CODES = { US: '1', CA: '1', MX: '52', GB: '44', IE: '353', AU: '61', NZ: '64', DE: '49', FR: '33', ES: '34', IT: '39', IN: '91', PH: '63', BR: '55' };
export const COUNTRY_NAMES = { US: 'United States', CA: 'Canada', MX: 'Mexico', GB: 'United Kingdom', IE: 'Ireland', AU: 'Australia', NZ: 'New Zealand', DE: 'Germany', FR: 'France', ES: 'Spain', IT: 'Italy', IN: 'India', PH: 'Philippines', BR: 'Brazil' };
const CODES = [...new Set(Object.values(CALLING_CODES))].sort((a, b) => b.length - a.length);
export const SECURITY_PAGE = '/account/two-factor';
const SETUP = `Turn on two-factor sign-in first: open ${SECURITY_PAGE} (Account > Two-factor sign-in), scan the code with an authenticator app, then try again.`;

// The ISO codes a number could belong to (US and CA share +1), or [] when the calling code is not one we know.
export function countriesOf(e164) {
  const digits = String(e164 || '').replace(/^\+/, '');
  const code = CODES.find((c) => digits.startsWith(c));
  if (code === '1' && N.nanpSplitOn()) { const iso = N.nanpCountry(e164); if (iso) return [iso]; } // lane C D-A2-068
  return code ? Object.keys(CALLING_CODES).filter((k) => CALLING_CODES[k] === code) : [];
}
// The name of a country code the allowed list can hold (lane C adds the Caribbean +1 countries while CRM_PHONE_NANP_SPLIT is on).
export const countryName = (iso) => COUNTRY_NAMES[iso] || (N.nanpSplitOn() ? N.NANP_NAMES[iso] : '') || iso;
const knownCountry = (iso) => !!CALLING_CODES[iso] || (N.nanpSplitOn() && !!N.NANP_NAMES[iso]);
// The countries the Phone page and the API offer. With CRM_PHONE_NANP_SPLIT off this is exactly the W9.2 list.
export function countryOptions() {
  const base = Object.keys(CALLING_CODES).map((iso2) => ({ iso2, name: COUNTRY_NAMES[iso2] }));
  return N.nanpSplitOn() ? [...base, ...Object.keys(N.NANP_NAMES).map((iso2) => ({ iso2, name: `${N.NANP_NAMES[iso2]} (+1)` }))] : base;
}

// ---------- allowed calling countries (D-A2-068) ----------
export async function listCallCountries(scope) {
  return (await q('SELECT iso2 FROM crm_call_countries WHERE workspace_id=? AND project_id=? ORDER BY iso2', [scope.workspaceId, scope.projectId])).map((r) => r.iso2);
}
// Owner or admin (the page checks the role). An empty list clears the restriction, so it needs a second press: the first press
// (no confirm) deletes nothing and says what the second press does.
export async function saveCallCountries(scope, input) {
  if (!config.crm?.phoneCountryGuard) fail(409, 'Allowed calling countries are off on this server (CRM_PHONE_COUNTRY_GUARD is not set).');
  const raw = Array.isArray(input.countries) ? input.countries : String(input.countries ?? '').split(/[,\s]+/);
  const list = [...new Set(raw.map((c) => String(c).trim().toUpperCase()).filter(Boolean))];
  const unknown = list.filter((c) => !knownCountry(c));
  if (unknown.length) fail(400, `Unknown country code: ${unknown.join(', ')}. Use: ${countryOptions().map((o) => o.iso2).join(', ')}`);
  if (!list.length && !(input.confirm === 1 || input.confirm === '1' || input.confirm === true || input.confirm === 'true')) {
    fail(400, 'Clearing the list lets calls go to every country. Tick "Yes, clear the list" and press Save again to confirm. Nothing was changed.');
  }
  return tx(async (db) => {
    await db.run('DELETE FROM crm_call_countries WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
    for (const c of list) await db.run('INSERT INTO crm_call_countries (workspace_id, project_id, iso2) VALUES (?,?,?)', [scope.workspaceId, scope.projectId, c]);
    await activity(db, scope, 'phone.countries.saved', null, list.join(',') || 'no restriction');
    return { saved: true, countries: list };
  });
}
// Called before a call leaves for a number (placeCall, clientVoice, transferCall). A number outside a non-empty list, or with a calling
// code RankHub does not know, is held. FAILS OPEN: any error in this check lets the call proceed as it did before this feature.
export async function callCountryCheck(scope, e164) {
  if (!config.crm?.phoneCountryGuard) return { ok: true };
  try {
    const allowed = await listCallCountries(scope);
    if (!allowed.length) return { ok: true };
    const iso = countriesOf(e164);
    if (iso.some((c) => allowed.includes(c))) return { ok: true };
    return { ok: false, reason: iso.length ? `Calls to ${countryName(iso[0])} are not on this project's allowed countries` : "This number's calling code is not on the allowed list, so the call is held" };
  } catch (e) {
    console.error('[phone] country check failed open:', e.message); // the call proceeds; the error is in the log
    return { ok: true, failedOpen: true };
  }
}

// ---------- second factor for a route change (D-A2-019) ----------
// Only when the route, the forward-to number or a saved default push changes a route. The user needs two-factor sign-in on, and every
// code try counts against the same 10-per-15-minutes limit as sign-in (src/app.js), correct or not. An unused code passes once.
export async function requireSecondFactor(scope, code) {
  if (!scope.userId) fail(403, 'Sign in with your account to change where a number routes.');
  if (!(await twoFactorStatus(scope.userId)).enabled) fail(409, SETUP);
  if (!String(code ?? '').trim()) fail(403, 'Enter the 6-digit code from your authenticator app (or an unused recovery code) to change where this number routes.');
  if (!(await consumeRateLimit(`2fa:${scope.userId}`, { limit: 10, seconds: 900 }))) fail(429, 'Too many codes. Wait 15 minutes.');
  const r = await checkSecondFactor(scope.userId, code);
  if (!r.ok) fail(403, 'That code did not match. Enter the current code from your authenticator app, or an unused recovery code.');
}

// ---------- pool change log (D-A2-066) ----------
// Flag CRM_PHONE_POOL_LOG. Writes inside the caller's transaction when given one (db.get and db.run), so a change and its log line go
// together. With the flag off this does nothing at all.
export async function logPoolChange(db, scope, number, fromPoolId, toPoolId) {
  if (!config.crm?.phonePoolLog) return;
  const name = async (id) => (id ? (await db.get('SELECT name FROM crm_number_pools WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]))?.name || 'a removed pool' : '');
  const from = (await name(fromPoolId)) || 'no pool';
  const to = (await name(toPoolId)) || 'no pool';
  await activity(db, scope, 'phone.pool.changed', number.id, `${number.e164}: ${from} -> ${to}`);
}
export async function listPoolChanges(scope, limit = 25) {
  if (!config.crm?.phonePoolLog) return [];
  return q("SELECT id, actor_id, entity_id, detail, created_at FROM crm_activity WHERE workspace_id=? AND project_id=? AND action='phone.pool.changed' ORDER BY id DESC LIMIT ?", [scope.workspaceId, scope.projectId, Number(limit)]);
}

// ---------- call report: keyword and deals per source (GHL-751) and the GBP source (GHL-752) ----------
// Counted over the WHOLE range in SQL-fed rows (no row cap), not over the 500 calls the list shows. Deals are the project's opportunities
// on the callers of that source: "deals on these callers", not proof the call caused the deal.
export async function reportV2(scope, days) {
  const rows = await q(`SELECT s.contact_id, s.status, s.duration_sec, n.keyword, n.tracking_source, n.label, n.e164
    FROM crm_call_sessions s LEFT JOIN crm_phone_numbers n ON n.id=s.number_id AND n.workspace_id=s.workspace_id
    WHERE s.workspace_id=? AND s.project_id=? AND s.started_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)`, [scope.workspaceId, scope.projectId, days]);
  const contactIds = [...new Set(rows.map((r) => Number(r.contact_id)).filter(Boolean))];
  const dealsByContact = new Map();
  for (let i = 0; i < contactIds.length; i += 500) {
    const chunk = contactIds.slice(i, i + 500);
    const found = await q(`SELECT contact_id, COUNT(*) AS n FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND contact_id IN (${chunk.map(() => '?').join(',')}) GROUP BY contact_id`,
      [scope.workspaceId, scope.projectId, ...chunk]);
    for (const d of found) dealsByContact.set(Number(d.contact_id), Number(d.n));
  }
  const bySource = new Map();
  for (const r of rows) {
    const key = R.sourceKey(r);
    const g = bySource.get(key) || { keywords: new Map(), contacts: new Set() };
    const kw = r.keyword || '(no keyword)';
    g.keywords.set(kw, (g.keywords.get(kw) || 0) + 1);
    if (r.contact_id) g.contacts.add(Number(r.contact_id));
    bySource.set(key, g);
  }
  const sources = {};
  for (const [key, g] of bySource) {
    let deals = 0; for (const c of g.contacts) deals += dealsByContact.get(c) || 0;
    sources[key] = { keywords: [...g.keywords].map(([keyword, calls]) => ({ keyword, calls })).sort((a, b) => b.calls - a.calls), deals, callers: g.contacts.size };
  }
  const gbpRows = rows.filter((r) => r.tracking_source === 'gbp');
  const gbp = { calls: gbpRows.length, answered: gbpRows.filter((r) => r.status !== 'missed' && Number(r.duration_sec) > 0).length, missed: gbpRows.filter((r) => r.status === 'missed').length };
  return { sources, gbp, rows: rows.length };
}

// Keyword on a tracking number (the search keyword this number is for). Set on the Numbers tab; needs CRM_CALL_REPORT_V2=1.
export function keywordFor(input, current) {
  const k = str(input.keyword);
  if (k !== current && !config.crm?.callReportV2) fail(409, 'Keywords on tracking numbers are off on this server (CRM_CALL_REPORT_V2 is not set).');
  return k;
}
const str = (v) => String(v ?? '').trim().slice(0, 80);

// Google Business Profile preset for a new tracking number (GHL-752). Needs CRM_GBP_CALL_TRACKING=1.
export function gbpPreset(input) {
  if (!input.gbp || input.gbp === '0') return null;
  if (!config.crm?.gbpCallTracking) fail(409, 'Google Business Profile call tracking is off on this server (CRM_GBP_CALL_TRACKING is not set).');
  return { tracking_source: 'gbp', label: String(input.label || '').trim() || 'Google Business Profile' };
}
