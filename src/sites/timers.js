// Countdown timers (GHL parity wave 2, lane 11, GHL-741/742/743): fixed, recurring and evergreen. The same timer drives a
// page element and an email image, so a page and an email sent to the same contact show the same deadline.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { fail, idOf, activity, tx } from '../crm/store.js';
import { cleanTimer, deadlineOf, timerContactKey, contactFromTimerKey } from './timer-rules.js';

const secret = () => config.sessionSecret || 'dev-only-secret';
const parse = (s) => { try { return JSON.parse(s); } catch { return {}; } };

export async function listTimers(scope) {
  const rows = await q('SELECT id, name, kind, config, expiry_redirect, token, created_at FROM site_timers WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 200', [scope.workspaceId, scope.projectId]);
  return rows.map((t) => ({ ...t, config: parse(t.config), image_path: `/site/timer/${t.token}/` }));
}
export async function saveTimer(scope, input) {
  const t = cleanTimer(input);
  if (input.timer_id) {
    const r = await q('UPDATE site_timers SET name=?, kind=?, config=?, expiry_redirect=? WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [t.name, t.kind, JSON.stringify(t.config), t.expiry_redirect, idOf(input.timer_id, 'Timer'), scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Timer not found');
    return { id: Number(input.timer_id) };
  }
  return tx(async (db) => {
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM site_timers WHERE workspace_id=? AND project_id=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId])).n);
    if (n >= 100) fail(400, 'Use up to 100 timers per project');
    const r = await db.run('INSERT INTO site_timers (workspace_id, project_id, name, kind, config, expiry_redirect, token) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, t.name, t.kind, JSON.stringify(t.config), t.expiry_redirect, crypto.randomBytes(16).toString('hex')]);
    await activity(db, scope, 'site.timer_created', r.insertId, t.name);
    return { id: r.insertId };
  });
}
export async function archiveTimer(scope, input) {
  const r = await q('UPDATE site_timers SET archived_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(input.timer_id, 'Timer'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Timer not found');
  return { archived: true };
}

// Who is looking: a contact key from an email link (?k=), or the browser's own random id. Stored only as a hash.
export const whoHash = (timerId, who) => crypto.createHmac('sha256', secret()).update(`timer-who:${timerId}:${who}`).digest('hex').slice(0, 32);

export async function startFor(timer, who) {
  const h = whoHash(timer.id, who);
  await q('INSERT IGNORE INTO site_timer_starts (workspace_id, project_id, timer_id, who_hash) VALUES (?,?,?,?)', [timer.workspace_id, timer.project_id, timer.id, h]);
  const r = await one('SELECT started_at FROM site_timer_starts WHERE timer_id=? AND who_hash=? AND workspace_id=? AND project_id=?', [timer.id, h, timer.workspace_id, timer.project_id]);
  return r ? new Date(r.started_at).getTime() : Date.now();
}
// Deadline in ms for this timer and this person. Evergreen starts the first time it is asked for.
export async function deadlineFor(timer, who, nowMs = Date.now()) {
  const cfg = typeof timer.config === 'string' ? parse(timer.config) : timer.config;
  if (timer.kind === 'evergreen') return deadlineOf('evergreen', cfg, { nowMs, startedMs: await startFor(timer, who) });
  return deadlineOf(timer.kind, cfg, { nowMs });
}
export async function timerByToken(token) {
  if (!/^[a-f0-9]{32}$/.test(String(token))) return null;
  return one('SELECT * FROM site_timers WHERE token=? AND archived_at IS NULL', [token]); // public email image; everything after this uses the row's own workspace
}
export const emailKey = (timer, contactId) => timerContactKey(secret(), timer.token, contactId);
export const contactOfKey = (timer, k) => contactFromTimerKey(secret(), timer.token, k);

// Contact check for an email-image request: the contact must exist in the timer's own project.
export async function contactKnown(timer, contactId) {
  return !!await one('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [contactId, timer.workspace_id, timer.project_id]);
}
