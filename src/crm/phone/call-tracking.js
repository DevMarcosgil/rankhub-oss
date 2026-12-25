// Call tracking + lead-source attribution (flag CALL_TRACKING, config.crm.callTracking; migration 812). The phone system
// already owns numbers, pools, the DNI snippet and call sessions (lane 16 / W9.2 / W9.3); this module adds the layer that
// turns them into lead-source economics for one project:
//   a CHANNEL on each tracking number (gbp | website | lsa | google_ads | yard_sign | custom),
//   the full visit attribution (utm, gclid, referrer) carried from the DNI snippet onto the call it produced,
//   a person-made link from a call to a field job, the carrier price of a call when the carrier reports one,
//   and the lead-source report: calls -> contacts -> field jobs -> invoice value, per channel.
// Every write checks the flag first, so with CALL_TRACKING off nothing here runs and the phone system is exactly as on
// main. Nothing here sends a message or places a call. Money is integer cents; a cost per won job is only reported
// when at least one call in the channel carries a real carrier price.
import { config } from '../../config.js';
import { q, one } from '../../db.js';
import { fail, str, idOf, activity } from '../store.js';
import { providerFor } from './provider.js';
import { MATCH_MINUTES } from './visit-keyword.js';

export const on = () => config.crm?.callTracking === true;
const requireOn = () => { if (!on()) fail(409, 'Call tracking is off on this server (CALL_TRACKING is not set).'); };

// ---------- the channel taxonomy ----------
export const CHANNELS = [
  { id: 'gbp', label: 'Google Business Profile' },
  { id: 'website', label: 'Website' },
  { id: 'lsa', label: 'Google Local Services' },
  { id: 'google_ads', label: 'Google Ads' },
  { id: 'yard_sign', label: 'Yard sign' },
  { id: 'custom', label: 'Custom' },
];
export const CHANNEL_IDS = CHANNELS.map((c) => c.id);
const LABELS = new Map(CHANNELS.map((c) => [c.id, c.label]));
export const channelLabel = (id) => LABELS.get(String(id || '')) || '';

// Which channel a call belongs to. An explicit channel on the number wins; then a click id or a paid-search medium
// means Google Ads; then the number's own source (the W9.2 GBP preset stores 'gbp'); a pool number is the website.
// Anything else named is 'custom'; nothing named is '' (unattributed).
export function resolveChannel({ channel = '', trackingSource = '', inPool = false, utmSource = '', utmMedium = '', gclid = '' } = {}) {
  const explicit = String(channel || '').toLowerCase();
  if (CHANNEL_IDS.includes(explicit)) return explicit;
  if (String(gclid || '').trim()) return 'google_ads';
  const medium = String(utmMedium || '').trim().toLowerCase();
  if (['cpc', 'ppc', 'paidsearch', 'paid_search', 'paid-search'].includes(medium)) return 'google_ads';
  const src = String(trackingSource || '').trim().toLowerCase();
  const utm = String(utmSource || '').trim().toLowerCase();
  if (src === 'lsa' || utm === 'lsa') return 'lsa';
  if (src === 'gbp') return 'gbp';
  if (inPool) return 'website';
  if (src === 'website' || utm === 'website') return 'website';
  if (['yard_sign', 'yard-sign', 'yardsign', 'yard sign'].includes(src)) return 'yard_sign';
  if (src || utm) return 'custom';
  return '';
}

