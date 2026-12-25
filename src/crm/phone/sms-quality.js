// GoHighLevel parity lane C (2026-11-13), texting quality and the daily limit, per project.
//   D-A2-011  SMS quality monitoring (CRM_SMS_QUALITY): the failed-text rate and the STOP rate over the owner's window, checked against
//             the owner's own warn and pause levels. A blank level is off; RankHub has no built-in level (none is published that we
//             could cite). At a pause level, new texts of the project are held as drafts with the reason until the rate falls or the
//             owner changes the level. A warning or pause is written to CRM activity once a day per level ('sms.quality.warning'),
//             and the Messaging tab's restriction history lists them (D-A2-054).
//   D-A2-053  Daily limit progress and ramp (CRM_SMS_RAMP): texts sent today against the workspace's daily limit, an owner-typed ramp
//             for a new sender (one daily limit per day from a start date, then no ramp limit), and ask-to-raise requests a member
//             sends and the owner approves (which sets the workspace's daily limit to the asked number) or declines.
// Both checks run inside the send gate (messages.js deliverText) and FAIL OPEN: any error (a missing table, a database hiccup) lets the
// text continue through the other checks as before. Nothing here sends, calls a carrier or uses AI. Every query names workspace and
// project, except the workspace's own daily limit and its today count, which are workspace-wide by design (crm_phone_switches).
import { config } from '../../config.js';
import { q, one } from '../../db.js';
import { tx, fail, str, idOf, activity } from '../store.js';
import { localParts, localDayStart, validZone, DEFAULTS } from '../comm-rules.js';
import { switches, saveSwitches } from './store.js';

export const qualityOn = () => config.crm?.smsQuality === true;
export const rampOn = () => config.crm?.smsRamp === true;
export const MAX_STAGES = 60;
const toMysql = (d) => new Date(d).toISOString().slice(0, 23).replace('T', ' ');
const EMPTY = Object.freeze({ window_days: 7, min_attempts: null, warn_failed_pct: null, pause_failed_pct: null, warn_optout_pct: null, pause_optout_pct: null, ramp_stages: '', ramp_started_on: null });

