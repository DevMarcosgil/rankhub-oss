// Contact engagement score (GHL-432 trigger, GHL-526 action). A running integer on crm_contacts.engagement_score; every
// change writes one crm_engagement_log row and raises `contact_engagement_score` { score, previous, delta, reason } so a
// workflow can start when a score crosses a number. Points for a reply / click / open / form / booking come from the
// project's own crm_engagement_rules; every weight starts at 0, so nothing scores until the owner sets a number.
// Imports only events.js (no store.js) so the code paths that earn points can call it without a cycle.
import { emitEvent } from './events.js';

export const SCORE_MIN = -100000;
export const SCORE_MAX = 100000;
export const EARN_KINDS = { reply: 'w_reply', click: 'w_click', open: 'w_open', form: 'w_form', booking: 'w_booking' };

export const clampScore = (n) => Math.max(SCORE_MIN, Math.min(SCORE_MAX, Math.trunc(Number(n) || 0)));

// db: a transaction handle. mode: 'add' | 'subtract' | 'set'. Returns { changed, score, previous, delta }.
export async function changeScore(db, scope, contactId, mode, amount, reason = '', extra = {}) {
  const c = await db.get('SELECT id, engagement_score FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL FOR UPDATE', [contactId, scope.workspaceId, scope.projectId]);
  if (!c) return { changed: false, score: null, previous: null, delta: 0 };
  const previous = Number(c.engagement_score) || 0;
  const n = Math.trunc(Number(amount));
  if (!Number.isFinite(n)) return { changed: false, score: previous, previous, delta: 0 };
  const score = clampScore(mode === 'set' ? n : mode === 'subtract' ? previous - n : previous + n);
  const delta = score - previous;
  if (!delta) return { changed: false, score, previous, delta: 0 };
  await db.run('UPDATE crm_contacts SET engagement_score=? WHERE id=? AND workspace_id=?', [score, c.id, scope.workspaceId]);
  await db.run('INSERT INTO crm_engagement_log (workspace_id, project_id, contact_id, delta, score_after, reason) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, c.id, delta, score, String(reason).slice(0, 80)]);
  await emitEvent(db, scope, 'contact_engagement_score', c.id, { score, previous, delta, reason: String(reason).slice(0, 80), ...extra });
  return { changed: true, score, previous, delta };
}

export async function rulesFor(db, scope) {
  const r = await db.get('SELECT w_reply, w_click, w_open, w_form, w_booking FROM crm_engagement_rules WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  return { w_reply: 0, w_click: 0, w_open: 0, w_form: 0, w_booking: 0, ...(r || {}) };
}
// A contact did something that earns points. A weight of 0 (the default) does nothing at all.
export async function earn(db, scope, contactId, kind) {
  const col = EARN_KINDS[kind];
  if (!col || contactId == null) return null;
  const w = Number((await rulesFor(db, scope))[col]) || 0;
  if (!w) return null;
  return changeScore(db, scope, contactId, 'add', w, `Earned: ${kind}`);
}
export async function saveRules(db, scope, input) {
  const out = {};
  for (const col of Object.values(EARN_KINDS)) {
    const v = input[col] === undefined || input[col] === '' ? 0 : Number(input[col]);
    if (!Number.isInteger(v) || v < -1000 || v > 1000) { const e = new Error('Points are whole numbers from -1000 to 1000'); e.crm = true; e.statusCode = 400; throw e; }
    out[col] = v;
  }
  await db.run(`INSERT INTO crm_engagement_rules (workspace_id, project_id, w_reply, w_click, w_open, w_form, w_booking) VALUES (?,?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE w_reply=VALUES(w_reply), w_click=VALUES(w_click), w_open=VALUES(w_open), w_form=VALUES(w_form), w_booking=VALUES(w_booking), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, scope.projectId, out.w_reply, out.w_click, out.w_open, out.w_form, out.w_booking]);
  return out;
}
