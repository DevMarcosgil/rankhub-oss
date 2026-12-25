// src/concierge/pricing.js — Concierge Plan A (2026-10-07): a request's catalog repairs price into ONE proposal (spec
// Flow 4) through the proposals module's own insert (src/field/proposals.js insertProposal). Only repairs that name a
// catalog item are priced (the proposal-AI rule, src/field/proposal-ai.js:6-7); the rest stay unpriced work-order
// lines. The chosen template's Good option supplies the pricing (margin or markup and its rate) and the texts; the
// lines are the repairs, quantity = the repair's qty. Pricing again rebuilds the same proposal while it is a draft;
// a sent proposal is frozen like every proposal. Money stays in field_proposals: the move log never carries it.
import { q } from '../db.js';
import { tx, fail, idOf } from '../crm/store.js';
import { readProposalTemplate } from '../field/templates.js';
import { catalogById } from '../field/catalog.js';
import { buildOption, optionTotals, summary, ownedJob, lockProposal, defaultTaxBp, insertProposal } from '../field/proposals.js';
import { lockRequest } from './requests.js';
import { logMove } from './moves.js';

const PRICED_SQL = "SELECT i.id, i.catalog_id, i.qty FROM concierge_request_items i JOIN concierge_requests r ON r.id=i.request_id WHERE i.request_id=? AND r.workspace_id=? AND r.project_id=? AND i.catalog_id IS NOT NULL AND i.status<>'declined' ORDER BY i.seq, i.id";

export async function priceRequest(scope, input) {
  const requestId = idOf(input.request_id, 'Request');
  const template = await readProposalTemplate(scope, idOf(input.template_id, 'Template'));
  if (!Number(template.active)) fail(404, 'Template not found');
  const pre = await q(PRICED_SQL, [requestId, scope.workspaceId, scope.projectId]);
  if (!pre.length) {
    const own = await q('SELECT id FROM concierge_requests WHERE id=? AND workspace_id=? AND project_id=?', [requestId, scope.workspaceId, scope.projectId]);
    if (!own.length) fail(404, 'Request not found'); // a foreign or unknown request answers 404, not "nothing to price"
    fail(400, 'No repair on this request names a catalog item, so there is nothing to price. Unpriced repairs stay on their work orders.');
  }
  const itemsById = await catalogById(scope, pre.map((p) => p.catalog_id));
  const priced = { ...template, items: pre.map((p, i) => ({ id: i + 1, option: 'good', catalog_id: Number(p.catalog_id), qty_override: Number(p.qty), sort: i + 1 })) };
  const built = buildOption(priced, 'good', {}, itemsById);
  if (!built) fail(400, 'Nothing to price on this request');
  return tx(async (db) => {
    const { move, request } = await lockRequest(db, scope, requestId);
    if (!['accepted', 'in_progress', 'done'].includes(request.status) || !move.job_id) fail(409, 'Accept the request first: the proposal goes on its job.');
    const now = await db.all(PRICED_SQL, [request.id, scope.workspaceId, scope.projectId]);
    if (now.length !== pre.length || now.some((r, i) => Number(r.id) !== Number(pre[i].id) || Number(r.qty) !== Number(pre[i].qty))) fail(409, 'The repairs changed while pricing. Try again.');
    if (request.proposal_id) {
      const p = await lockProposal(db, scope, request.proposal_id);
      if (p.status !== 'draft') fail(409, `Proposal #${p.id} was sent, so it is frozen. Make a change order on it, or price a new request.`);
      const option = optionTotals(built, { tax_rate_bp: Number(p.tax_rate_bp) || 0, discount_cents: Number(p.discount_cents) || 0, discount_pct: p.discount_pct == null ? null : Number(p.discount_pct) });
      await db.run('UPDATE field_proposals SET options=?, revision=revision+1 WHERE id=?', [JSON.stringify([option]), p.id]);
      await logMove(db, move.id, scope, 'request', `Request "${request.title}" priced again (proposal #${p.id}).`);
      return { proposal_id: Number(p.id), repriced: true, option: summary(option) };
    }
    const option = optionTotals(built, { tax_rate_bp: await defaultTaxBp(db, scope) });
    const job = await ownedJob(db, scope, move.job_id, true);
    const made = await insertProposal(db, scope, job, { template, options: [option], taxBp: option.tax_rate_bp, title: `Concierge: ${request.title} - ${job.job_code}` });
    await db.run('UPDATE concierge_requests SET proposal_id=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [made.id, request.id]);
    await logMove(db, move.id, scope, 'request', `Request "${request.title}" priced (proposal #${made.id}).`);
    return { proposal_id: Number(made.id), document_id: Number(made.document_id), repriced: false, option: summary(option) };
  });
}
