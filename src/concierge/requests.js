// src/concierge/requests.js — Concierge Plan A (2026-10-07): requests on a move, and the one Field job they become.
// Spec Flows 2 and 4. A request is filed by either side (the client's portal is Plan B) and belongs to the provider
// project. The first accepted request makes the move's job through createJob (src/field/store.js:252): Type
// "Concierge", the provider contact, the deal Refer made. A deal that already has a job (moved to Won by hand) lends
// that job instead. Later requests go on the same job, so a callback's cost lands on the same Job Profit row.
import { q, one } from '../db.js';
import { fail, str, idOf, tx } from '../crm/store.js';
import { createJob, retryTx } from '../field/store.js';
import { CONCIERGE_TYPE } from '../field/sheet-lists.js';
import { lockMove, logMove, sideOf, reqRow, itemRow, moveRow, listMoves } from './moves.js';

export const KINDS = ['single', 'multi', 'inspection']; // 'warranty' is a column value Plan B writes (migration 164)
export const REQUEST_STATUSES = ['new', 'reviewed', 'accepted', 'in_progress', 'done', 'cancelled'];
export const OPEN_REQUEST = ['new', 'reviewed', 'accepted', 'in_progress'];
export const URGENCIES = ['normal', 'emergency'];
const MAX_LINES = 50;

function linesOf(v) {
  const lines = [].concat(v ?? []).flatMap((x) => String(x).split(/\r?\n/)).map((s) => s.trim()).filter(Boolean);
  if (lines.length > MAX_LINES) fail(400, `At most ${MAX_LINES} repairs per request`);
  return lines.map((s, i) => str(s, { max: 500, label: `Line ${i + 1}` }));
}