// ---------- pure rules ----------
// A percent typed by the owner: blank = off (null); otherwise 0 to 100 with up to two decimals.
export function pctOf(v, label) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > 100) fail(400, `${label} is a percent from 0 to 100, or blank for no level`);
  return Math.round(n * 100) / 100;
}
// "50, 100, 200" -> [50, 100, 200]. Day 1 of the ramp is the first number. Each is a whole number of texts from 1 to 5000.
export function parseStages(text) {
  const s = String(text ?? '').trim();
  if (!s) return [];
  const parts = s.split(/[\s,;]+/).filter(Boolean);
  if (parts.length > MAX_STAGES) fail(400, `Use up to ${MAX_STAGES} days in the ramp`);
  return parts.map((p) => { const n = Number(p); if (!Number.isInteger(n) || n < 1 || n > 5000) fail(400, 'Each ramp day is a whole number of texts from 1 to 5000'); return n; });
}
// The ramp limit for today: { day (1-based), limit } while the ramp runs, { done: true } after it, null when there is no ramp.
export function rampLimit(stages, startedOn, today) {
  if (!stages.length || !startedOn) return null;
  const a = Date.parse(`${String(startedOn).slice(0, 10)}T00:00:00Z`); const b = Date.parse(`${String(today).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const idx = Math.round((b - a) / 86400000);
  if (idx < 0) return { day: 0, limit: stages[0], done: false, upcoming: true };
  if (idx >= stages.length) return { day: idx + 1, limit: null, done: true };
  return { day: idx + 1, limit: stages[idx], done: false };
}
const rate = (n, d) => (d ? Math.round((n / d) * 10000) / 100 : null);
// The quality level from the counted texts and the owner's settings. level: off (no level set), low_volume, ok, warn or pause.
export function qualityLevel(stats, s) {
  const attempted = Number(stats.attempted) || 0;
  const failedRate = rate(Number(stats.failed) || 0, attempted);
  const optOutRate = rate(Number(stats.opt_outs) || 0, attempted);
  const base = { attempted, failed: Number(stats.failed) || 0, opt_outs: Number(stats.opt_outs) || 0, failed_rate: failedRate, opt_out_rate: optOutRate, reasons: [] };
  const levels = [s.warn_failed_pct, s.pause_failed_pct, s.warn_optout_pct, s.pause_optout_pct].map((v) => (v === null || v === undefined || v === '' ? null : Number(v)));
  if (levels.every((v) => v === null)) return { ...base, level: 'off' };
  if (s.min_attempts && attempted < Number(s.min_attempts)) return { ...base, level: 'low_volume' };
  if (!attempted) return { ...base, level: 'ok' };
  const [wf, pf, wo, po] = levels;
  const pause = [];
  const warn = [];
  if (pf !== null && failedRate >= pf) pause.push(`failed texts ${failedRate}% (pause level ${pf}%)`);
  else if (wf !== null && failedRate >= wf) warn.push(`failed texts ${failedRate}% (warning level ${wf}%)`);
  if (po !== null && optOutRate >= po) pause.push(`STOP replies ${optOutRate}% (pause level ${po}%)`);
  else if (wo !== null && optOutRate >= wo) warn.push(`STOP replies ${optOutRate}% (warning level ${wo}%)`);
  if (pause.length) return { ...base, level: 'pause', reasons: [...pause, ...warn] };
  if (warn.length) return { ...base, level: 'warn', reasons: warn };
  return { ...base, level: 'ok' };
}

// ---------- settings ----------
export async function getSettings(scope, db = { get: one }) {
  const r = await db.get('SELECT * FROM crm_sms_quality WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
  if (!r) return { ...EMPTY };
  const num = (v) => (v === null || v === undefined ? null : Number(v));
  const day = r.ramp_started_on instanceof Date ? r.ramp_started_on.toISOString().slice(0, 10) : (r.ramp_started_on ? String(r.ramp_started_on).slice(0, 10) : null);
  return { window_days: Number(r.window_days) || 7, min_attempts: num(r.min_attempts), warn_failed_pct: num(r.warn_failed_pct), pause_failed_pct: num(r.pause_failed_pct), warn_optout_pct: num(r.warn_optout_pct), pause_optout_pct: num(r.pause_optout_pct), ramp_stages: r.ramp_stages || '', ramp_started_on: day };
}
async function quietTz(workspaceId) {
  const s = await one('SELECT quiet_tz FROM crm_workspace_settings WHERE workspace_id=?', [workspaceId]);
  return validZone(s?.quiet_tz) ? s.quiet_tz : DEFAULTS.quiet_tz;
}
const dayIn = (tz, now) => { const p = localParts(now, tz); return `${p.y}-${String(p.mo).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`; };

// Owner or admin (the page checks the role). Only the fields of a switched-on feature are read; the others keep their stored value.
export async function saveSettings(scope, input, { now = new Date() } = {}) {
  if (!qualityOn() && !rampOn()) fail(409, 'Texting quality and ramp settings are off on this server (CRM_SMS_QUALITY or CRM_SMS_RAMP is not set).');
  const cur = await getSettings(scope);
  const v = { ...cur };
  if (qualityOn()) {
    const w = Number(String(input.window_days ?? '').trim() || cur.window_days);
    if (!Number.isInteger(w) || w < 1 || w > 90) fail(400, 'Count over 1 to 90 days');
    v.window_days = w;
    const mn = String(input.min_attempts ?? '').trim();
    v.min_attempts = mn === '' ? null : Number(mn);
    if (v.min_attempts !== null && (!Number.isInteger(v.min_attempts) || v.min_attempts < 1 || v.min_attempts > 100000)) fail(400, 'Fewest texts is a whole number from 1, or blank');
    v.warn_failed_pct = pctOf(input.warn_failed_pct, 'Failed texts warning level');
    v.pause_failed_pct = pctOf(input.pause_failed_pct, 'Failed texts pause level');
    v.warn_optout_pct = pctOf(input.warn_optout_pct, 'STOP replies warning level');
    v.pause_optout_pct = pctOf(input.pause_optout_pct, 'STOP replies pause level');
    if (v.warn_failed_pct !== null && v.pause_failed_pct !== null && v.pause_failed_pct < v.warn_failed_pct) fail(400, 'The failed texts pause level must be at or above its warning level');
    if (v.warn_optout_pct !== null && v.pause_optout_pct !== null && v.pause_optout_pct < v.warn_optout_pct) fail(400, 'The STOP replies pause level must be at or above its warning level');
  }
  if (rampOn()) {
    const stages = parseStages(input.ramp_stages);
    v.ramp_stages = stages.join(', ');
    const d = String(input.ramp_started_on ?? '').trim();
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) fail(400, 'Ramp start is a date (YYYY-MM-DD), or blank for today');
    v.ramp_started_on = stages.length ? (d || cur.ramp_started_on || dayIn(await quietTz(scope.workspaceId), now)) : null;
  }
  await q(`INSERT INTO crm_sms_quality (workspace_id, project_id, window_days, min_attempts, warn_failed_pct, pause_failed_pct, warn_optout_pct, pause_optout_pct, ramp_stages, ramp_started_on, updated_by)
    VALUES (?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE window_days=VALUES(window_days), min_attempts=VALUES(min_attempts), warn_failed_pct=VALUES(warn_failed_pct), pause_failed_pct=VALUES(pause_failed_pct),
    warn_optout_pct=VALUES(warn_optout_pct), pause_optout_pct=VALUES(pause_optout_pct), ramp_stages=VALUES(ramp_stages), ramp_started_on=VALUES(ramp_started_on), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, scope.projectId, v.window_days, v.min_attempts, v.warn_failed_pct, v.pause_failed_pct, v.warn_optout_pct, v.pause_optout_pct, v.ramp_stages, v.ramp_started_on, scope.userId ?? null]);
  await activity({ run: q }, scope, 'sms.quality.saved', null, 'texting quality and ramp settings saved');
  return { saved: true, settings: v };
}

// ---------- D-A2-011: counts and the hold ----------
// Texts handed to the carrier (sent or failed after sending) and carrier failures in the window, and STOP replies in the window.
export async function qualityStats(scope, days, db = { get: one }) {
  const t = await db.get(`SELECT SUM(CASE WHEN status IN ('sent','failed') THEN 1 ELSE 0 END) AS attempted, SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed
    FROM crm_messages WHERE workspace_id=? AND project_id=? AND channel='sms' AND direction='outbound' AND sent_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)`, [scope.workspaceId, scope.projectId, days]);
  const o = await db.get(`SELECT COUNT(*) AS n FROM crm_consent WHERE workspace_id=? AND project_id=? AND channel='sms' AND suppressed=1 AND source='Replied STOP'
    AND updated_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL ? DAY)`, [scope.workspaceId, scope.projectId, days]);
  return { attempted: Number(t?.attempted) || 0, failed: Number(t?.failed) || 0, opt_outs: Number(o?.n) || 0 };
}
// The current level. log=true writes a warning or pause to CRM activity, at most once per local day per level.
export async function evaluate(scope, { db = { get: one, run: q }, now = new Date(), log = false } = {}) {
  const settings = await getSettings(scope, db);
  const stats = await qualityStats(scope, settings.window_days, db);
  const out = { settings, ...qualityLevel(stats, settings) };
  if (log && (out.level === 'warn' || out.level === 'pause')) {
    const since = toMysql(localDayStart(now, await quietTz(scope.workspaceId)));
    const action = 'sms.quality.warning';
    const have = await db.get('SELECT id FROM crm_activity WHERE workspace_id=? AND project_id=? AND action=? AND created_at>=? AND detail LIKE ? LIMIT 1', [scope.workspaceId, scope.projectId, action, since, `${out.level}:%`]);
    if (!have) await db.run('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,NULL,?,NULL,?)', [scope.workspaceId, scope.projectId, action, `${out.level}: ${out.reasons.join('; ')}`.slice(0, 500)]);
  }
  return out;
}

// ---------- D-A2-053: today's count and the ramp ----------
export async function sentToday(db, scope, now, { project = false } = {}) {
  const since = toMysql(localDayStart(now, await quietTz(scope.workspaceId)));
  const r = await db.get(`SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?${project ? ' AND project_id=?' : ''} AND channel IN ('sms','whatsapp') AND direction='outbound' AND status IN ('sending','sent') AND sent_at>=?`,
    [scope.workspaceId, ...(project ? [scope.projectId] : []), since]);
  return Number(r?.n) || 0;
}
export async function capProgress(scope, { now = new Date() } = {}) {
  const sw = await switches(scope.workspaceId);
  const tz = await quietTz(scope.workspaceId);
  const settings = await getSettings(scope);
  const ramp = rampLimit(parseStages(settings.ramp_stages), settings.ramp_started_on, dayIn(tz, now));
  const db = { get: one };
  const workspaceSent = await sentToday(db, scope, now);
  const projectSent = await sentToday(db, scope, now, { project: true });
  return { tz, cap: sw.sms_daily_cap, workspace_sent: workspaceSent, project_sent: projectSent, ramp, settings: { ramp_stages: settings.ramp_stages, ramp_started_on: settings.ramp_started_on },
    left_today: Math.max(0, Math.min(sw.sms_daily_cap - workspaceSent, ramp && ramp.limit ? ramp.limit - projectSent : Infinity)) };
}

// The send gate asks this inside its transaction (messages.js). '' = no hold. Fails open.
export async function textHold(db, scope, now = new Date()) {
  try {
    if (qualityOn()) {
      const e = await evaluate(scope, { db, now, log: true });
      if (e.level === 'pause') return `Texting is paused for this project by its quality levels: ${e.reasons.join('; ')}. Change the levels on Phone > Messaging, or wait for the rate to fall.`.slice(0, 200);
    }
    if (rampOn()) {
      const s = await getSettings(scope, db);
      const ramp = rampLimit(parseStages(s.ramp_stages), s.ramp_started_on, dayIn(await quietTz(scope.workspaceId), now));
      if (ramp && ramp.limit) {
        const n = await sentToday(db, scope, now, { project: true });
        if (n >= ramp.limit) return `New sender ramp: day ${ramp.day || 1} allows ${ramp.limit} texts from this project and ${n} went out today. Try again tomorrow.`;
      }
    }
    return '';
  } catch (e) {
    console.warn(`[sms-quality] check failed open (${e && e.code ? e.code : 'error'})`);
    return '';
  }
}

// ---------- D-A2-053: ask to raise the daily limit ----------
export const RAISE_STATUSES = ['open', 'approved', 'declined'];
export async function requestRaise(scope, input) {
  if (!rampOn()) fail(409, 'Asking to raise the text limit is off on this server (CRM_SMS_RAMP is not set).');
  const n = Number(input.requested_cap);
  if (!Number.isInteger(n) || n < 1 || n > 5000) fail(400, 'Ask for a daily limit from 1 to 5000');
  const sw = await switches(scope.workspaceId);
  if (n <= sw.sms_daily_cap) fail(400, `The daily limit is already ${sw.sms_daily_cap}. Ask for a higher number.`);
  const reason = str(input.reason, { max: 300, label: 'Reason' });
  const open = await one("SELECT COUNT(*) AS n FROM crm_sms_cap_requests WHERE workspace_id=? AND project_id=? AND status='open'", [scope.workspaceId, scope.projectId]);
  if (Number(open.n) >= 5) fail(409, 'Five requests are already waiting for the owner on this project.');
  const r = await q('INSERT INTO crm_sms_cap_requests (workspace_id, project_id, requested_by, requested_cap, reason) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, scope.userId ?? null, n, reason]);
  await activity({ run: q }, scope, 'sms.cap.requested', r.insertId, `asked to raise the daily text limit to ${n}`);
  return { id: Number(r.insertId), requested_cap: n };
}
// Owner or admin (the page checks the role). Approve raises the workspace's daily limit to the asked number (a workspace switch the owner
// could set by hand) but never lowers it; decline only closes the request.
export async function decideRaise(scope, input) {
  if (!rampOn()) fail(409, 'Asking to raise the text limit is off on this server (CRM_SMS_RAMP is not set).');
  const decision = input.decision === 'approve' ? 'approved' : input.decision === 'decline' ? 'declined' : fail(400, 'Approve or decline');
  const out = await tx(async (db) => {
    const r = await db.get("SELECT * FROM crm_sms_cap_requests WHERE id=? AND workspace_id=? AND project_id=? AND status='open' FOR UPDATE", [idOf(input.request_id, 'Request'), scope.workspaceId, scope.projectId]);
    if (!r) fail(404, 'Open request not found');
    await db.run('UPDATE crm_sms_cap_requests SET status=?, decided_by=?, decided_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [decision, scope.userId ?? null, r.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, `sms.cap.${decision}`, r.id, `daily text limit request for ${r.requested_cap} ${decision}`);
    return { id: Number(r.id), status: decision, requested_cap: Number(r.requested_cap) };
  });
  if (decision === 'approved') {
    // The limit may have been raised by hand since the ask: approving never lowers it.
    const sw = await switches(scope.workspaceId);
    if (out.requested_cap > Number(sw.sms_daily_cap)) await saveSwitches(scope, { sms_daily_cap: out.requested_cap });
    else out.already_met = true;
  }
  return out;
}
export async function listRaises(scope, { limit = 20 } = {}) {
  return q(`SELECT r.id, r.requested_cap, r.reason, r.status, r.created_at, r.decided_at, u.name AS requested_by_name
    FROM crm_sms_cap_requests r LEFT JOIN users u ON u.id=r.requested_by AND u.workspace_id=r.workspace_id
    WHERE r.workspace_id=? AND r.project_id=? ORDER BY r.status='open' DESC, r.id DESC LIMIT ?`, [scope.workspaceId, scope.projectId, Math.max(1, Math.min(100, Number(limit) || 20))]);
}
