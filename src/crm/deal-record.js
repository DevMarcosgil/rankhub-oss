// src/crm/deal-record.js — a deal's own page (GHL docs backtest GHLD-09/10/11, migration 338).
// Reads one deal with its notes and tasks, and saves it. Nothing here is a second system: a deal note is a crm_notes row
// (store.insertNote: the same author, mentions, privacy and events as a contact note, plus opportunity_id), a deal task is a
// crm_tasks row made by tasks-extra.createTaskFull (so it is also on the Tasks page), and a stage change is
// store.moveOpportunity (history, status, job sync and the stage trigger). Every query carries workspace and project.
import { q } from '../db.js';
import * as crm from './store.js';
import * as depth from './depth.js';
import * as tk from './tasks-extra.js';
import { applySmartTagsForDeal } from './deal-smart-tags.js'; // migration 594: owner-configured deal smart tags

const { tx, fail, str, idOf, activity } = crm;
const isSet = (v) => v !== undefined;
const blank = (v) => v === undefined || v === null || String(v).trim() === '';

// "2026-12-15" -> that date; "" -> null (clear); anything else is refused. A real calendar date only.
export function closeDateOf(v) {
  if (blank(v) || String(v).trim().toLowerCase() === 'none') return null;
  const s = String(v).trim();
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T00:00:00Z`) : null;
  if (!d || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) fail(400, 'Use a valid close date (YYYY-MM-DD)');
  return s;
}
// "" / "none" / null -> no owner; a user id -> that user, who must belong to this workspace.
async function ownerOf(db, scope, v) {
  if (blank(v) || String(v).toLowerCase() === 'none') return null;
  const id = idOf(v, 'Owner');
  if (!await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [id, scope.workspaceId])) fail(400, 'The owner must be a member of this workspace');
  return id;
}
const dateText = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

// One deal in this workspace and project, or a 404 (also for a deal an assigned-only login may not see).
async function dealRow(scope, id) {
  const vis = await crm.dealVisibilitySql(scope, 'o');
  const rows = await q(`SELECT o.*, c.name AS contact_name, c.email AS contact_email, c.phone AS contact_phone, s.name AS stage_name, s.kind AS stage_kind, s.pipeline_id, ou.name AS assignee_name
    FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id
    JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id
    LEFT JOIN users ou ON ou.id=o.assignee_id AND ou.workspace_id=o.workspace_id
    WHERE o.id=? AND o.workspace_id=? AND o.project_id=?${vis.sql}`, [idOf(id, 'Deal'), scope.workspaceId, scope.projectId, ...vis.args]);
  if (!rows.length) fail(404, 'Deal not found');
  return rows[0];
}

export async function members(scope) {
  return q('SELECT id, name, email, role FROM users WHERE workspace_id=? ORDER BY name IS NULL, name, id LIMIT 200', [scope.workspaceId]);
}

// notes: private ones only to their author and to owner/admin (the contact note rule).
export async function listDealNotes(scope, dealId) {
  const deal = await dealRow(scope, dealId);
  const admin = ['owner', 'admin'].includes(scope.role);
  return q(`SELECT n.id, n.body, n.created_at, n.edited_at, n.note_type, n.is_private, n.actor_id, u.name AS author FROM crm_notes n
    LEFT JOIN users u ON u.id=n.actor_id AND u.workspace_id=n.workspace_id
    WHERE n.workspace_id=? AND n.opportunity_id=?${admin ? '' : ' AND (n.is_private=0 OR n.actor_id=?)'} ORDER BY n.id DESC LIMIT 100`,
  admin ? [scope.workspaceId, deal.id] : [scope.workspaceId, deal.id, scope.userId ?? 0]);
}
export async function addDealNote(scope, input) {
  const body = str(input.body, { max: 5000, min: 1, label: 'Note' });
  const deal = await dealRow(scope, input.opportunity_id);
  return tx(async (db) => {
    const made = await crm.insertNote(db, scope, deal.contact_id, body, { note_type: input.note_type, is_private: input.is_private, contactName: deal.contact_name });
    await db.run('UPDATE crm_notes SET opportunity_id=? WHERE id=? AND workspace_id=?', [deal.id, made.id, scope.workspaceId]);
    await crm.touchDeal(db, deal.id);
    return { id: made.id, opportunity_id: deal.id };
  });
}
// Deletes one of this deal's notes (the contact note delete: confirm=1, owner/admin; the caller gates the role).
export async function deleteDealNote(scope, input) {
  const deal = await dealRow(scope, input.opportunity_id);
  const n = await q('SELECT id FROM crm_notes WHERE id=? AND workspace_id=? AND opportunity_id=?', [idOf(input.note_id, 'Note'), scope.workspaceId, deal.id]);
  if (!n.length) fail(404, 'Note not found');
  return crm.deleteNote(scope, input);
}

export async function listDealTasks(scope, dealId, { status = 'all' } = {}) {
  const deal = await dealRow(scope, dealId);
  return tk.listTasksFull(scope, { status, opportunity_id: deal.id });
}
export async function addDealTask(scope, input) {
  const deal = await dealRow(scope, input.opportunity_id);
  return tk.createTaskFull(scope, { ...input, opportunity_id: deal.id, contact_id: deal.contact_id });
}
export async function completeDealTask(scope, input) {
  const deal = await dealRow(scope, input.opportunity_id);
  const t = await q('SELECT id FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=? AND opportunity_id=?', [idOf(input.task_id, 'Task'), scope.workspaceId, scope.projectId, deal.id]);
  if (!t.length) fail(404, 'Task not found');
  return tk.completeTaskFull(scope, input);
}

// The page: the deal, the stages of its pipeline, who can own it, its notes and tasks.
export async function readDealRecord(scope, dealId, { hideMoney = false } = {}) {
  const deal = await dealRow(scope, dealId);
  const [stages, people, notes, tasks, lostReasons, contacts] = await Promise.all([
    q('SELECT id, name, position, kind, journey_step FROM crm_stages WHERE workspace_id=? AND pipeline_id=? ORDER BY position, id', [scope.workspaceId, deal.pipeline_id]),
    members(scope), listDealNotes(scope, deal.id), tk.listTasksFull(scope, { status: 'all', opportunity_id: deal.id }), depth.listLostReasons(scope),
    crm.listContacts(scope, { limit: 100 }),
  ]);
  const pick = contacts.items.map((c) => ({ id: c.id, name: c.name }));
  if (!pick.some((c) => c.id === deal.contact_id)) pick.unshift({ id: deal.contact_id, name: deal.contact_name });
  const out = { ...deal, close_date: dateText(deal.close_date), amount_cents: hideMoney ? null : deal.amount_cents };
  return { deal: out, stages, members: people, notes, tasks, lostReasons, contacts: pick };
}

// Saves what the page sent; what it did not send stays. Order matters: the fields first (a won deal makes its job from the stored
// amount), then the stage through the board's own move, then the status. A stale stage is refused before anything is written.
export async function saveDeal(scope, input) {
  const deal = await dealRow(scope, input.opportunity_id);
  const stageId = isSet(input.stage_id) && !blank(input.stage_id) ? idOf(input.stage_id, 'Stage') : null;
  const moving = stageId != null && stageId !== deal.stage_id;
  if (moving && !blank(input.expected_stage_id) && idOf(input.expected_stage_id, 'Expected stage') !== deal.stage_id) fail(409, 'Stage changed. Refresh before moving this deal.');
  const status = isSet(input.status) && !blank(input.status) ? String(input.status) : null;
  if (status && !['open', 'won', 'lost', 'abandoned'].includes(status)) fail(400, 'Choose open, won, lost or abandoned');
  const saved = await tx(async (db) => {
    const cur = await db.get('SELECT * FROM crm_opportunities WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [deal.id, scope.workspaceId, scope.projectId]);
    if (!cur) fail(404, 'Deal not found');
    const title = isSet(input.title) ? str(input.title, { max: 160, min: 1, label: 'Title' }) : cur.title;
    let amount = Number(cur.amount_cents);
    if (isSet(input.amount_cents) && !blank(input.amount_cents)) {
      amount = Number(input.amount_cents);
      if (!Number.isSafeInteger(amount) || amount < 0 || amount > 100000000000) fail(400, 'Amount is invalid');
    }
    const closeDate = isSet(input.close_date) ? closeDateOf(input.close_date) : dateText(cur.close_date);
    const assignee = isSet(input.assignee_id) ? await ownerOf(db, scope, input.assignee_id) : cur.assignee_id;
    let contactId = cur.contact_id;
    if (isSet(input.contact_id) && !blank(input.contact_id)) {
      const c = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [idOf(input.contact_id, 'Contact'), scope.workspaceId, scope.projectId]);
      if (!c) fail(404, 'Contact not found');
      contactId = c.id;
    }
    const changes = [['title', cur.title, title], ['amount', Number(cur.amount_cents), amount], ['assignee', cur.assignee_id == null ? null : Number(cur.assignee_id), assignee == null ? null : Number(assignee)]].filter(([, a, b]) => a !== b);
    // W1.3 F-146: the deal's own win percent (overrides its stage's) and how often its close date was pushed later (forecast risk).
    let probability = cur.probability == null ? null : Number(cur.probability);
    if (isSet(input.probability)) {
      const raw = String(input.probability ?? '').trim().toLowerCase();
      if (raw === '' || raw === 'none') probability = null;
      else { const n = Number(raw); if (!Number.isInteger(n) || n < 0 || n > 100) fail(400, 'Win percent is a whole number from 0 to 100'); probability = n; }
    }
    const was = dateText(cur.close_date);
    const pushes = Number(cur.close_pushes || 0) + (was && closeDate && closeDate > was ? 1 : 0);
    const touched = changes.length || dateText(cur.close_date) !== closeDate || contactId !== cur.contact_id || (cur.probability == null ? null : Number(cur.probability)) !== probability;
    if (touched) {
      await db.run('UPDATE crm_opportunities SET updated_at=CURRENT_TIMESTAMP(3), last_activity_at=CURRENT_TIMESTAMP(3), title=?, amount_cents=?, assignee_id=?, close_date=?, contact_id=?, probability=?, close_pushes=? WHERE id=? AND workspace_id=?', [title, amount, assignee, closeDate, contactId, probability, pushes, cur.id, scope.workspaceId]);
      await activity(db, scope, 'opportunity.updated', cur.id, title);
      if (assignee !== (cur.assignee_id ?? null)) await (await import('./deals-w12.js')).syncDealOwner(db, scope, cur, assignee); // W1.2: the follower sync setting
      for (const [field, from, to] of changes) await crm.emitDealChange(db, scope, cur, field, from, to);
    }
    return { id: cur.id, changed: !!touched };
  });
  let moved = false;
  if (moving) { await crm.moveOpportunity(scope, { opportunity_id: deal.id, stage_id: stageId, expected_stage_id: deal.stage_id }); moved = true; }
  // The form posts the status it showed. Compare with the status before the move: a move into Won sets 'won' by itself and
  // must not be put back to the 'open' the form still carried.
  if (status && status !== (deal.status || 'open')) await depth.setDealStatus(scope, { opportunity_id: deal.id, status, lost_reason_id: input.lost_reason_id });
  // Deal smart tags (migration 594): with the save settled (fields, stage move, status), the owner-configured
  // rules are read against the deal as it now stands and any earned tags land on the deal's contact.
  const smart_tags = await applySmartTagsForDeal(scope, deal.id);
  return { ...saved, moved, smart_tags };
}
