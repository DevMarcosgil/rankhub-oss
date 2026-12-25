// src/concierge/sync.js — Concierge Plan A (2026-10-07): status back from Field to the move (spec Flow 5) and the
// invoice on done (Flow 8 without the warranty window, migration 164 in Plan B). src/field/work-orders.js calls
// afterWorkOrder / afterWorkOrderRemoved inside its own transaction, the way src/journey-sync.js is called from job
// moves. A repair follows its work order: draft or declined → accepted (it still needs a crew); dispatched, viewed, accepted,
// in progress → scheduled; done → done; canceled → declined. A removed work order sends its repair back to proposed.
// A request follows its live repairs (declined ones do not count): all done → done; any scheduled or done →
// in_progress; else accepted. A request that reaches done gets ONE draft invoice after the commit (ensureInvoice):
// from the signed proposal when it has one, else an empty draft on the job for staff to fill. Nothing is sent.
import { one, q, withAdvisoryLock } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import { WO_OPEN_STATUSES } from '../field/roofr-work-order-lifecycle.js';
import { logMove } from './moves.js';

export const ITEM_OF_WO = {
  ...Object.fromEntries(WO_OPEN_STATUSES.map(status => [status, status === 'draft' ? 'accepted' : 'scheduled'])),
  declined: 'accepted', done: 'done', canceled: 'declined',
};
const reader = { run: q };

export async function rollup(db, scope, requestId, moveId) {
  const r = await db.get('SELECT * FROM concierge_requests WHERE id=? FOR UPDATE', [requestId]);
  if (!r) return null;
  if (!['accepted', 'in_progress'].includes(r.status)) return r.status; // new/reviewed wait for Accept; done/cancelled stay
  const rows = await db.all("SELECT status FROM concierge_request_items WHERE request_id=? AND status<>'declined'", [requestId]);
  let next = 'accepted';
  if (rows.length && rows.every((x) => x.status === 'done')) next = 'done';
  else if (rows.some((x) => x.status === 'scheduled' || x.status === 'done')) next = 'in_progress';
  if (next === r.status) return next;
  await db.run(`UPDATE concierge_requests SET status=?, ${next === 'done' ? 'done_at=CURRENT_TIMESTAMP(3), ' : ''}updated_at=CURRENT_TIMESTAMP(3) WHERE id=?`, [next, r.id]);
  await logMove(db, moveId, scope, 'request', `Request "${r.title}": ${r.status.replace('_', ' ')} → ${next.replace('_', ' ')}.`);
  if (next === 'done' && typeof db.after === 'function') {
    // After commit, as the system (no login): a sub crew or a role without money may finish the last repair.
    const sys = { workspaceId: Number(r.workspace_id), projectId: Number(r.project_id), userId: null };
    db.after(() => ensureInvoice(sys, r.id));
  }
  return next;
}

export async function afterWorkOrder(db, scope, wo, status) {
  const item = await db.get('SELECT i.*, r.move_id FROM concierge_request_items i JOIN concierge_requests r ON r.id=i.request_id WHERE i.work_order_id=? AND r.workspace_id=? AND r.project_id=? FOR UPDATE', [wo.id, scope.workspaceId, scope.projectId]);
  if (!item) return null;
  const next = ITEM_OF_WO[status];
  if (!next || next === item.status) return { item_id: Number(item.id), status: item.status, request_status: null };
  await db.run(`UPDATE concierge_request_items SET status=?, ${next === 'declined' ? "route='declined', " : ''}updated_at=CURRENT_TIMESTAMP(3) WHERE id=?`, [next, item.id]);
  await logMove(db, item.move_id, scope, 'work_order', `Repair "${String(item.text).slice(0, 120)}": ${item.status} → ${next}.`);
  return { item_id: Number(item.id), status: next, request_status: await rollup(db, scope, item.request_id, item.move_id) };
}

export async function afterWorkOrderRemoved(db, scope, wo) {
  const item = await db.get('SELECT i.id, i.text, i.request_id, r.move_id FROM concierge_request_items i JOIN concierge_requests r ON r.id=i.request_id WHERE i.work_order_id=? AND r.workspace_id=? AND r.project_id=? FOR UPDATE', [wo.id, scope.workspaceId, scope.projectId]);
  if (!item) return null;
  await db.run("UPDATE concierge_request_items SET status='proposed', route=NULL, work_order_id=NULL, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [item.id]);
  await logMove(db, item.move_id, scope, 'work_order', `Work order removed; repair "${String(item.text).slice(0, 120)}" waits for a crew again.`);
  return { item_id: Number(item.id), request_status: await rollup(db, scope, item.request_id, item.move_id) };
}

// One draft invoice per done request. The advisory lock serialises two callers (the after-commit hook and a "Make the
// draft invoice" click); the second finds invoice_document_id set and returns it.
export async function ensureInvoice(scope, requestId) {
  const id = idOf(requestId, 'Request');
  const got = await withAdvisoryLock(`concierge-invoice:${id}`, async () => {
    const r = await one('SELECT * FROM concierge_requests WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    if (!r) fail(404, 'Request not found');
    if (r.invoice_document_id) return { id: Number(r.invoice_document_id), existed: true, from_proposal: false };
    if (r.status !== 'done') fail(409, 'The invoice is made when every repair on the request is done.');
    const move = await one('SELECT id, job_id, provider_contact_id FROM concierge_moves WHERE id=?', [r.move_id]);
    const payments = await import('../crm/payments.js');
    const prop = r.proposal_id ? await one('SELECT id, status FROM field_proposals WHERE id=? AND workspace_id=? AND project_id=?', [r.proposal_id, scope.workspaceId, scope.projectId]) : null;
    const signed = !!prop && prop.status === 'signed';
    const made = signed
      ? await payments.invoiceFromProposal(scope, { proposal_id: prop.id })
      : await payments.createDocument(scope, { kind: 'invoice', contact_id: move.provider_contact_id, field_job_id: move.job_id, title: `Concierge: ${r.title}`.slice(0, 160) });
    await q('UPDATE concierge_requests SET invoice_document_id=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND invoice_document_id IS NULL', [made.id, r.id]);
    await logMove(reader, move.id, scope, 'invoice', `Draft invoice ready for request "${r.title}"${signed ? ' (from the signed proposal)' : ''}. Staff issue it; nothing is sent.`);
    return { id: Number(made.id), existed: false, from_proposal: signed };
  });
  if (!got.acquired) fail(409, 'Another invoice for this request is being made. Reload in a moment.');
  return got.value;
}
