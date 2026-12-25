// src/tools/field-pm-listing.js — Property Management RF7 pages /pm/listing-prep, /pm/showings and /pm/keys (spec
// docs/superpowers/specs/2026-10-07-realty-field-property-management-design.md, routes 13-15). Every page runs through
// src/app.js toolPage, whose program-P1 gate answers a workspace without the Property Management app (pm) with the locked
// page (403) before a handler runs; the BUG-002 job gate and the Field money net apply (ia.js JOB_ENGINE_TOOLKITS). Reads
// need properties.view; writes are POSTs with an `action` and need properties.edit, plus jobs.edit to start listing prep,
// change its list date or check a step off. The listed-properties restriction is enforced in the stores. No amount is
// shown anywhere. No lockbox or door code is stored or asked for. Nothing is sent to anyone.
import crypto from 'node:crypto';
import { registerTool } from './registry.js';
import { q } from '../db.js';
import * as team from '../field/team.js';
import { contactsOf } from '../pm/contacts.js';
import * as pm from '../pm/properties.js';
import * as lp from '../pm/listing-prep.js';
import * as sh from '../pm/showings.js';
import * as sc from '../pm/seller-card.js';
import * as ka from '../pm/assets.js';
import * as cal from '../crm/calendar.js';
import { config } from '../config.js';

