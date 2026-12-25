// GoHighLevel parity W9.3 (GHL-748 phone pricing and billing; D-A2-074 communication spend). A usage and cost view built from the
// text and call rows already in the database: SMS segments (crm_messages.segments) and billable call minutes (crm_call_sessions).
// Nothing is sent, bought or charged. The owner types the two rates; they start empty and RankHub never invents one, so while a
// rate is empty the view shows the units and no cost. Money is for the owner and admins only (the caller checks the role).
// Flag: CRM_PHONE_BILLING=1 (config.crm.phoneBilling), default off. WhatsApp is not metered here (its price differs by message type).
import { config } from '../../config.js';
import { q } from '../../db.js';
import { fail, activity } from '../store.js';

export const RANGES = { '7d': 7, '30d': 30, '90d': 90, '1y': 365 };
export const MAX_ROWS = 20000; // the view and the CSV read at most this many texts and this many calls per range
export const LIST_ROWS = 200; // the page lists this many transactions; the CSV has them all (up to MAX_ROWS of each kind)
const RATE_RE = /^\d{1,3}(\.\d{1,4})?$/;

export const rangeDays = (range) => RANGES[range] || 30;
export const rangeName = (range) => (RANGES[range] ? range : '30d');

// A rate input: blank or null means "not set". Otherwise a plain decimal, 0 to 999.9999, with at most four decimals.
export function parseRate(v, label) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const s = String(v).trim();
  if (!RATE_RE.test(s)) fail(400, `${label} must be a plain number such as 0.0079 (up to four decimals), or left blank`);
  return Number(s);
}

// A cost for some units at a rate: 0 when there are no units, null (not known) when there are units but no rate yet.
const part = (units, rate) => (!units ? 0 : rate === null || rate === undefined ? null : money(units * rate));
const sum = (a, b) => (a === null || b === null ? null : money(a + b));
const num = (v) => (v === null || v === undefined ? null : Number(v));
const money = (n) => (n === null || n === undefined || !Number.isFinite(n) ? null : Math.round(n * 10000) / 10000);

