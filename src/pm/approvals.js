// src/pm/approvals.js — realty field RF3: the owner's approval of a priced work order (spec docs/superpowers/specs/
// 2026-10-07-realty-field-property-management-design.md, Data model 216, Flow 1 step 6, Decision 8, routes 11, 19 and 20).
// A work order whose not-to-exceed price is above the property's approval limit, or that has any price while the limit
// is blank, goes to approval 'pending' with one pm_owner_approvals row per live contact owner of the property; it cannot
// be dispatched until an owner (on the portal) or staff (for the owner) approves. Approve unlocks it; decline cancels
// the work order with the note, which sends the request back to Triaged (src/pm/requests.js afterWorkOrder). The first
// decision wins; the other owners' rows become 'expired'. A new price asks again; a price at or under the limit ends the
// wait. Nothing is sent: the row is the owner's notice. Job Log kind 'maintenance'; no amount in any log line.
// Lock order: the work order, then the request (the order src/pm/requests.js keeps).
import { q, one } from '../db.js';
import { tx, txRetry, fail, str, idOf, activity } from '../crm/store.js';
import { writeLog } from '../field/store.js';
import { WO_STATUS_LABELS } from '../field/work-orders.js';
import { requirePropertyAccess, propertyFilterSql } from './access.js';
import { exceedsNte, afterApproval, afterWorkOrder } from './requests.js';

export const APPROVAL_STATUSES = ['pending', 'approved', 'declined', 'expired'];
export const APPROVAL_LABELS = { pending: 'Waiting on the owner', approved: 'Approved', declined: 'Declined', expired: 'No longer needed' };
export const VIA = ['portal', 'staff'];

// Decision 8 and Flow 1 step 6: a price needs the owner when it is above the property's approval limit, or when the
// limit is blank and there is a price at all. No price (null) never needs approval. Whole cents only (exceedsNte).
export function needsApproval(approvalLimitCents, priceCents) {
  if (priceCents == null) return false;
  if (approvalLimitCents == null) return true;
  return exceedsNte(approvalLimitCents, priceCents);
}

const LOG = 'maintenance';
const num = (v) => (v == null ? null : Number(v));
const blank = (v) => v == null || String(v).trim() === '';