const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const src = () => ({ name: 'RankHub listing records (own data)', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Create a project first. Listings belong to a project (one per brand or business).', source: src() });
const DONE = {
  start: 'Listing prep started. The punch list is dated back from the list date.', 'list-date': 'List date saved. The punch list moved with it.',
  disposition: 'Finding triaged.', 'item-done': 'Saved.', request: 'Showing booked. It waits on the seller; nothing was sent.',
  answer: "Seller's answer recorded.", status: 'Showing updated.', feedback: 'Feedback recorded.',
  'seller-link': "Seller's showing card ready. Copy the link below; it is not sent.", 'seller-link-off': "Seller's showing card turned off.",
  add: 'Added to the inventory.', move: 'Move recorded.',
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
const post = (href, body, label) => ({ label, href, method: 'post', body });

const usersOf = (s) => q('SELECT id, name, email FROM users WHERE workspace_id=? AND deactivated_at IS NULL ORDER BY name, id LIMIT 200', [s.workspaceId]);
const templatesOf = (s) => q('SELECT id, name FROM field_checklist_templates WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY name, id LIMIT 200', [s.workspaceId, s.projectId]);

// ---------- route 13: listing prep ----------
registerTool('pm/listing-prep', async (ctx) => {
  if (!ctx.project) return noProject();
  const both = (fn, what) => g('properties.edit', g('jobs.edit', fn, what), what);
  const done = await perform(ctx, {
    start: both((b, s) => lp.startListingPrep(s, b), 'Starting listing prep'),
    'list-date': both((b, s) => lp.setListDate(s, b), 'Changing the list date'),
    disposition: g('properties.edit', (b, s) => lp.setDisposition(s, b), 'Triaging a finding'),
    'item-done': g('jobs.edit', (b, s) => lp.setPrepItemDone(s, b), 'Checking off a step'),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return finish({ ...team.denied('properties.view', 'Listing prep'), source: src() }, done);
  const jobs = await lp.listPrepJobs(s);
  const jobId = param(ctx, 'job', 'job_id');
  let list = null;
  if (jobId) { try { list = await lp.punchList(s, jobId); } catch (e) { if (e.crm) return finish(failed(e), done); throw e; } }
  const here = `/pm/listing-prep?project=${pid}`;
  const tables = [{
    title: 'Listings in prep',
    columns: [{ key: 'job', label: 'Job', link: 'href' }, { key: 'property', label: 'Property' }, { key: 'list_on', label: 'List date' }, { key: 'progress', label: 'Done' }, { key: 'overdue', label: 'Overdue', align: 'right', kind: 'int' }, { key: 'due_soon', label: 'Due this week', align: 'right', kind: 'int' }],
    rows: jobs.map((j) => ({ href: `${here}&job=${j.id}`, job: j.job_code, property: j.property_name, list_on: j.list_on || 'not set', progress: `${j.done}/${j.total}`, overdue: j.overdue, due_soon: j.due_soon })),
    note: jobs.length ? undefined : 'No listing prep yet. Start one below on a property with its target list date.',
  }];
  if (list) {
    tables.push({
      title: 'Punch list',
      columns: [{ key: 'item', label: 'Step' }, { key: 'checklist', label: 'Checklist' }, { key: 'due', label: 'Due' }, { key: 'state', label: 'State' }, { key: 'disposition', label: 'Finding' }, { key: 'actions', label: '', kind: 'actions' }],
      rows: list.items.map((i) => ({ item: i.text, checklist: i.checklist_name, due: i.due_on || '', state: i.state_label, disposition: i.disposition_label,
        actions: perms.jobs_edit ? [post(here, { action: 'item-done', job: list.job.id, item_id: i.id, done: i.done ? '0' : '1' }, i.done ? 'Undo' : 'Done')] : [] })),
      note: list.items.length ? undefined : 'No checklist on this job yet. Add the Listing prep template from the job page.',
    });
    tables.push({
      title: 'Findings',
      columns: [{ key: 'disposition', label: 'Disposition' }, { key: 'item', label: 'Finding' }, { key: 'due', label: 'Due' }],
      rows: lp.DISPOSITIONS.flatMap((d) => list.findings[d].map((i) => ({ disposition: lp.DISPOSITION_LABELS[d], item: i.text, due: i.due_on || '' }))),
      note: 'Triage each pre-listing finding: fix it, disclose it, or price it in.',
    });
  }
  const vm = {
    state: 'ok', view: 'field-listing-prep', source: src(),
    kpis: [{ label: 'In prep', value: jobs.length }, { label: 'Overdue steps', value: jobs.reduce((a, j) => a + j.overdue, 0) }, { label: 'Due this week', value: jobs.reduce((a, j) => a + j.due_soon, 0) }],
    tables,
    extra: {
      jobs, punch_list: list, perms, dispositions: lp.DISPOSITIONS, disposition_labels: lp.DISPOSITION_LABELS,
      properties: perms.properties_edit ? await pm.listProperties(s) : [], templates: perms.properties_edit ? await templatesOf(s) : [], prep_template_id: perms.properties_edit ? await lp.prepTemplateId(s) : null,
    },
  };
  return finish(vm, done, (r, action) => `${here}&job=${r.job_id}&saved=${action}`);
}, { cost: 'local' });

// ---------- route 14: showings ----------
registerTool('pm/showings', async (ctx) => {
  if (!ctx.project) return noProject();
  const edit = (fn, what) => g('properties.edit', fn, what);
  const done = await perform(ctx, {
    request: edit((b, s) => sh.requestShowing(s, b), 'Booking a showing'),
    answer: edit((b, s) => sh.decideShowing(s, b), "Recording the seller's answer"),
    status: edit((b, s) => sh.setShowingStatus(s, b), 'Changing a showing'),
    feedback: edit((b, s) => sh.addFeedback(s, b), 'Recording showing feedback'),
    'seller-link': edit((b, s) => sc.createSellerLink(s, b), "Making the seller's showing card"),
    'seller-link-off': edit((b, s) => sc.revokeSellerLink(s, b), "Turning off the seller's showing card"),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return finish({ ...team.denied('properties.view', 'Showings'), source: src() }, done);
  const propertyId = param(ctx, 'property_id');
  const when = ['upcoming', 'past', 'all'].includes(String(param(ctx, 'when'))) ? String(param(ctx, 'when')) : 'upcoming';
  let rows; let feedback = []; let roll = null; let link = null;
  try {
    rows = await sh.listShowings(s, { property_id: propertyId, when });
    if (propertyId) { feedback = await sh.feedbackFor(s, propertyId); roll = sh.rollup(feedback); if (perms.properties_edit) link = await sc.sellerLinkFor(s, propertyId); }
  } catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const here = `/pm/showings?project=${pid}`;
  const back = `${here}${propertyId ? `&property_id=${propertyId}` : ''}`;
  const actions = (r) => (!perms.properties_edit ? []
    : r.status === 'requested' ? [post(back, { action: 'answer', showing_id: r.id, decision: 'approve' }, 'Seller approved'), post(back, { action: 'answer', showing_id: r.id, decision: 'decline' }, 'Seller declined'), post(back, { action: 'status', showing_id: r.id, status: 'canceled' }, 'Cancel')]
      : r.status === 'approved' ? [post(back, { action: 'status', showing_id: r.id, status: 'done' }, 'Done'), post(back, { action: 'status', showing_id: r.id, status: 'canceled' }, 'Cancel')] : []);
  const vm = {
    state: 'ok', view: 'field-showings', source: src(),
    kpis: [{ label: 'Upcoming', value: rows.filter((r) => Date.parse(r.ends_at) >= Date.now()).length }, { label: 'Waiting on the seller', value: rows.filter((r) => r.status === 'requested').length }, { label: 'Feedback', value: roll ? roll.count : rows.reduce((a, r) => a + r.feedback, 0) }],
    tables: [{
      title: 'Showings',
      columns: [{ key: 'when', label: 'When' }, { key: 'kind', label: 'Kind' }, { key: 'property', label: 'Property', link: 'href' }, { key: 'agent', label: "Buyer's agent" }, { key: 'status', label: 'Status' }, { key: 'feedback', label: 'Feedback', align: 'right', kind: 'int' }, { key: 'actions', label: '', kind: 'actions' }],
      rows: rows.map((r) => ({ href: `${here}&property_id=${r.property_id}`, when: r.when, kind: r.kind_label, property: r.property_name, agent: r.agent_name, status: r.status_label, feedback: r.feedback, actions: actions(r) })),
      note: rows.length ? undefined : 'No showings here. Book one below on a calendar; the seller answers on the showing card.',
    }],
    extra: {
      showings: rows, feedback, rollup: roll, filter: { property_id: propertyId || '', when }, perms,
      kinds: sh.SHOWING_KINDS, kind_labels: sh.KIND_LABELS, price_views: sh.PRICE_VIEWS, price_labels: sh.PRICE_LABELS,
      properties: await pm.listProperties(s), calendars: perms.properties_edit ? await cal.listCalendars(s) : [], contacts: perms.properties_edit ? await contactsOf(s) : [],
      seller_link: link, new_seller_link: done.action === 'seller-link' && done.result?.token ? `${config.appUrl}${done.result.path}` : null, request_key: crypto.randomUUID(),
    },
  };
  return finish(vm, done, (r, action) => (action === 'seller-link' ? null : `${here}&property_id=${r.property_id}&saved=${action}`));
}, { cost: 'local' });

// ---------- route 15: keys, signs and lockboxes ----------
registerTool('pm/keys', async (ctx) => {
  if (!ctx.project) return noProject();
  const done = await perform(ctx, {
    add: g('properties.edit', (b, s) => ka.addAsset(s, b), 'Adding a key, sign or lockbox'),
    // The form names the move `move`, so it cannot collide with the page's own `action`.
    move: g('properties.edit', (b, s) => ka.moveAsset(s, { ...b, action: b.move }), 'Moving a key, sign or lockbox'),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return finish({ ...team.denied('properties.view', 'Keys and signs'), source: src() }, done);
  const filter = { status: String(param(ctx, 'status') || 'active'), property_id: param(ctx, 'property_id') || '', kind: param(ctx, 'kind') || '' };
  let rows; let history = null;
  const assetId = param(ctx, 'asset');
  try {
    rows = await ka.listAssets(s, filter);
    if (assetId) history = await ka.assetHistory(s, assetId);
  } catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const here = `/pm/keys?project=${pid}`;
  const mv = (a, move, label) => post(here, { action: 'move', asset_id: a.id, move }, label);
  const actions = (a) => (!perms.properties_edit ? [] : a.status === 'out' ? [mv(a, 'in', 'Returned'), mv(a, 'lost', 'Lost')]
    : a.status === 'in' ? [mv(a, 'lost', 'Lost'), mv(a, 'retired', 'Retire')] : a.status === 'lost' ? [mv(a, 'found', 'Found'), mv(a, 'retired', 'Retire')] : []);
  const tables = [{
    title: 'Keys, signs and lockboxes',
    columns: [{ key: 'item', label: 'Item', link: 'href' }, { key: 'kind', label: 'Kind' }, { key: 'serial', label: 'Serial' }, { key: 'property', label: 'Property' }, { key: 'status', label: 'Status' }, { key: 'holder', label: 'Who has it' }, { key: 'since', label: 'Since' }, { key: 'actions', label: '', kind: 'actions' }],
    rows: rows.map((a) => ({ href: `${here}&asset=${a.id}`, item: a.label, kind: a.kind_label, serial: a.serial, property: a.property_name || 'Office stock', status: a.status_label, holder: a.holder, since: a.since, actions: actions(a) })),
    note: rows.length ? undefined : 'Nothing listed yet. Add keys, signs and lockboxes below.',
  }];
  if (history) tables.push({
    title: 'History',
    columns: [{ key: 'when', label: 'When' }, { key: 'what', label: 'What' }, { key: 'holder', label: 'To' }, { key: 'property', label: 'Where' }, { key: 'note', label: 'Note' }, { key: 'by', label: 'By' }],
    rows: history.map((h) => ({ when: h.when, what: h.action_label, holder: h.holder, property: h.property_name, note: h.note, by: h.moved_by_name })),
    note: history.length ? undefined : 'No moves yet.',
  });
  const vm = {
    state: 'ok', view: 'field-keys', source: src(),
    kpis: [{ label: 'Out', value: rows.filter((a) => a.status === 'out').length }, { label: 'Lost', value: rows.filter((a) => a.status === 'lost').length }, { label: 'In the office', value: rows.filter((a) => a.status === 'in').length }],
    tables,
    extra: {
      assets: rows, history, filter, perms, kinds: ka.ASSET_KINDS, kind_labels: ka.KIND_LABELS, statuses: ka.ASSET_STATUSES, status_labels: ka.STATUS_LABELS,
      properties: await pm.listProperties(s), users: perms.properties_edit ? await usersOf(s) : [], contacts: perms.properties_edit ? await contactsOf(s) : [], asset_id: assetId ? Number(assetId) : null,
    },
  };
  return finish(vm, done, (r, action) => `${here}&asset=${r.id}&saved=${action}`);
}, { cost: 'local' });