export async function getRates(scope) {
  const r = await q('SELECT sms_segment_rate, voice_minute_rate, currency, updated_at FROM crm_phone_rates WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  const row = r[0] || {};
  return { sms_segment_rate: num(row.sms_segment_rate), voice_minute_rate: num(row.voice_minute_rate), currency: row.currency || 'USD', updated_at: row.updated_at || null };
}

// Owner or admin only (the tool checks the role). Blank clears a rate back to "not set".
export async function saveRates(scope, input) {
  if (!config.crm?.phoneBilling) fail(409, 'Phone usage and cost is off on this server (CRM_PHONE_BILLING is not set).');
  const sms = parseRate(input.sms_segment_rate, 'Text rate (per segment)');
  const voice = parseRate(input.voice_minute_rate, 'Call rate (per minute)');
  const cur = String(input.currency || 'USD').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(cur)) fail(400, 'Currency must be a three-letter code such as USD');
  await q(`INSERT INTO crm_phone_rates (workspace_id, project_id, sms_segment_rate, voice_minute_rate, currency, updated_by) VALUES (?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE sms_segment_rate=VALUES(sms_segment_rate), voice_minute_rate=VALUES(voice_minute_rate), currency=VALUES(currency), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, scope.projectId, sms, voice, cur, scope.userId ?? null]);
  await activity({ run: q }, scope, 'phone.rates', null, `text ${sms ?? 'not set'}, call minute ${voice ?? 'not set'} ${cur}`);
  return { saved: true, sms_segment_rate: sms, voice_minute_rate: voice, currency: cur };
}

// Billable minutes for one call: rounded up to the next whole minute, as carriers bill. A call with no answered time costs nothing.
export const billableMinutes = (seconds) => (Number(seconds) > 0 ? Math.ceil(Number(seconds) / 60) : 0);
const dayOf = (d) => (d instanceof Date ? d.toISOString() : String(d || '')).slice(0, 10);

// The usage view for one range. Returns totals, a row per day and the transactions (each text and call).
export async function usage(scope, range = '30d') {
  const days = rangeDays(range);
  const texts = await q(`SELECT id, direction, destination, status, segments, created_at FROM crm_messages
    WHERE workspace_id=? AND project_id=? AND channel='sms' AND created_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)
      AND ((direction='outbound' AND status IN ('sending','sent','delivered')) OR (direction='inbound' AND status='received'))
    ORDER BY id DESC LIMIT ?`, [scope.workspaceId, scope.projectId, days, MAX_ROWS + 1]);
  const calls = await q(`SELECT id, direction, peer, status, duration_sec, started_at FROM crm_call_sessions
    WHERE workspace_id=? AND project_id=? AND started_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)
    ORDER BY id DESC LIMIT ?`, [scope.workspaceId, scope.projectId, days, MAX_ROWS + 1]);
  const truncated = texts.length > MAX_ROWS || calls.length > MAX_ROWS;
  const rates = await getRates(scope);
  const rowsAll = []; const byDay = new Map();
  const day = (d) => { const k = dayOf(d); if (!byDay.has(k)) byDay.set(k, { day: k, texts_out: 0, segments_out: 0, texts_in: 0, segments_in: 0, calls: 0, minutes: 0 }); return byDay.get(k); };
  const t = { texts_out: 0, segments_out: 0, unmetered_out: 0, texts_in: 0, segments_in: 0, unmetered_in: 0, calls: 0, calls_billable: 0, minutes: 0 };
  for (const m of texts.slice(0, MAX_ROWS)) {
    const seg = Number(m.segments) || 0;
    const out = m.direction === 'outbound';
    const d = day(m.created_at);
    if (out) { t.texts_out++; d.texts_out++; } else { t.texts_in++; d.texts_in++; }
    if (seg > 0) { if (out) { t.segments_out += seg; d.segments_out += seg; } else { t.segments_in += seg; d.segments_in += seg; } } else if (out) t.unmetered_out++; else t.unmetered_in++;
    rowsAll.push({ when: m.created_at, type: 'Text', direction: out ? 'Out' : 'In', party: m.destination, status: m.status, units: seg, unit_label: 'segments', rate: rates.sms_segment_rate, cost: part(seg, rates.sms_segment_rate) });
  }
  for (const c of calls.slice(0, MAX_ROWS)) {
    const mins = billableMinutes(c.duration_sec);
    const d = day(c.started_at);
    t.calls++; d.calls++;
    if (mins > 0) { t.calls_billable++; t.minutes += mins; d.minutes += mins; }
    rowsAll.push({ when: c.started_at, type: 'Call', direction: c.direction === 'inbound' ? 'In' : 'Out', party: c.peer, status: c.status, units: mins, unit_label: 'minutes', rate: rates.voice_minute_rate, cost: part(mins, rates.voice_minute_rate) });
  }
  rowsAll.sort((a, b) => new Date(b.when) - new Date(a.when));
  const segments = t.segments_out + t.segments_in;
  const totals = { ...t, segments, sms_cost: part(segments, rates.sms_segment_rate), voice_cost: part(t.minutes, rates.voice_minute_rate) };
  totals.total_cost = sum(totals.sms_cost, totals.voice_cost);
  return {
    range: rangeName(range), days, rates, totals, truncated, max_rows: MAX_ROWS,
    byDay: [...byDay.values()].sort((a, b) => b.day.localeCompare(a.day)).map((d) => ({ ...d, cost: sum(part(d.segments_out + d.segments_in, rates.sms_segment_rate), part(d.minutes, rates.voice_minute_rate)) })),
    rows: rowsAll,
  };
}

// The two tables of the usage page: transactions for the CSV (every row read) and the per-day summary.
export function tables(u) {
  const cur = u.rates.currency;
  const txn = {
    label: 'Transactions',
    columns: [{ key: 'when', label: 'When' }, { key: 'type', label: 'Type' }, { key: 'direction', label: 'Direction' }, { key: 'party', label: 'Number' }, { key: 'status', label: 'Status' }, { key: 'units', label: 'Units' }, { key: 'unit_label', label: 'Unit' }, { key: 'rate', label: `Rate (${cur})` }, { key: 'cost', label: `Cost (${cur})` }],
    rows: u.rows.map((r) => ({ ...r, when: r.when instanceof Date ? r.when.toISOString() : String(r.when), rate: r.rate ?? '', cost: r.cost ?? '' })),
  };
  const daily = {
    label: 'By day',
    columns: [{ key: 'day', label: 'Day' }, { key: 'texts_out', label: 'Texts out' }, { key: 'segments_out', label: 'Segments out' }, { key: 'texts_in', label: 'Texts in' }, { key: 'segments_in', label: 'Segments in' }, { key: 'calls', label: 'Calls' }, { key: 'minutes', label: 'Billable minutes' }, { key: 'cost', label: `Cost (${cur})` }],
    rows: u.byDay.map((d) => ({ ...d, cost: d.cost ?? '' })),
  };
  return [daily, txn];
}