export async function fileRequest(scope, input) {
  const kind = String(input.kind ?? '').trim().toLowerCase();
  if (kind === 'warranty') fail(400, 'Warranty requests open from the client portal inside the warranty window (Concierge Plan B).');
  if (!KINDS.includes(kind)) fail(400, `Kind must be one of: ${KINDS.join(', ')}`);
  const title = str(input.title, { max: 160, min: 1, label: 'Title' });
  const description = str(input.description, { max: 5000, label: 'Details' });
  const urgency = String(input.urgency || 'normal').trim().toLowerCase();
  if (!URGENCIES.includes(urgency)) fail(400, 'Urgency is normal or emergency');
  const lines = kind === 'multi' ? linesOf(input.items) : [];
  if (kind === 'multi' && !lines.length) fail(400, 'List at least one repair, one per line.');
  return tx(async (db) => {
    const { move, side } = await lockMove(db, scope, input.move_id);
    if (move.status !== 'open') fail(409, `This move is ${move.status}.`);
    let documentId = null;
    if (kind === 'inspection') {
      if (side !== 'provider') fail(400, 'An inspection request carries the report. Until the client portal ships, the business doing the work files it with the uploaded report.');
      if (input.document_id == null || input.document_id === '') fail(400, 'An inspection request needs the inspection report: upload it under Documents, then pick it here.');
      documentId = idOf(input.document_id, 'Inspection report');
      const doc = await db.get('SELECT id FROM field_documents WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [documentId, move.to_workspace_id, move.to_project_id]);
      if (!doc) fail(404, 'Inspection report not found in this business\'s documents');
    }
    const r = await db.run('INSERT INTO concierge_requests (move_id, workspace_id, project_id, kind, title, description, urgency, document_id, status, submitted_by, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [move.id, move.to_workspace_id, move.to_project_id, kind, title, description, urgency, documentId, 'new', side, scope.userId ?? null]);
    const texts = kind === 'single' ? [title] : lines;
    for (const [i, t] of texts.entries()) await db.run("INSERT INTO concierge_request_items (request_id, seq, text, source, status) VALUES (?,?,?,'typed','proposed')", [r.insertId, i + 1, t]);
    await logMove(db, move.id, scope, 'request', `${side === 'provider' ? 'The business doing the work' : 'The referrer'} filed a ${kind} request "${title}"${urgency === 'emergency' ? ' (emergency)' : ''}.`);
    return { id: Number(r.insertId), move_id: Number(move.id), items: texts.length };
  });
}

// Provider side only. The move is locked first, then the request: every writer takes them in that order.
export async function lockRequest(db, scope, id) {
  const rid = idOf(id, 'Request');
  const pre = await db.get('SELECT move_id FROM concierge_requests WHERE id=? AND workspace_id=? AND project_id=?', [rid, scope.workspaceId, scope.projectId]);
  if (!pre) fail(404, 'Request not found');
  const { move } = await lockMove(db, scope, pre.move_id, ['provider']);
  const request = await db.get('SELECT * FROM concierge_requests WHERE id=? FOR UPDATE', [rid]);
  return { move, request };
}

// The move's one job in the provider project (scope). Returns its id; sets concierge_moves.job_id when it makes or
// adopts one. A trashed or archived job stays the move's job: routing a repair onto it answers lockJob's 409.
export async function ensureJob(db, scope, move) {
  if (move.job_id) return Number(move.job_id);
  let dealId = move.provider_opportunity_id ? Number(move.provider_opportunity_id) : null;
  if (dealId && !(await db.get('SELECT id FROM crm_opportunities WHERE id=? AND workspace_id=? AND project_id=?', [dealId, scope.workspaceId, scope.projectId]))) dealId = null; // deleted: the job makes its own deal
  if (dealId) {
    const has = await db.get('SELECT id, job_code FROM field_jobs WHERE project_id=? AND opportunity_id=? ORDER BY id LIMIT 1', [scope.projectId, dealId]);
    if (has) {
      await db.run('UPDATE concierge_moves SET job_id=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND job_id IS NULL', [has.id, move.id]);
      await logMove(db, move.id, scope, 'request', `Linked to job ${has.job_code}, which the deal already had.`);
      return Number(has.id);
    }
  }
  const job = await createJob(db, scope, {
    contact_id: move.provider_contact_id, opportunity_id: dealId ?? undefined, type: CONCIERGE_TYPE, address: move.address,
    description: `Concierge move #${move.id}: ${move.address}${move.city ? `, ${move.city}` : ''}. Referred by ${move.cobrand_name || 'a partner'}.`,
    said: `New Concierge job for move #${move.id}`,
  });
  await db.run('UPDATE concierge_moves SET job_id=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND job_id IS NULL', [job.id, move.id]);
  await logMove(db, move.id, scope, 'request', `Job ${job.job_code} opened for this move.`);
  return Number(job.id);
}

export async function acceptRequest(scope, input) {
  return retryTx(async (db) => {
    const { move, request } = await lockRequest(db, scope, input.request_id);
    if (!['new', 'reviewed'].includes(request.status)) fail(409, `This request is ${request.status}.`);
    if (move.status !== 'open') fail(409, `This move is ${move.status}.`);
    const jobId = await ensureJob(db, scope, move);
    await db.run("UPDATE concierge_requests SET status='accepted', accepted_at=CURRENT_TIMESTAMP(3), updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [request.id]);
    await logMove(db, move.id, scope, 'request', `Request "${request.title}" accepted.`);
    return { id: Number(request.id), job_id: jobId };
  });
}

export async function declineRequest(scope, input) {
  const reason = str(input.reason, { max: 300, label: 'Reason' });
  return tx(async (db) => {
    const { move, request } = await lockRequest(db, scope, input.request_id);
    if (!['new', 'reviewed'].includes(request.status)) fail(409, `This request is ${request.status}.`);
    await db.run("UPDATE concierge_requests SET status='cancelled', updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [request.id]);
    await db.run("UPDATE concierge_request_items SET status='declined', route='declined', updated_at=CURRENT_TIMESTAMP(3) WHERE request_id=? AND status='proposed'", [request.id]);
    await logMove(db, move.id, scope, 'request', `Request "${request.title}" declined${reason ? `: ${reason}` : ''}.`);
    return { id: Number(request.id), status: 'cancelled' };
  });
}

export async function readRequest(scope, id) {
  const r = await one('SELECT * FROM concierge_requests WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Request'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Request not found');
  const m = await one('SELECT * FROM concierge_moves WHERE id=?', [r.move_id]);
  if ((await sideOf(scope, m)) !== 'provider') fail(404, 'Request not found');
  const items = await q('SELECT * FROM concierge_request_items WHERE request_id=? ORDER BY seq, id', [r.id]);
  return { request: reqRow(r), move: moveRow(m), items: items.map(itemRow) };
}

// The provider's requests on the moves it can see (listMoves applies jobs.view and assigned-only).
export async function listRequests(scope, { status = 'open' } = {}) {
  const { received } = await listMoves(scope, { status: 'all' });
  if (!received.length) return [];
  let st = null;
  if (status === 'open' || !status) st = OPEN_REQUEST;
  else if (status !== 'all') {
    const s = String(status).trim().toLowerCase();
    if (!REQUEST_STATUSES.includes(s)) fail(400, `Status must be one of: open, all, ${REQUEST_STATUSES.join(', ')}`);
    st = [s];
  }
  const rows = await q(`SELECT r.*, m.address FROM concierge_requests r JOIN concierge_moves m ON m.id=r.move_id WHERE r.move_id IN (?)${st ? ' AND r.status IN (?)' : ''} ORDER BY r.urgency='emergency' DESC, r.id DESC LIMIT 500`,
    [received.map((m) => m.id), ...(st ? [st] : [])]);
  return rows.map((r) => ({ ...reqRow(r), address: r.address }));
}
