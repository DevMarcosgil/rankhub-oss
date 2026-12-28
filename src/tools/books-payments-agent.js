// src/tools/books-payments-agent.js — G-25 Payments Agent page (flag PAYMENTS_AGENT).
// Loaded ONLY while PAYMENTS_AGENT=1 (src/tools/index.js), so flag off = no tool in the
// catalog and no surface in either shell. Both shells render this same shared tool view,
// like the rest of Books. The page is an owner approval queue: Run the agent (proposals
// only), Approve (materializes a DRAFT only) or Dismiss. There is no send action here —
// sending an invoice or a chase message stays the owner's own tap in Sales / Reminders.
import { registerTool } from './registry.js';
import * as charts from '../books/charts.js';
import { perform } from './books.js';
import { payGate } from './books-payables.js';
import { noBook } from './books-planning.js';
import * as agent from '../books/payments-agent.js';

const $ = (c) => `$${charts.dollars(c)}`;
const KIND_LABEL = { invoice_draft: 'Draft invoice', chase_draft: 'Chase draft', bill_po_match: 'Bill ↔ PO match' };

registerTool('books/payments-agent', async (ctx) => {
  const g = await payGate(ctx, 'Payments Agent');
  if (g.vm) return g.vm;
  const { s, perms } = g;
  if (!(await charts.settingsRow(s))) return noBook(s.projectId);
  const back = `/books/payments-agent?project=${s.projectId}`;
  const outcome = await perform(ctx, perms, {
    run: { perm: 'books.edit', run: () => agent.runPaymentsAgentPass(s), done: 'Agent pass done: new proposals are in the queue below. Nothing was sent and no money moved.' },
    approve: { perm: 'books.edit', run: (b) => agent.decideProposal(s, { id: b.id, decision: 'approved' }), done: 'Approved. Only a draft was created — review and send it yourself when you are ready.' },
    dismiss: { perm: 'books.edit', run: (b) => agent.decideProposal(s, { id: b.id, decision: 'dismissed' }), done: 'Dismissed.' },
  }, back);
  const rows = await agent.listProposals(s, { status: 'proposed' });
  const decided = await agent.listProposals(s, { status: '' }).then((all) => all.filter((r) => r.status !== 'proposed').slice(0, 20));
  const summary = await agent.agentSummary(s);
  return {
    state: 'ok', view: 'books-qbo', head: { title: 'Payments Agent', tabs: [], actions: [] }, ...outcome,
    kpis: [
      { label: 'Proposals waiting', value: summary.proposed },
      { label: 'Proposed amount', value: $(summary.proposed_cents) },
      { label: 'Draft invoices', value: summary.by_kind.invoice_draft?.proposed || 0 },
      { label: 'Chase drafts', value: summary.by_kind.chase_draft?.proposed || 0 },
      { label: 'Bill ↔ PO matches', value: summary.by_kind.bill_po_match?.proposed || 0 },
    ],
    tables: [
      { title: 'Approval queue (proposals only — nothing here sends or moves money)', columns: [{ key: 'id', label: '#' }, { key: 'kind', label: 'Kind' }, { key: 'party', label: 'Party' }, { key: 'amount', label: 'Amount $', align: 'right' }, { key: 'detail', label: 'Detail' }],
        rows: rows.map((r) => ({ id: r.id, kind: KIND_LABEL[r.kind] || r.kind, party: r.party, amount: charts.dollars(r.amount_cents),
          detail: r.kind === 'chase_draft' ? (r.payload?.draft_text || '') : r.kind === 'bill_po_match' ? `PO #${r.payload?.po_id} · score ${r.payload?.score} · ${(r.payload?.reasons || []).join('; ')}` : `${(r.payload?.lines || []).length} line(s) · ${r.payload?.source || ''}` })) },
      { title: 'Recently decided', columns: [{ key: 'id', label: '#' }, { key: 'kind', label: 'Kind' }, { key: 'party', label: 'Party' }, { key: 'amount', label: 'Amount $', align: 'right' }, { key: 'status', label: 'Status' }, { key: 'result', label: 'Result' }],
        rows: decided.map((r) => ({ id: r.id, kind: KIND_LABEL[r.kind] || r.kind, party: r.party, amount: charts.dollars(r.amount_cents), status: r.status, result: r.result?.document_id ? `draft invoice #${r.result.document_id} (draft)` : r.result?.dunning_id ? `dunning draft #${r.result.dunning_id}` : r.result?.recorded_only ? 'match recorded' : '' })) },
    ],
    extra: { perms, pid: s.projectId, note: 'The Payments Agent only proposes. Approving a draft invoice creates a DRAFT in Sales (never issued, never sent); approving a chase queues a DRAFT reminder in Books > Reminders (never sent); approving a match only records the suggestion. Sending and paying stay your taps, always.', forms: [
      { action: 'run', title: 'Run the Payments Agent now', fields: [] },
      { action: 'approve', title: 'Approve a proposal (creates a draft only)', fields: [{ name: 'id', label: 'Proposal id', required: 1 }] },
      { action: 'dismiss', title: 'Dismiss a proposal', fields: [{ name: 'id', label: 'Proposal id', required: 1 }] },
    ], list_ids: rows.map((r) => `#${r.id} ${KIND_LABEL[r.kind] || r.kind} ${r.party} (${r.status})`) },
  };
}, { cost: 'local' });
