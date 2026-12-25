// src/tools/concierge.js — Concierge Plan A pages (/concierge/<slug>). Spec: docs/superpowers/specs/2026-10-07-
// concierge-app-design.md "Routes and screens" (Plan A rows). Every page runs through src/app.js toolPage, whose
// program-P1 gate answers a workspace without the concierge app with the locked page (403) or 403 JSON before a
// handler runs; REST and MCP pass the same gate in src/api/tools.js runTool. Writes are POSTs with an `action`, like the
// Field pages: the workspace role must allow write (src/security.js), and the provider's actions also need their field
// permission (jobs.edit; money.edit to price or invoice). Nothing here sends anything to anyone.
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import * as team from '../field/team.js';
import { listCrews } from '../field/work-orders.js';
import { listProposalTemplates } from '../field/templates.js';
import * as moves from '../concierge/moves.js';
import * as requests from '../concierge/requests.js';
import * as items from '../concierge/items.js';
import * as pricing from '../concierge/pricing.js';
import * as sync from '../concierge/sync.js';

const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const src = () => ({ name: 'RankHub Concierge (own records)', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Create a project first. A move goes from one business (project) to another.', source: src() });
const DONE = {
  refer: 'Move referred.', stage: 'Stage saved.', dates: 'Dates saved.', cancel: 'Move cancelled.', escalate: 'Escalation saved.', assign: 'Assignee saved.',
  'file-request': 'Request filed.', 'accept-request': 'Request accepted. The job is on the Job Board.', 'decline-request': 'Request declined.',
  'add-item': 'Repair added.', 'set-item': 'Repair saved.', 'accept-item': 'Repair accepted; a draft work order is on the job.', 'decline-item': 'Repair declined.',
  price: 'Priced into the proposal.', 'make-invoice': 'The draft invoice is on Invoices & Estimates.',
};

async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try { return { action, result: await fn(req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}
function finish(vm, done, back) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) { vm.result = done.result; vm.flash = DONE[done.action] || 'Saved.'; if (back) vm.redirect = typeof back === 'function' ? back(done.result, done.action) : back; }
  return vm;
}
const g = (permission, fn, what) => team.guard(permission, fn, what);
const failed = (e) => ({ state: 'error', statusCode: e.statusCode, message: e.message, source: src() });
const param = (ctx, ...keys) => { for (const k of keys) { const v = ctx.req.query?.[k]; if (v != null && v !== '') return v; } return null; };

registerTool('concierge/home', async (ctx) => {
  if (!ctx.project) return noProject();
  const s = scopeOf(ctx);
  const data = await moves.homeData(s);
  const provider = await team.can(s, 'jobs.view');
  const kpis = provider ? [{ label: 'Moves received', value: data.received.length }, { label: 'New requests', value: data.new_requests.length }, { label: 'Repairs to route', value: data.unrouted }] : [];
  kpis.push({ label: 'Moves referred', value: data.referred.length });
  return { state: 'ok', view: 'concierge-home', kpis, source: src(), extra: { ...data, provider } };
}, { cost: 'local' });

registerTool('concierge/moves', async (ctx) => {
  if (!ctx.project) return noProject();
  const s = scopeOf(ctx); const pid = ctx.project.id;
  let data;
  try { data = await moves.listMoves(s, { status: String(param(ctx, 'status') || 'open'), stage: String(param(ctx, 'stage') || '') }); }
  catch (e) { if (e.crm) return failed(e); throw e; }
  const cols = [{ key: 'address', label: 'Address', link: 'href' }, { key: 'city', label: 'City' }, { key: 'stage_label', label: 'Stage' }, { key: 'status', label: 'Status' }, { key: 'closing_date', label: 'Closing' }, { key: 'possession_date', label: 'Possession' }, { key: 'other', label: 'With' }];
  const rowsOf = (list, other) => list.map((m) => ({ href: `/concierge/move?project=${pid}&id=${m.id}`, address: m.address, city: m.city, stage_label: m.stage_label, status: m.status, closing_date: m.closing_date, possession_date: m.possession_date, other: m[other] }));
  return {
    state: 'ok', source: src(), extra: data,
    tables: [
      { title: 'Referred to this business', columns: cols, rows: rowsOf(data.received, 'from_name') },
      { title: 'Referred by this business', columns: cols, rows: rowsOf(data.referred, 'to_name') },
    ],
  };
}, { cost: 'local' });

registerTool('concierge/refer', async (ctx) => {
  if (!ctx.project) return noProject();
  const done = await perform(ctx, { refer: (b, s) => moves.referMove(s, b) });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const vm = { state: 'ok', view: 'concierge-refer', source: src(), extra: await moves.referForm(s, { contact_id: param(ctx, 'contact_id'), opportunity_id: param(ctx, 'opportunity_id') }) };
  return finish(vm, done, (r) => `/concierge/move?project=${pid}&id=${r.id}&saved=refer`);
}, { cost: 'local' });

registerTool('concierge/move', async (ctx) => {
  if (!ctx.project) return noProject();
  const done = await perform(ctx, {
    stage: g('jobs.edit', (b, s) => moves.setStage(s, b)),
    dates: (b, s) => moves.setDates(s, b),
    cancel: (b, s) => moves.cancelMove(s, b),
    escalate: (b, s) => moves.escalate(s, b),
    assign: g('jobs.edit', (b, s) => moves.assign(s, b)),
    'file-request': (b, s) => requests.fileRequest(s, b),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const id = param(ctx, 'id', 'move_id');
  if (!id) return finish({ state: 'empty', message: 'Open a move from Concierge Home or Moves.', source: src() }, done);
  let view;
  try { view = await moves.readMove(s, id); }
  catch (e) { if (e.crm) return failed(e); throw e; }
  const extra = { ...view, stages: moves.STAGES.map((k) => ({ key: k, label: moves.STAGE_LABELS[k] })), date_labels: moves.DATE_LABELS };
  if (view.side === 'provider') {
    extra.perms = await team.permFlags(s);
    extra.members = await q('SELECT id, name, email FROM users WHERE workspace_id=? AND deactivated_at IS NULL ORDER BY name, id LIMIT 200', [s.workspaceId]);
    extra.documents = await q('SELECT id, name FROM field_documents WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 100', [s.workspaceId, s.projectId]);
  }
  return finish({ state: 'ok', view: 'concierge-move', source: src(), extra }, done, (r, action) => `/concierge/move?project=${pid}&id=${view.move.id}&saved=${action}`);
}, { cost: 'local' });

registerTool('concierge/requests', async (ctx) => {
  if (!ctx.project) return noProject();
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.jobs_view) return { ...team.denied('jobs.view', 'Concierge requests'), source: src() };
  let rows;
  try { rows = await requests.listRequests(s, { status: String(param(ctx, 'status') || 'open') }); }
  catch (e) { if (e.crm) return failed(e); throw e; }
  return {
    state: 'ok', source: src(), extra: { rows },
    tables: [{ title: 'Requests', columns: [{ key: 'title', label: 'Request', link: 'href' }, { key: 'kind', label: 'Kind' }, { key: 'urgency', label: 'Urgency' }, { key: 'status', label: 'Status' }, { key: 'address', label: 'Move' }, { key: 'created_at', label: 'Filed', kind: 'date' }],
      rows: rows.map((r) => ({ ...r, href: `/concierge/request?project=${pid}&id=${r.id}` })) }],
  };
}, { cost: 'local' });

registerTool('concierge/request', async (ctx) => {
  if (!ctx.project) return noProject();
  const done = await perform(ctx, {
    'accept-request': g('jobs.edit', (b, s) => requests.acceptRequest(s, b)),
    'decline-request': g('jobs.edit', (b, s) => requests.declineRequest(s, b)),
    'add-item': g('jobs.edit', (b, s) => items.addItem(s, b)),
    'set-item': g('jobs.edit', (b, s) => items.setItem(s, b)),
    'accept-item': g('jobs.edit', (b, s) => items.acceptItem(s, b)),
    'decline-item': g('jobs.edit', (b, s) => items.declineItem(s, b)),
    price: g('money.edit', (b, s) => pricing.priceRequest(s, b), 'Pricing a request'),
    'make-invoice': g('money.edit', (b, s) => sync.ensureInvoice(s, b.request_id), 'Making the invoice'),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.jobs_view) return finish({ ...team.denied('jobs.view', 'Concierge requests'), source: src() }, done);
  const id = param(ctx, 'id', 'request_id');
  if (!id) return finish({ state: 'empty', message: 'Open a request from Requests or from its move.', source: src() }, done);
  let view;
  try { view = await requests.readRequest(s, id); }
  catch (e) { if (e.crm) return failed(e); throw e; }
  const extra = {
    ...view, perms, trades: items.TRADES, crews: await listCrews(s),
    catalog: await q('SELECT id, name, unit FROM field_catalog WHERE workspace_id=? AND project_id=? AND active=1 ORDER BY name, id LIMIT 500', [s.workspaceId, s.projectId]),
  };
  if (perms.money_view) {
    extra.templates = await listProposalTemplates(s);
    extra.proposal = view.request.proposal_id ? await one('SELECT p.id, p.status, d.number FROM field_proposals p JOIN crm_documents d ON d.id=p.document_id WHERE p.id=? AND p.workspace_id=?', [view.request.proposal_id, s.workspaceId]) : null;
    extra.invoice = view.request.invoice_document_id ? await one('SELECT id, number, status FROM crm_documents WHERE id=? AND workspace_id=?', [view.request.invoice_document_id, s.workspaceId]) : null;
  } else extra.request = { ...view.request, proposal_id: null, invoice_document_id: null };
  return finish({ state: 'ok', view: 'concierge-request', source: src(), extra }, done, (r, action) => `/concierge/request?project=${pid}&id=${view.request.id}&saved=${action}`);
}, { cost: 'local' });