// ---------- attribution cleaning ----------
// What a page may pass in with a DNI visit. Anything that does not fit is dropped, never stored: utm values are short
// lowercase tokens, a click id is one URL-safe token, and the referrer is kept as a host only (never a query string,
// which is where a visitor's own search terms would leak into our records).
const utmClean = (v, max) => { const s = String(v ?? '').trim().toLowerCase(); return /^[a-z0-9][a-z0-9 _+./-]*$/.test(s) ? s.slice(0, max) : ''; };
export function cleanGclid(v) { const s = String(v ?? '').trim(); return /^[A-Za-z0-9_-]{1,160}$/.test(s) ? s : ''; }
export function cleanReferrer(v) {
  const s = String(v ?? '').trim();
  if (!s) return '';
  try { const host = new URL(s.includes('://') ? s : `https://${s}`).hostname.toLowerCase(); return /^[a-z0-9.-]{1,200}$/.test(host) ? host.slice(0, 200) : ''; } catch { return ''; }
}
// The keyword keeps letters, numbers, spaces and the punctuation a search phrase carries (as dni.js cleanKeyword).
const keywordClean = (v) => String(v ?? '').replace(/[^\p{L}\p{N} '-]/gu, '').trim().slice(0, 80);

export function resolveAttribution(input) {
  const i = input && typeof input === 'object' ? input : {};
  const utm_source = utmClean(i.utm_source ?? i.utmSource, 80);
  return {
    keyword: keywordClean(i.utm_term ?? i.utmTerm ?? i.keyword),
    source: utmClean(i.source, 40) || utm_source,
    utm_source,
    utm_medium: utmClean(i.utm_medium ?? i.utmMedium, 80),
    utm_campaign: utmClean(i.utm_campaign ?? i.utmCampaign, 120),
    gclid: cleanGclid(i.gclid),
    referrer: cleanReferrer(i.referrer ?? i.referer),
  };
}

// ---------- carrier price ----------
// Twilio reports a call's price as a negative decimal string in its own currency. Only a USD figure becomes cents;
// anything else stays unknown (NULL in the row), never converted on a guess.
export function priceToCents(price, unit) {
  if (unit !== undefined && unit !== null && String(unit).toUpperCase() !== 'USD') return null;
  if (price === null || price === undefined || price === '') return null;
  const n = Number(price);
  if (!Number.isFinite(n)) return null;
  return Math.round(Math.abs(n) * 100);
}
// Best effort, called from the call-status webhook: asks the carrier for the finished call and returns its price in
// cents, or null when the carrier has none (yet) or cannot be asked. Never throws to the caller.
export async function fetchCallPriceCents(scope, callSid) {
  const provider = await providerFor(scope.workspaceId, scope.projectId);
  if (!provider || typeof provider.getCall !== 'function') return null;
  const c = await provider.getCall(callSid);
  return priceToCents(c?.price, c?.price_unit);
}

// ---------- the channel on a number ----------
// Owner or admin (the route checks the role). '' clears the channel.
export async function setNumberChannel(scope, input) {
  requireOn();
  const raw = String(input.channel ?? '').trim().toLowerCase();
  if (raw !== '' && !CHANNEL_IDS.includes(raw)) fail(400, `Channel is one of ${CHANNEL_IDS.join(', ')} (or blank to clear it)`);
  const n = await one('SELECT id, e164 FROM crm_phone_numbers WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.number_id, 'Number'), scope.workspaceId, scope.projectId]);
  if (!n) fail(404, 'Number not found');
  await q('UPDATE crm_phone_numbers SET channel=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [raw, n.id, scope.workspaceId, scope.projectId]);
  await activity({ run: q }, scope, 'calltracking.number.channel', n.id, `${n.e164} channel ${raw || '(cleared)'}`);
  return { id: Number(n.id), channel: raw };
}

// ---------- attribution onto a call ----------
// Called from the inbound voice webhook after the session exists (fails open there, like the other lane hooks): the
// latest DNI visit shown this number inside the visit-keyword window lends the call its utm / click id / referrer, and
// the resolved channel is snapshotted onto the session so re-labelling the number later does not rewrite history.
export async function attributeCall(scope, sessionId, number) {
  if (!on()) return null;
  const s = await one('SELECT id, number_id, started_at, channel FROM crm_call_sessions WHERE id=? AND workspace_id=? AND project_id=?', [Number(sessionId) || 0, scope.workspaceId, scope.projectId]);
  if (!s || !number) return null;
  let visit = null;
  if (number.pool_id) {
    visit = await one(`SELECT id, utm_medium, utm_campaign, gclid, referrer, source FROM crm_number_visits
      WHERE workspace_id=? AND project_id=? AND number_id=? AND created_at <= ? AND created_at >= DATE_SUB(?, INTERVAL ${MATCH_MINUTES} MINUTE)
      ORDER BY created_at DESC, id DESC LIMIT 1`, [scope.workspaceId, scope.projectId, number.id, s.started_at, s.started_at]);
  }
  const vUtmSource = visit?.utm_source || visit?.source || ''; // a visit row keeps the utm source in its source column
  const channel = resolveChannel({
    channel: number.channel, trackingSource: number.tracking_source, inPool: !!number.pool_id,
    utmSource: vUtmSource, utmMedium: visit?.utm_medium, gclid: visit?.gclid,
  });
  if (!channel && !visit) return null;
  await q('UPDATE crm_call_sessions SET channel=?, visit_id=?, utm_source=?, utm_medium=?, utm_campaign=?, gclid=?, referrer=? WHERE id=? AND workspace_id=? AND project_id=?',
    [channel, visit ? Number(visit.id) : null, vUtmSource, visit?.utm_medium || '', visit?.utm_campaign || '', visit?.gclid || '', visit?.referrer || '', s.id, scope.workspaceId, scope.projectId]);
  return { session_id: Number(s.id), channel, visit_id: visit ? Number(visit.id) : null };
}

// ---------- call <-> job link ----------
// A person ties a call to the field job it produced (or clears the tie). A job on the same contact also fills an
// empty contact link; a job of another project, or a call of another project, is a 404, never a cross-tenant write.
export async function linkCallToJob(scope, input) {
  requireOn();
  const s = await one('SELECT id, contact_id FROM crm_call_sessions WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.session_id, 'Call'), scope.workspaceId, scope.projectId]);
  if (!s) fail(404, 'Call not found');
  const raw = input.job_id;
  if (raw === null || raw === undefined || raw === '' || raw === 0) {
    await q('UPDATE crm_call_sessions SET job_id=NULL WHERE id=? AND workspace_id=? AND project_id=?', [s.id, scope.workspaceId, scope.projectId]);
    await activity({ run: q }, scope, 'calltracking.job.unlinked', s.id, 'job link cleared');
    return { session_id: Number(s.id), job_id: null };
  }
  const job = await one('SELECT id, contact_id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(raw, 'Job'), scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await q('UPDATE crm_call_sessions SET job_id=?, contact_id=COALESCE(contact_id, ?) WHERE id=? AND workspace_id=? AND project_id=?', [job.id, job.contact_id ?? null, s.id, scope.workspaceId, scope.projectId]);
  await activity({ run: q }, scope, 'calltracking.job.linked', s.id, `job ${job.id}`);
  return { session_id: Number(s.id), job_id: Number(job.id) };
}

// ---------- the lead-source report ----------
// Pure rollup. sessions: inbound call rows with a resolved channel. jobsByContact / docsByContact: per-contact field
// jobs and invoice sums (issued or later; drafts and voids never count as invoiced). A contact who called on two
// channels counts in both, as in the W9.2 report ("deals on these callers", not proof the call caused the job).
export function aggregateLeadSources({ sessions = [], jobsByContact = new Map(), docsByContact = new Map() } = {}) {
  const by = new Map();
  const blank = (channel) => ({ channel, label: channelLabel(channel), calls: 0, answered: 0, missed: 0, unique_callers: 0, contacts: 0, unlinked: 0, jobs: 0, invoiced_cents: 0, paid_cents: 0, cost_cents: 0, cost_calls: 0, cost_per_won_job_cents: null, _peers: new Set(), _contacts: new Set() });
  let unlinkedCalls = 0;
  for (const s of sessions) {
    const key = String(s.channel || '');
    const g = by.get(key) || blank(key);
    g.calls += 1;
    if (s.status === 'missed') g.missed += 1; else if (s.status !== 'ringing') g.answered += 1;
    if (s.peer) g._peers.add(String(s.peer));
    if (s.contact_id) g._contacts.add(Number(s.contact_id)); else { g.unlinked += 1; unlinkedCalls += 1; }
    if (s.price_cents !== null && s.price_cents !== undefined) { g.cost_cents += Number(s.price_cents) || 0; g.cost_calls += 1; }
    by.set(key, g);
  }
  const totals = blank('');
  for (const g of by.values()) {
    const jobIds = new Set();
    for (const c of g._contacts) {
      for (const j of jobsByContact.get(c) || []) jobIds.add(Number(j));
      const d = docsByContact.get(c);
      if (d) { g.invoiced_cents += Number(d.invoiced_cents) || 0; g.paid_cents += Number(d.paid_cents) || 0; }
    }
    g.jobs = jobIds.size;
    g.unique_callers = g._peers.size;
    g.contacts = g._contacts.size;
    g.cost_per_won_job_cents = g.cost_calls > 0 && g.jobs > 0 ? Math.round(g.cost_cents / g.jobs) : null;
    delete g._peers; delete g._contacts;
    for (const k of ['calls', 'answered', 'missed', 'unique_callers', 'contacts', 'unlinked', 'jobs', 'invoiced_cents', 'paid_cents', 'cost_cents', 'cost_calls']) totals[k] += g[k];
  }
  totals.cost_per_won_job_cents = totals.cost_calls > 0 && totals.jobs > 0 ? Math.round(totals.cost_cents / totals.jobs) : null;
  delete totals._peers; delete totals._contacts; delete totals.channel; delete totals.label;
  return { channels: Object.fromEntries(by), totals, unlinked_calls: unlinkedCalls };
}

const RANGES = { '7d': 7, '30d': 30, '90d': 90, '1y': 365 };
// Per channel: calls, unique callers, contacts, jobs, invoiced and paid value, and the cost per won job when carrier
// prices exist. Sessions whose number was re-labelled keep the channel snapshotted at call time; a session with no
// snapshot resolves from its number (and its stored utm) at read time. Unknown callers (no contact) are listed as
// unlinked leads: data only, nothing is sent to them from here.
export async function leadSourceReport(scope, { range = '30d' } = {}) {
  requireOn();
  const days = RANGES[range] || 30;
  const rows = await q(`SELECT s.id, s.contact_id, s.status, s.peer, s.started_at, s.price_cents,
      s.channel AS session_channel, s.utm_source, s.utm_medium, s.gclid,
      n.channel AS number_channel, n.tracking_source, n.pool_id, n.label, n.e164
    FROM crm_call_sessions s LEFT JOIN crm_phone_numbers n ON n.id=s.number_id AND n.workspace_id=s.workspace_id AND n.project_id=s.project_id
    WHERE s.workspace_id=? AND s.project_id=? AND s.direction='inbound' AND s.status<>'rejected_spam'
      AND s.started_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY) ORDER BY s.started_at DESC, s.id DESC`, [scope.workspaceId, scope.projectId, days]);
  const sessions = rows.map((r) => ({
    id: Number(r.id), contact_id: r.contact_id ? Number(r.contact_id) : null, status: r.status, peer: r.peer, price_cents: r.price_cents,
    channel: r.session_channel || resolveChannel({ channel: r.number_channel, trackingSource: r.tracking_source, inPool: !!r.pool_id, utmSource: r.utm_source, utmMedium: r.utm_medium, gclid: r.gclid }),
  }));
  const contactIds = [...new Set(sessions.map((s) => s.contact_id).filter(Boolean))];
  const jobsByContact = new Map(); const docsByContact = new Map();
  for (let i = 0; i < contactIds.length; i += 500) {
    const chunk = contactIds.slice(i, i + 500);
    const ph = chunk.map(() => '?').join(',');
    for (const j of await q(`SELECT id, contact_id FROM field_jobs WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND contact_id IN (${ph})`, [scope.workspaceId, scope.projectId, ...chunk])) {
      const arr = jobsByContact.get(Number(j.contact_id)) || []; arr.push(Number(j.id)); jobsByContact.set(Number(j.contact_id), arr);
    }
    for (const d of await q(`SELECT contact_id, SUM(total_cents) AS invoiced_cents, SUM(paid_cents) AS paid_cents FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice' AND status NOT IN ('draft','void') AND contact_id IN (${ph}) GROUP BY contact_id`, [scope.workspaceId, scope.projectId, ...chunk])) {
      docsByContact.set(Number(d.contact_id), { invoiced_cents: Number(d.invoiced_cents) || 0, paid_cents: Number(d.paid_cents) || 0 });
    }
  }
  const agg = aggregateLeadSources({ sessions, jobsByContact, docsByContact });
  const channels = Object.values(agg.channels).sort((a, b) => b.calls - a.calls || a.channel.localeCompare(b.channel));
  const unlinked = sessions.filter((s) => !s.contact_id).slice(0, 25).map((s) => ({ session_id: s.id, peer: s.peer, channel: s.channel, status: s.status }));
  return { range: RANGES[range] ? range : '30d', channels, totals: agg.totals, unlinked_calls: agg.unlinked_calls, unlinked };
}

// For the number form: the label a channel value should show, validated the same way as a save.
export function cleanChannel(v) {
  const s = str(v, { max: 24, label: 'Channel' }).toLowerCase();
  if (s !== '' && !CHANNEL_IDS.includes(s)) fail(400, `Channel is one of ${CHANNEL_IDS.join(', ')}`);
  return s;
}