// ---------- the wait ----------
const liveOwners = (db, propertyId) => db.all('SELECT contact_id FROM pm_ownerships WHERE property_id=? AND contact_id<>0 AND to_on IS NULL ORDER BY pct_bp DESC, id', [propertyId]);
// The most any owner has approved: an approved row's amount, or the approval a row keeps while it is asked again at a
// higher price (approved_cents, migration 217).
async function approvedCents(db, woId) {
  const r = await db.get("SELECT MAX(CASE WHEN status='approved' THEN amount_cents END) AS a, MAX(approved_cents) AS k FROM pm_owner_approvals WHERE work_order_id=?", [woId]);
  const vals = [r?.a, r?.k].filter((v) => v != null).map(Number);
  return vals.length ? Math.max(...vals) : null;
}
// True when this price would put (or keep) the work order on hold: it needs the owner and no owner has approved that much.
export async function wouldWait(db, wo, property, priceCents) {
  if (!needsApproval(num(property.approval_limit_cents), priceCents)) return false;
  const ok = await approvedCents(db, wo.id);
  return ok == null || exceedsNte(ok, priceCents);
}
// Every pending row of the work order becomes expired (a canceled or removed work order, or a price that no longer
// needs the owner). The work order's own flag goes back to none when it was pending. Returns the rows expired.
export async function expirePending(db, scope, wo, why) {
  const r = await db.run("UPDATE pm_owner_approvals SET status='expired', revision=revision+1 WHERE work_order_id=? AND status='pending' AND workspace_id=? AND project_id=?", [wo.id, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) return 0;
  await db.run("UPDATE field_work_orders SET approval='none', updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND approval='pending' AND workspace_id=? AND project_id=?", [wo.id, scope.workspaceId, scope.projectId]);
  await writeLog(db, scope, wo.job_id, LOG, `Work order #${wo.id}: the owner's approval is no longer needed (${why})`);
  return r.affectedRows;
}
// Lines the owner rows up with the work order's price, inside the caller's transaction with the work order locked
// (src/pm/requests.js makeWorkOrder after the insert, setNte after the price change). wo = { id, job_id, approval };
// property = the pm_properties row; priceCents = the new not-to-exceed price (null = none). Returns the approval
// state now on the work order: 'none' (nobody needs to answer), 'pending' (waiting), 'approved' (an owner approved
// at least this amount; a price at or under it never asks again). Asking again at a higher price keeps the owner's
// earlier approval in approved_cents/at/note/via (the assignments run left to right, before status is reset).
export async function syncApproval(db, scope, wo, property, priceCents) {
  const current = wo.approval || 'none';
  if (!(await wouldWait(db, wo, property, priceCents))) {
    const next = priceCents != null && needsApproval(num(property.approval_limit_cents), priceCents) ? 'approved' : 'none';
    // Back at or under what an owner approved: that owner's row shows their approval again (amount, date, note).
    if (next === 'approved') {
      await db.run(`UPDATE pm_owner_approvals SET amount_cents=approved_cents, status='approved', decided_at=approved_at, decided_note=approved_note, via=COALESCE(approved_via, via), revision=revision+1
        WHERE work_order_id=? AND status IN ('pending','expired') AND approved_cents IS NOT NULL AND approved_cents>=?`, [wo.id, priceCents]);
    }
    if (current === 'pending') await expirePending(db, scope, wo, 'the price no longer needs it');
    await db.run('UPDATE field_work_orders SET approval=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND approval<>?', [next, wo.id, next]);
    return next;
  }
  if (current === 'pending') {
    const same = await db.get("SELECT COUNT(*) AS n FROM pm_owner_approvals WHERE work_order_id=? AND status='pending' AND amount_cents=?", [wo.id, priceCents]);
    if (Number(same.n)) return 'pending';
  }
  const owners = await liveOwners(db, property.id);
  if (!owners.length) fail(400, 'Add an owner to this property first: a price above the approval limit goes to the owner');
  // A row of someone whose share has ended is never asked again and never left pending (RF3 review).
  await db.run(`UPDATE pm_owner_approvals SET status='expired', revision=revision+1 WHERE work_order_id=? AND status='pending' AND owner_contact_id NOT IN (${owners.map(() => '?').join(',')})`, [wo.id, ...owners.map((o) => o.contact_id)]);
  for (const o of owners) {
    await db.run(`INSERT INTO pm_owner_approvals (workspace_id, project_id, work_order_id, property_id, owner_contact_id, amount_cents, status, via, created_by) VALUES (?,?,?,?,?,?,'pending','portal',?)
      ON DUPLICATE KEY UPDATE approved_cents=IF(status='approved', amount_cents, approved_cents), approved_at=IF(status='approved', decided_at, approved_at),
        approved_note=IF(status='approved', decided_note, approved_note), approved_via=IF(status='approved', via, approved_via),
        amount_cents=VALUES(amount_cents), status='pending', decided_at=NULL, decided_note='', via='portal', revision=revision+1`,
    [scope.workspaceId, scope.projectId, wo.id, property.id, o.contact_id, priceCents, scope.userId ?? null]);
  }
  await db.run("UPDATE field_work_orders SET approval='pending', updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [wo.id]);
  await writeLog(db, scope, wo.job_id, LOG, `Work order #${wo.id}: waiting on the owner's approval of the price${current === 'approved' ? ' (the price went up)' : ''}`);
  await activity(db, scope, 'pm.approval.requested', wo.id, `${owners.length} owner${owners.length === 1 ? '' : 's'}`);
  return 'pending';
}

// An owner's share of the property ended (src/pm/properties.js endOwnership, inside its transaction with the property
// locked): when the contact holds no other live share, their pending rows on the property expire, so a former owner can
// never approve or decline (RF3 review). A work order left with nobody to answer is asked of the live owners at its
// current price; with no live owner it stays on hold (approval 'pending') until an owner is added (ownerAdded).
export async function ownerShareEnded(db, scope, property, contactId) {
  const cid = Number(contactId);
  if (!cid) return 0;
  if (await db.get('SELECT id FROM pm_ownerships WHERE property_id=? AND contact_id=? AND to_on IS NULL', [property.id, cid])) return 0;
  const rows = await db.all("SELECT DISTINCT work_order_id FROM pm_owner_approvals WHERE property_id=? AND owner_contact_id=? AND status='pending'", [property.id, cid]);
  if (!rows.length) return 0;
  await db.run("UPDATE pm_owner_approvals SET status='expired', revision=revision+1 WHERE property_id=? AND owner_contact_id=? AND status='pending'", [property.id, cid]);
  const owners = await liveOwners(db, property.id);
  for (const { work_order_id: woId } of rows) {
    const wo = await db.get('SELECT * FROM field_work_orders WHERE id=? FOR UPDATE', [woId]);
    if (!wo || wo.approval !== 'pending') continue;
    const left = await db.get("SELECT COUNT(*) AS n FROM pm_owner_approvals WHERE work_order_id=? AND status='pending'", [wo.id]);
    if (Number(left.n)) continue;
    if (owners.length && !['canceled', 'done'].includes(wo.status)) await syncApproval(db, scope, wo, property, num(wo.nte_cents));
    else await writeLog(db, scope, wo.job_id, LOG, `Work order #${wo.id}: the owner's share ended; the price waits until an owner is added and asked`);
  }
  return rows.length;
}
// A contact owner was added (src/pm/properties.js addOwner, property locked): a work order on hold with nobody left to
// answer (its owner's share ended) is asked of the live owners at its current price.
export async function ownerAdded(db, scope, property) {
  const held = await db.all(`SELECT DISTINCT a.work_order_id FROM pm_owner_approvals a JOIN field_work_orders wo ON wo.id=a.work_order_id
    WHERE a.property_id=? AND wo.approval='pending' AND wo.status NOT IN ('canceled','done')
      AND NOT EXISTS (SELECT 1 FROM pm_owner_approvals x WHERE x.work_order_id=a.work_order_id AND x.status='pending')`, [property.id]);
  for (const { work_order_id: woId } of held) {
    const wo = await db.get('SELECT * FROM field_work_orders WHERE id=? FOR UPDATE', [woId]);
    if (wo && wo.approval === 'pending') await syncApproval(db, scope, wo, property, num(wo.nte_cents));
  }
  return held.length;
}

// ---------- reads ----------
const SELECT = `SELECT a.*, wo.title AS wo_title, wo.status AS wo_status, wo.job_id, p.name AS property_name, c.name AS owner_name, u.label AS unit_label, r.id AS request_id
  FROM pm_owner_approvals a JOIN field_work_orders wo ON wo.id=a.work_order_id AND wo.workspace_id=a.workspace_id AND wo.project_id=a.project_id
  LEFT JOIN pm_properties p ON p.id=a.property_id AND p.workspace_id=a.workspace_id AND p.project_id=a.project_id
  LEFT JOIN crm_contacts c ON c.id=a.owner_contact_id AND c.workspace_id=a.workspace_id AND c.project_id=a.project_id
  LEFT JOIN pm_units u ON u.id=wo.unit_id AND u.workspace_id=a.workspace_id AND u.project_id=a.project_id
  LEFT JOIN pm_requests r ON r.work_order_id=wo.id AND r.workspace_id=a.workspace_id AND r.project_id=a.project_id`;
function shape(a) {
  return {
    id: Number(a.id), work_order_id: Number(a.work_order_id), wo_title: a.wo_title, wo_status: a.wo_status, wo_status_label: WO_STATUS_LABELS[a.wo_status] || a.wo_status,
    job_id: Number(a.job_id), request_id: num(a.request_id), property_id: Number(a.property_id), property_name: a.property_name ?? null, unit_label: a.unit_label ?? null,
    owner_contact_id: Number(a.owner_contact_id), owner_name: a.owner_name ?? null, amount_cents: Number(a.amount_cents), proposal_id: num(a.proposal_id),
    status: a.status, status_label: APPROVAL_LABELS[a.status] || a.status, via: a.via, decided_at: a.decided_at || null, decided_note: a.decided_note || '',
    created_at: a.created_at, revision: Number(a.revision),
  };
}
// Pending first, then newest. status: 'all' (default) | one status. The listed-properties restriction applies.
export async function listApprovals(scope, input = {}) {
  const vis = await propertyFilterSql(scope, 'a.property_id');
  const args = [scope.workspaceId, scope.projectId]; let where = 'a.workspace_id=? AND a.project_id=?';
  const st = String(input.status ?? '').trim().toLowerCase() || 'all';
  if (st !== 'all') { if (!APPROVAL_STATUSES.includes(st)) fail(400, `Status must be one of: all, ${APPROVAL_STATUSES.join(', ')}`); where += ' AND a.status=?'; args.push(st); }
  if (!blank(input.property_id)) { where += ' AND a.property_id=?'; args.push(idOf(input.property_id, 'Property')); }
  const rows = await q(`${SELECT} WHERE ${where}${vis.sql} ORDER BY a.status='pending' DESC, a.id DESC LIMIT 500`, [...args, ...vis.args]);
  return rows.map(shape);
}
export async function readApproval(scope, id) {
  const a = await one(`${SELECT} WHERE a.id=? AND a.workspace_id=? AND a.project_id=?`, [idOf(id, 'Approval'), scope.workspaceId, scope.projectId]);
  if (!a) fail(404, 'Approval not found');
  await requirePropertyAccess(scope, a.property_id, 'Approval not found');
  return shape(a);
}

// ---------- the decision ----------
function decisionOf(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (s === 'approve' || s === 'approved') return 'approved';
  if (s === 'decline' || s === 'declined') return 'declined';
  return fail(400, 'Say approve or decline');
}
// The shared decision, inside a transaction, the work order locked first, then the row. The first decision on a work
// order wins: the other owners' pending rows expire. Approve = the work order may be dispatched; decline = the work
// order is canceled with the note, and the request goes back to Triaged (src/pm/requests.js afterWorkOrder).
async function decide(db, scope, approvalId, decision, note, via, expectedRevision = null) {
  const tenant = [scope.workspaceId, scope.projectId];
  const peek = await db.get('SELECT work_order_id FROM pm_owner_approvals WHERE id=? AND workspace_id=? AND project_id=?', [approvalId, ...tenant]);
  if (!peek) fail(404, 'Approval not found');
  const wo = await db.get('SELECT * FROM field_work_orders WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [peek.work_order_id, ...tenant]);
  const a = await db.get('SELECT * FROM pm_owner_approvals WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [approvalId, ...tenant]);
  if (!wo || !a) fail(404, 'Approval not found');
  if (expectedRevision !== null && (Number(a.revision) !== expectedRevision ||
      wo.nte_cents == null || Number(wo.nte_cents) !== Number(a.amount_cents))) {
    fail(409, 'This price or request changed. Refresh before recording an answer.');
  }
  if (a.status !== 'pending') fail(409, `This approval was already answered (${APPROVAL_LABELS[a.status].toLowerCase()}).`);
  if (['canceled', 'done'].includes(wo.status)) fail(409, `This work order is already ${WO_STATUS_LABELS[wo.status].toLowerCase()}.`);
  // Only a live owner answers, and only for the price now on the work order (RF3 review): a former owner's leftover row,
  // or a row asked at a lower price than the current one, cannot unlock or cancel the work order.
  if (!(await db.get('SELECT id FROM pm_ownerships WHERE property_id=? AND contact_id=? AND to_on IS NULL AND workspace_id=? AND project_id=?', [a.property_id, a.owner_contact_id, ...tenant]))) fail(409, 'This person no longer owns the property, so this approval cannot be answered.');
  if (wo.nte_cents == null || exceedsNte(num(a.amount_cents), num(wo.nte_cents))) fail(409, 'The price changed since this approval was asked. Refresh to see the current price.');
  const owner = await db.get('SELECT name FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [a.owner_contact_id, ...tenant]);
  const who = via === 'portal' ? `${owner?.name || 'the owner'} on the owner portal` : `staff for ${owner?.name || 'the owner'}`;
  await db.run('UPDATE pm_owner_approvals SET status=?, decided_at=CURRENT_TIMESTAMP(3), decided_note=?, via=?, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?', [decision, note, via, a.id, ...tenant]);
  await db.run("UPDATE pm_owner_approvals SET status='expired', revision=revision+1 WHERE work_order_id=? AND id<>? AND status='pending' AND workspace_id=? AND project_id=?", [wo.id, a.id, ...tenant]);
  if (decision === 'approved') {
    await db.run("UPDATE field_work_orders SET approval='approved', revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [wo.id, ...tenant]);
    await writeLog(db, scope, wo.job_id, LOG, `Work order #${wo.id}: price approved by ${who}${note ? ` (${note})` : ''}`);
    await afterApproval(db, scope, { ...wo, approval: 'approved' });
  } else {
    const statusNote = `Declined by the owner${via === 'portal' ? '' : ', recorded by staff'}${note ? `: ${note}` : ''}`.slice(0, 255);
    await db.run("UPDATE field_work_orders SET approval='declined', status='canceled', status_note=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [statusNote, wo.id, ...tenant]);
    await writeLog(db, scope, wo.job_id, LOG, `Work order #${wo.id} "${wo.title}": ${WO_STATUS_LABELS[wo.status]} -> Canceled, price declined by ${who}${note ? ` (${note})` : ''}`);
    await afterWorkOrder(db, scope, { ...wo, approval: 'declined', status: 'canceled' }, 'canceled');
  }
  await activity(db, scope, `pm.approval.${decision}`, a.id, via);
  return { id: Number(a.id), work_order_id: Number(wo.id), status: decision };
}
// Staff records the owner's answer (properties.edit and money.view, checked by the page). via 'staff'.
export async function decideApproval(scope, input) {
  const id = idOf(input.approval_id ?? input.id, 'Approval');
  const decision = decisionOf(input.decision); const note = str(input.note, { max: 500, label: 'Note' });
  await readApproval(scope, id); // 404 for another workspace or project, or a property the role may not see
  // A concurrent answer may invalidate the MariaDB snapshot. Restart the
  // transaction so the losing request sees the new revision under lock.
  const transact = input.expectedRevision == null ? tx : txRetry;
  return transact((db) => decide(db, scope, id, decision, note, 'staff', input.expectedRevision ?? null));
}
// PR #192: the same staff decision, addressed by work order instead of by approval row — the Field-side path
// (src/tools/field-dispatch.js, the field app's work-orders page) for when the Property Management app is
// locked and its approvals page cannot be reached. With an approval_id it is decideApproval itself. Without
// one, the work order must be waiting on exactly one owner: with several owners waiting, staff record the
// answer for one named owner (pass approval_id), so a decision is never attributed to the wrong owner. The
// decision itself is decide() unchanged: the approval flips, the siblings expire, afterApproval runs.
export async function decideApprovalForWorkOrder(scope, input) {
  if (!blank(input.approval_id ?? input.id)) return decideApproval(scope, input);
  const woId = idOf(input.work_order_id ?? input.wo_id, 'Work order');
  const wo = await one('SELECT id, approval FROM field_work_orders WHERE id=? AND workspace_id=? AND project_id=?', [woId, scope.workspaceId, scope.projectId]);
  if (!wo) fail(404, 'Work order not found');
  if (wo.approval !== 'pending') fail(409, 'This work order is not waiting on the owner.');
  const rows = await q("SELECT id FROM pm_owner_approvals WHERE work_order_id=? AND workspace_id=? AND project_id=? AND status='pending' ORDER BY id", [wo.id, scope.workspaceId, scope.projectId]);
  if (!rows.length) fail(409, 'No owner approval is waiting on this work order.');
  if (rows.length > 1) fail(409, `${rows.length} owners are waiting on this work order. Record the answer for one owner: pass approval_id.`);
  return decideApproval(scope, { ...input, approval_id: rows[0].id });
}
// The owner on the portal (route 20): the row must be this owner's, in the link's project. link = a live pm_portal_links row.
export async function decideFromPortal(link, id, input) {
  const aid = idOf(id, 'Approval');
  const decision = decisionOf(input.decision); const note = str(input.note, { max: 500, label: 'Note' });
  const scope = { workspaceId: link.workspace_id, projectId: link.project_id, userId: null };
  const own = await one('SELECT id FROM pm_owner_approvals WHERE id=? AND workspace_id=? AND project_id=? AND owner_contact_id=?', [aid, scope.workspaceId, scope.projectId, link.contact_id]);
  if (!own) fail(404, 'Approval not found');
  return tx((db) => decide(db, scope, aid, decision, note, 'portal'));
}
