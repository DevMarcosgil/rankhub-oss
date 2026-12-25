// src/tools/field-pm-leases.js — realty field RF5 pages /pm/leases, /pm/lease and /pm/rent-roll (spec docs/
// superpowers/specs/2026-10-07-realty-field-property-management-design.md, routes 4 and 5). Every page runs through
// src/app.js toolPage, whose program-P1 gate answers a workspace without the Property Management app (pm) with the locked page (403) before a
// handler runs. Reads need leases.view; the rent roll also money.view. Writes are POSTs with an `action` and need
// leases.edit; typing an amount (rent, deposit, late fee, a charge, a rent step, a renewal), posting or voiding a charge and
// recording a payment also need money.edit; notice opens a Turn job (jobs.edit); a self-inspection is a Field checklist
// (properties.edit and jobs.edit). Without money.view every amount leaves the view model (team.hideLaborMoney). The
// listed-properties restriction is enforced in the stores. No pack key yet (Marcos 2026-10-08). Nothing is sent to anyone.
import crypto from 'node:crypto';
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { METHODS } from '../crm/payments.js';
import * as team from '../field/team.js';
import { money, businessDay } from '../field/store.js';
import { contactsOf } from '../pm/contacts.js';
import * as pm from '../pm/properties.js';
import * as ls from '../pm/leases.js';
import { movePeople, moveStates } from '../pm/lease-move-in.js';
import { visiblePropertyIds } from '../pm/access.js';
import * as ch from '../pm/charges.js';
import * as tp from '../pm/tenant-portal.js';
import * as insp from '../pm/inspections.js';
import * as pd from '../pm/documents.js'; // realty field RF6: document type and expiry
import { config } from '../config.js';

const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const src = () => ({ name: 'RankHub lease records (own data)', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Create a project first. Leases belong to a project (one per brand or business).', source: src() });
const MONEY_NOTE = 'Amounts are hidden for your role (money.view): rent, deposits, charges and balances. Ask the workspace owner to change your role on Team.';
const DONE = {
  'move-in-task': 'Move-in task saved.',
  create: 'Lease drafted.', update: 'Saved.', 'add-party': 'Person added to the lease.', 'remove-party': 'Person removed from the lease.',
  'add-step': 'Rent step added.', 'remove-step': 'Rent step removed.', activate: (r) => (r && r.scheduled ? `Renewal scheduled: it goes live on ${r.starts_on}, and the current lease bills until then.` : 'Lease active.'), notice: 'Notice recorded. The turnover is on the Turn board.',
  end: 'Lease ended.', 'offer-renewal': 'Renewal drafted. Attach a customer document for the tenant to review and sign.', 'add-charge': 'Charge added as a draft.',
  'update-charge': 'Charge saved.', 'post-charge': 'Charge posted as a CRM invoice. Nothing was sent.', 'void-charge': 'Charge voided.',
  'record-payment': 'Payment recorded on the invoice.', 'tenant-link': 'Tenant portal link ready. Copy it from the Tenant portal section; it is not sent.',
  'tenant-link-off': 'Tenant portal link turned off.', 'self-inspection': 'Inspection scheduled on this lease. The tenant portal shows it.',
  'run-charges': 'Charges brought up to date.',
  'set-expiry': 'Document type and expiry saved. A published document-expiring workflow picks it up; nothing is sent.',
};
async function perform(ctx, actions) {
  const req = ctx.req;
  if (req.method !== 'POST') return {};
  const action = String(req.query.action || '');
  const fn = Object.hasOwn(actions, action) && actions[action];
  if (!fn) return { error: 'Unknown action', statusCode: 400 };
  try { return { action, result: await fn(req.query, scopeOf(ctx)) }; }
  catch (e) { if (e.crm) return { action, error: e.message, statusCode: e.statusCode }; throw e; }
}
function finish(vm, done, back) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.action) { vm.result = done.result; const msg = DONE[done.action]; vm.flash = (typeof msg === 'function' ? msg(done.result) : msg) || 'Saved.'; if (back) vm.redirect = typeof back === 'function' ? back(done.result, done.action) : back; }
  return vm;
}
const g = (permission, fn, what) => team.guard(permission, fn, what);
const failed = (e) => ({ state: 'error', statusCode: e.statusCode, message: e.message, source: src() });
const param = (ctx, ...keys) => { for (const k of keys) { const v = ctx.req.query?.[k]; if (v != null && v !== '') return v; } return null; };
const MONEY_KEYS = ['rent', 'deposit', 'late_fee', 'grace_days', 'amount'];
// leases.edit, then money.edit when the body carries any money field at all, blank included: a blank deposit saves 0 and
// a blank late fee or grace turns late fees off (the forms leave these inputs out without money.edit).
const edit = (fn, what) => g('leases.edit', async (b, s) => {
  if (MONEY_KEYS.some((k) => b[k] !== undefined)) await team.requirePerm(s, 'money.edit', 'Typing rent, a deposit, a late fee or a charge');
  return fn(b, s);
}, what);
const moneyEdit = (fn, what) => g('leases.edit', g('money.edit', fn, what), what);
const masked = (vm, perms) => (perms.money_view ? vm : team.hideLaborMoney(vm, MONEY_NOTE));
const usd = (c) => (c == null ? '' : money(c));
const post = (href, body, label) => ({ label, href, method: 'post', body });

// Customer-access documents on the unit's jobs: what a lease or renewal offer can point at (the tenant portal shows them).
// The lease's current document always leads the list, wherever it sits, so saving the form never unlinks it.
async function unitDocuments(s, unitId, currentId = null) {
  const rows = await q(`SELECT d.id, d.name FROM field_documents d WHERE d.workspace_id=? AND d.project_id=? AND d.archived_at IS NULL AND d.access='customer'
    AND d.job_id IN (SELECT j.id FROM field_jobs j WHERE j.project_id=? AND j.unit_id=? AND j.deleted_at IS NULL) ORDER BY d.id DESC LIMIT 100`, [s.workspaceId, s.projectId, s.projectId, unitId]);
  if (!currentId || rows.some((d) => Number(d.id) === Number(currentId))) return rows;
  const cur = await one(`SELECT d.id,d.name FROM field_documents d
    JOIN field_jobs j ON j.id=d.job_id AND j.project_id=d.project_id AND j.workspace_id=d.workspace_id
    WHERE d.id=? AND d.workspace_id=? AND d.project_id=? AND j.unit_id=?`, [Number(currentId), s.workspaceId, s.projectId, unitId]);
  return [cur || { id: currentId, name: 'Current document (unavailable)' }, ...rows];
}

// ---------- route 4: leases ----------
registerTool('pm/leases', async (ctx) => {
  if (!ctx.project) return noProject();
  const done = await perform(ctx, {
    create: edit((b, s) => ls.createLease(s, b), 'Drafting a lease'),
    'run-charges': moneyEdit(async (b, s) => {
      if (await visiblePropertyIds(s)) fail(403, 'The charge run requires access to every property in this project.');
      return ch.runCharges({ projectId: s.projectId });
    }, 'Bringing the charges up to date'),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.leases_view) return finish({ ...team.denied('leases.view', 'Leases'), source: src() }, done);
  const filter = { queue: String(param(ctx, 'queue') || ''), status: String(param(ctx, 'status') || 'live'), property_id: String(param(ctx, 'property_id') || ''), unit_id: String(param(ctx, 'unit_id') || '') };
  let rows;
  try { rows = await ls.listLeases(s, filter); }
  catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const today = businessDay().date; const soon = ls.addDays(today, 60);
  const vm = {
    state: 'ok', view: 'field-leases', source: src(),
    kpis: filter.queue ? [] : [
      { label: 'Active', value: rows.filter((r) => r.status === 'active').length }, { label: 'Notice given', value: rows.filter((r) => r.status === 'notice').length },
      { label: 'Ending in 60 days', value: rows.filter((r) => r.status === 'active' && r.end_on >= today && r.end_on <= soon).length },
    ],
    tables: [{
      title: 'Leases',
      columns: [
        { key: 'lease', label: 'Lease', link: 'href' }, { key: 'property', label: 'Property' }, { key: 'unit', label: 'Unit' }, { key: 'tenant', label: 'Tenant' },
        { key: 'start', label: 'Start' }, { key: 'end', label: 'End' }, { key: 'status', label: 'Status' },
        ...(filter.queue === 'move_in' ? [
          { key: 'next_due', label: 'Next deadline' }, { key: 'remaining', label: 'Tasks left' }, { key: 'overdue', label: 'Overdue' },
        ] : [{ key: 'move_out', label: 'Move-out' }, { key: 'rent', label: 'Rent ($)' }]),
      ],
      rows: rows.map((r) => ({ href: `/pm/lease?project=${pid}&id=${r.id}`, lease: `#${r.id}`, property: r.property_name, unit: r.unit_label, tenant: r.tenant_name, start: r.start_on, end: r.end_on || 'month to month', status: r.status_label,
        ...(r.move_in ? { next_due: r.move_in.next_due || 'No deadline', remaining: r.move_in.remaining, overdue: r.move_in.overdue }
          : { move_out: r.move_out_on || '', rent: usd(r.rent_cents) }) })),
      note: rows.length ? undefined : 'No leases match this view. Try another worklist or clear the filters.',
    }],
    extra: {
      leases: rows, filter, queues: ls.LEASE_QUEUES,
      can_run_charges: perms.leases_edit && perms.money_edit && !(await visiblePropertyIds(s)),
      statuses: ls.LEASE_STATUSES, status_labels: ls.LEASE_LABELS, perms,
      units: perms.leases_edit ? await pm.listUnits(s) : [], contacts: perms.leases_edit ? await contactsOf(s) : [],
    },
  };
  return finish(masked(vm, perms), done, (r, action) => (action === 'create' ? `/pm/lease?project=${pid}&id=${r.id}&saved=create` : `/pm/leases?project=${pid}&saved=${action}`));
}, { cost: 'local' });

// ---------- route 4: one lease ----------
registerTool('pm/lease', async (ctx) => {
  if (!ctx.project) return noProject();
  const on = (fn) => (b, s) => {
    if (b.id !== undefined && b.lease_id !== undefined && String(b.id) !== String(b.lease_id))
      fail(400, 'The submitted lease does not match this page.');
    return fn({ ...b, lease_id: b.lease_id || b.id }, s);
  };
  const selfInspection = async (b, s) => {
    if (!['move_in', 'move_out'].includes(String(b.kind))) fail(400, 'A self-inspection is a move-in or a move-out');
    const l = await ls.readLease(s, b.lease_id);
    return insp.scheduleInspection(s, { unit_id: l.unit_id, lease_id: l.id, kind: b.kind, performed_on: b.performed_on });
  };
  const done = await perform(ctx, {
    'move-in-task': g('leases.edit', g('leases.view', on((b, s) => ls.saveMoveInTask(s, b)), 'Viewing a lease'), 'Updating move-in'),
    update: edit(on((b, s) => ls.updateLease(s, b)), 'Changing a lease'),
    'add-party': g('leases.edit', on((b, s) => ls.addParty(s, b)), 'Adding a person to a lease'),
    'remove-party': g('leases.edit', on((b, s) => ls.removeParty(s, b)), 'Removing a person from a lease'),
    'add-step': moneyEdit(on((b, s) => ls.addRentStep(s, b)), 'Adding a rent step'),
    'remove-step': moneyEdit(on((b, s) => ls.removeRentStep(s, b)), 'Removing a rent step'),
    activate: g('leases.edit', on((b, s) => ls.activateLease(s, b)), 'Activating a lease'),
    notice: g('leases.edit', g('jobs.edit', on((b, s) => ls.giveNotice(s, b)), 'Recording notice'), 'Recording notice'),
    end: g('leases.edit', on((b, s) => ls.endLease(s, b)), 'Ending a lease'),
    'offer-renewal': moneyEdit(on((b, s) => ls.offerRenewal(s, b)), 'Offering a renewal'),
    'add-charge': moneyEdit(on((b, s) => ch.addCharge(s, b)), 'Adding a charge'),
    'update-charge': moneyEdit((b, s) => ch.updateCharge(s, b), 'Changing a charge'),
    'post-charge': moneyEdit((b, s) => ch.postCharge(s, b), 'Posting a charge'),
    'void-charge': moneyEdit((b, s) => ch.voidCharge(s, b), 'Voiding a charge'),
    'record-payment': moneyEdit((b, s) => ch.recordChargePayment(s, b), 'Recording a payment'),
    'tenant-link': g('leases.edit', on((b, s) => tp.createTenantLink(s, b)), 'Making a tenant portal link'),
    'tenant-link-off': g('leases.edit', on((b, s) => tp.revokeTenantLink(s, b)), 'Turning off a tenant portal link'),
    'self-inspection': g('leases.edit', g('properties.edit', g('jobs.edit', on(selfInspection), 'Scheduling a self-inspection'), 'Scheduling a self-inspection'), 'Scheduling a self-inspection'),
    // realty field RF6: the type and expiry of a document of this lease's unit (leases.edit, then documents.edit)
    'set-expiry': g('leases.edit', g('documents.edit', on(async (b, s) => { const l = await ls.readLease(s, b.lease_id); return pd.setDocumentExpiry(s, { ...b, unit_id: l.unit_id }); }), 'Typing a document expiry'), 'Typing a document expiry'),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.leases_view) return finish({ ...team.denied('leases.view', 'Leases'), source: src() }, done);
  const id = param(ctx, 'id', 'lease_id');
  if (!id) return finish({ state: 'empty', message: 'Open a lease from Leases or from its unit page.', source: src() }, done);
  let n;
  try { n = await ls.readLease(s, id); }
  catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const charges = await ch.listCharges(s, n.id);
  const link = perms.leases_edit ? await tp.tenantLinkFor(s, n.id) : null;
  const inspections = (await insp.listInspections(s, { unit_id: n.unit_id })).filter((r) => r.lease_id === n.id);
  const leaseDocs = perms.documents_view ? await pd.leaseDocuments(s, n.id) : null; // realty field RF6 (null = section left out)
  const here = `/pm/lease?project=${pid}`;
  const canMoney = perms.leases_edit && perms.money_edit;
  const balance = Number(charges.reduce((a, c) => a + BigInt(c.balance_cents), 0n)); // BigInt sum of the open invoice amounts
  const vm = {
    state: 'ok', view: 'field-lease', source: src(),
    kpis: [{ label: 'Status', value: n.status_label }, { label: 'Rent now', value: usd(n.rent_in_force_cents) }, { label: 'Balance', value: usd(balance) }, { label: 'Draft charges', value: charges.filter((c) => c.status === 'draft').length }],
    tables: [
      {
        title: 'Parties',
        columns: [{ key: 'name', label: 'Contact' }, { key: 'role', label: 'Role' }, { key: 'actions', label: '', kind: 'actions' }],
        rows: n.parties.map((x) => ({ name: x.name, role: x.role, actions: perms.leases_edit && !n.scheduled && n.status !== 'ended' ? [post(here, { action: 'remove-party', id: n.id, party_id: x.id }, 'Remove')] : [] })),
        note: n.parties.length ? undefined : 'Nobody on this lease yet. Add the tenant below.',
      },
      {
        title: 'Rent steps',
        columns: [{ key: 'from', label: 'From' }, { key: 'rent', label: 'Rent ($)' }, { key: 'actions', label: '', kind: 'actions' }],
        rows: n.steps.map((x) => ({ from: x.effective_on, rent: usd(x.rent_cents), actions: canMoney && !n.scheduled && n.status !== 'ended' ? [post(here, { action: 'remove-step', id: n.id, step_id: x.id }, 'Remove')] : [] })),
        note: n.steps.length ? undefined : 'No rent steps: the lease rent applies throughout.',
      },
      {
        title: 'Charges',
        columns: [
          { key: 'charge', label: 'Charge' }, { key: 'due', label: 'Due' }, { key: 'amount', label: 'Amount ($)' }, { key: 'status', label: 'Status' },
          { key: 'invoice', label: 'Invoice', link: 'invoice_href' }, { key: 'balance', label: 'Open ($)' }, { key: 'actions', label: '', kind: 'actions' },
        ],
        rows: charges.map((c) => ({
          charge: `${c.kind_label} ${c.period}${c.memo && c.memo !== c.kind_label ? `: ${c.memo}` : ''}`, due: c.due_on, amount: usd(c.amount_cents), status: c.posting ? 'Posting' : c.status_label,
          invoice: c.doc_number || '', invoice_href: c.document_id ? `/crm/payments?project=${pid}&tab=invoices&doc=${c.document_id}` : null, balance: c.status === 'posted' ? usd(c.balance_cents) : '',
          actions: !canMoney ? [] : c.status === 'draft' ? [post(here, { action: 'post-charge', id: n.id, charge_id: c.id }, 'Post'), post(here, { action: 'void-charge', id: n.id, charge_id: c.id }, 'Void')]
            : c.status === 'posted' ? [post(here, { action: 'void-charge', id: n.id, charge_id: c.id }, 'Void')] : [],
        })),
        note: charges.length ? undefined : 'No charges yet. Rent is charged by the daily run once the lease is active; add fees below.',
      },
    ],
    extra: {
      move_people: movePeople, move_states: moveStates, move_saved: param(ctx, 'saved') === 'move-in-task',
      next_start: n.end_on ? ls.addDays(n.end_on, 1) : '',
      lease: n, charges, inspections, perms, contacts: perms.leases_edit ? await contactsOf(s) : [], documents: perms.leases_edit ? await unitDocuments(s, n.unit_id, n.document_id) : [],
      tenant_link: link, new_tenant_link: done.action === 'tenant-link' && done.result?.token ? `${config.appUrl}${done.result.path}` : null, party_roles: ls.PARTY_ROLES, hand_kinds: [...ch.HAND_KINDS, 'rent'], kind_labels: ch.KIND_LABELS, methods: METHODS,
      request_key: crypto.randomUUID(),
      expiry: leaseDocs ? {
        documents: leaseDocs, expiring: pd.expiringOf(leaseDocs), can_edit: perms.leases_edit && perms.documents_edit && n.status !== 'ended',
        doc_types: pd.DOC_TYPES, doc_type_labels: pd.DOC_TYPE_LABELS, days: pd.EXPIRING_DAYS,
      } : null,
    },
  };
  return finish(masked(vm, perms), done, (r, action) => (action === 'tenant-link' ? null : action === 'self-inspection' ? `/pm/inspection?project=${pid}&id=${r.id}`
    : action === 'move-in-task' ? here + '&id=' + n.id + '&saved=move-in-task#move-in'
    : action === 'offer-renewal' ? `${here}&id=${r.id}&saved=${action}` : `${here}&id=${n.id}&saved=${action}`));
}, { cost: 'local' });

// ---------- route 5: the rent roll ----------
registerTool('pm/rent-roll', async (ctx) => {
  if (!ctx.project) return noProject();
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.leases_view) return { ...team.denied('leases.view', 'Rent roll'), source: src() };
  if (!perms.money_view) return { ...team.denied('money.view', 'Rent roll'), source: src() };
  const roll = await ch.rentRoll(s);
  return {
    state: 'ok', view: 'field-rent-roll', source: src(),
    kpis: [{ label: 'Leases', value: roll.rows.length }, { label: 'Open balance', value: usd(roll.total_balance_cents) }, { label: 'With a balance', value: roll.rows.filter((r) => r.balance_cents > 0).length }],
    tables: [{
      title: 'Rent roll',
      columns: [
        { key: 'unit', label: 'Unit', link: 'href' }, { key: 'property', label: 'Property' }, { key: 'tenants', label: 'Tenants' }, { key: 'rent', label: 'Rent ($)' },
        { key: 'deposit', label: 'Deposit ($)' }, { key: 'end', label: 'Lease end' }, { key: 'status', label: 'Status' }, { key: 'balance', label: 'Balance ($)' }, { key: 'open', label: 'Open invoices', align: 'right', kind: 'int' },
      ],
      rows: roll.rows.map((r) => ({ href: `/pm/lease?project=${pid}&id=${r.lease_id}`, unit: r.unit_label, property: r.property_name, tenants: r.tenants, rent: usd(r.rent_cents), deposit: usd(r.deposit_cents), end: r.end_on || 'month to month', status: r.status_label, balance: usd(r.balance_cents), open: r.open_invoices })),
      note: roll.rows.length ? undefined : 'No active leases yet.',
    }],
    extra: { rows: roll.rows, total_balance_cents: roll.total_balance_cents, perms },
  };
}, { cost: 'local' });
