// src/tools/field-pm.js — realty field RF1 pages /pm/properties, /pm/property, /pm/units, /pm/unit (spec
// docs/superpowers/specs/2026-10-07-realty-field-property-management-design.md, routes 1-3). Every page runs through
// src/app.js toolPage, whose program-P1 gate answers a workspace without the Property Management app (pm) with the locked page (403) or 403
// JSON before a handler runs (the requireApp('pm') rule; REST and MCP pass runTool's gate). Reads need
// properties.view; writes are POSTs with an `action` and need properties.edit, plus jobs.edit to start or link a job,
// admin to set up the boards or list a role's properties, and money.edit to type an amount. Without money.view every
// amount leaves the view model (team.hideLaborMoney). The listed-properties restriction is enforced in src/pm/properties.js.
// No pack key yet (Marcos 2026-10-08: RF1 ships before platform P2). Nothing is sent to anyone.
// Realty field RF2 adds /pm/maintenance and /pm/maintenance-request (routes 6 and 7), the unit's Report a problem QR
// and request history (route 3) and the open-request count on Properties (route 1). The store is src/pm/requests.js.
import { registerTool } from './registry.js';
import { hasApp } from '../entitlements.js';
import { q } from '../db.js';
import * as team from '../field/team.js';
import { money, TYPES, PM_TYPES } from '../field/store.js';
import { contactsOf } from '../pm/contacts.js';
import * as pm from '../pm/properties.js';
import { seedPropertyManagement } from '../pm/seeds.js';
import * as mr from '../pm/requests.js';
import * as ap from '../pm/approvals.js';
import * as portal from '../pm/portal.js';
import { isPmFacilityLinksEnabled } from '../pm/facility-links.js'; // PM Facility Links (895): Classic discoverability, flag-gated
import * as insp from '../pm/inspections.js'; // realty field RF4: inspections (route 9)
import * as tv from '../pm/turnovers.js'; // realty field RF4: turns (route 8)
import * as ls from '../pm/leases.js'; // realty field RF5: the unit's leases (route 3)
import * as pd from '../pm/documents.js'; // realty field RF6: the unit's expiring lease and renters-insurance documents
import * as transactions from '../pm/transactions.js'; // realty field RF8/RF9: contract checklists and CRM property links
import { VALUE_KINDS } from '../field/checklists-extra.js';
import { listCrews } from '../field/work-orders.js';
import { qrSvg } from '../field/qr.js';
import { config } from '../config.js';

const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user.id });
const src = () => ({ name: 'RankHub property records (own data)', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Create a project first. Properties belong to a project (one per brand or business).', source: src() });
const MONEY_NOTE = 'Amounts are hidden for your role (money.view): approval limits, reserves and market rents. Ask the workspace owner to change your role on Team.';
const DONE = {
  create: 'Property added.', seed: 'Property management is set up.', 'role-properties': 'Listed properties saved.',
  update: 'Saved.', archive: 'Property archived.', restore: 'Property restored.', 'add-unit': 'Unit added.', 'add-owner': 'Owner added.',
  'end-owner': 'Share ended.', 'add-person': 'Person added.', 'remove-person': 'Person removed.', 'link-job': 'Job linked.',
  'unlink-job': 'Job unlinked.', 'new-job': 'Job started.',
  'new-transaction': 'Transaction started with its contract-dated checklist.', 'link-deal': 'CRM opportunity linked to this property.', 'unlink-deal': 'CRM opportunity unlinked.',
  'add-request': 'Request added.', targets: 'Response targets saved.', 'setup-intake': 'The request form is set up.', triage: 'Request triaged.',
  'make-work-order': 'Work order made.', nte: 'Not-to-exceed price saved.', chargeback: 'Charge-back saved.', close: 'Request closed.', reopen: 'Request reopened.',
  approve: 'Recorded: the owner approved. The work order can be dispatched.', decline: 'Recorded: the owner declined. The work order is canceled.',
  'owner-link': 'Owner portal link ready. Copy it from the Owner portal section.', 'owner-link-off': 'Owner portal link turned off.',
  'schedule-inspection': 'Inspection scheduled.', schedule: 'Inspection scheduled.', check: 'Saved.', value: 'Answer saved.', note: 'Note saved.',
  pair: 'Before/after pair made.', done: 'Inspection marked done.', report: 'Report saved as a PDF with customer access. The owner portal shows it.',
  'open-turnover': 'Turnover opened. Its card is on the Turn board.', move: 'Turnover moved.', target: 'Dates saved.', 'add-deduction': 'Deduction added.', 'remove-deduction': 'Deduction removed.',
  'set-expiry': 'Document type and expiry saved. A published document-expiring workflow picks it up; nothing is sent.', // realty field RF6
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
const MONEY_KEYS = ['approval_limit', 'reserve', 'market_rent'];
// properties.edit, then money.edit when the body carries an amount (the forms leave the amount inputs out without it).
const edit = (fn, what = 'Changing properties') => g('properties.edit', async (b, s) => {
  if (MONEY_KEYS.some((k) => b[k] !== undefined)) {
    await team.requirePerm(s, 'money.edit', 'Typing an approval limit, reserve or market rent');
    // Without money.view the form never showed the amounts, so a posted blank is not an edit: the columns stay as they are.
    if (!(await team.permFlags(s)).money_view) { b = { ...b }; for (const k of MONEY_KEYS) delete b[k]; }
  }
  return fn(b, s);
}, what);
const masked = (vm, perms) => (perms.money_view ? vm : team.hideLaborMoney(vm, MONEY_NOTE));
const usd = (c) => (c == null ? '' : money(c));
const jobTypes = () => [...PM_TYPES, ...TYPES.filter((t) => !PM_TYPES.includes(t))];
const post = (href, body, label) => ({ label, href, method: 'post', body });
const blankOf = (v) => v == null || String(v).trim() === '';
const ageText = (h) => (h == null ? '' : h < 48 ? `${h} h` : `${Math.floor(h / 24)} d`);
const shortText = (s, n = 60) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const dayOf = (d) => (d ? new Date(d).toISOString().slice(0, 10) : '');

async function openJobs(s) {
  const only = await team.jobFilterSql(s, 'j.id');
  return q(`SELECT j.id, j.job_code FROM field_jobs j WHERE j.workspace_id=? AND j.project_id=? AND j.property_id IS NULL AND j.archived_at IS NULL AND j.deleted_at IS NULL${only.sql} ORDER BY j.id DESC LIMIT 200`, [s.workspaceId, s.projectId, ...only.args]);
}

registerTool('pm/properties', async (ctx) => {
  if (!ctx.project) return noProject();
  const done = await perform(ctx, {
    create: edit((b, s) => pm.createProperty(s, b), 'Adding a property'),
    seed: g('admin', (b, s) => seedPropertyManagement(s), 'Setting up property management'),
    'role-properties': g('admin', (b, s) => pm.setRoleProperties(s, b), 'Listing the properties of a role'),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return finish({ ...team.denied('properties.view', 'Properties'), source: src() }, done);
  let rows;
  try { rows = await pm.listProperties(s, { archived: param(ctx, 'archived') === '1', search: param(ctx, 'search') || '' }); }
  catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const vm = {
    state: 'ok', view: 'field-properties', source: src(),
    kpis: [
      { label: 'Properties', value: rows.length },
      { label: 'Units', value: rows.reduce((a, p) => a + p.units, 0) },
      { label: 'Vacant units', value: rows.reduce((a, p) => a + p.vacant, 0) },
    ],
    tables: [{
      title: 'Properties',
      columns: [
        { key: 'name', label: 'Property', link: 'href' }, { key: 'kind', label: 'Kind' }, { key: 'status', label: 'Status' }, { key: 'address', label: 'Address' },
        { key: 'units', label: 'Units', align: 'right', kind: 'int' }, { key: 'vacant', label: 'Vacant', align: 'right', kind: 'int' }, { key: 'jobs', label: 'Jobs', align: 'right', kind: 'int' },
        { key: 'requests', label: 'Open requests', align: 'right', kind: 'int' },
        { key: 'owners', label: 'Owners' }, { key: 'approval_limit', label: 'Approval limit ($)' },
      ],
      rows: rows.map((p) => ({
        href: `/pm/property?project=${pid}&id=${p.id}`, name: p.name, kind: p.kind, status: p.status, address: [p.address_line1, p.city, p.state].filter(Boolean).join(', '),
        units: p.units, vacant: p.vacant, jobs: p.jobs, requests: p.requests, owners: p.owners.map((o) => `${o.name} ${o.share}`).join('; '),
        approval_limit: p.approval_limit_cents == null ? 'Always ask' : usd(p.approval_limit_cents),
      })),
      note: rows.length ? undefined : 'No properties yet. Add one below; a single home gets one unit named Main.',
    }],
    extra: {
      properties: rows,
      map: rows.filter((p) => p.lat != null && p.lng != null).map((p) => ({ id: p.id, name: p.name, lat: p.lat, lng: p.lng, vacant: p.vacant })),
      kinds: pm.KINDS, statuses: pm.STATUSES, types: PM_TYPES, roles: perms.admin ? await pm.restrictedRoles(s) : [], perms,
    },
  };
  return finish(masked(vm, perms), done, (r, action) => (action === 'create' ? `/pm/property?project=${pid}&id=${r.id}&saved=create` : `/pm/properties?project=${pid}&saved=${action}`));
}, { cost: 'local' });

registerTool('pm/property', async (ctx) => {
  if (!ctx.project) return noProject();
  const onProp = (fn) => (b, s) => fn({ ...b, property_id: b.property_id || b.id }, s);
  const done = await perform(ctx, {
    update: edit((b, s) => pm.updateProperty(s, b)),
    archive: g('properties.edit', (b, s) => pm.archiveProperty(s, b), 'Archiving a property'),
    restore: g('properties.edit', (b, s) => pm.archiveProperty(s, { ...b, restore: '1' }), 'Restoring a property'),
    'add-unit': edit(onProp((b, s) => pm.createUnit(s, b)), 'Adding a unit'),
    'add-owner': g('properties.edit', onProp((b, s) => pm.addOwner(s, b)), 'Adding an owner'),
    'end-owner': g('properties.edit', (b, s) => pm.endOwnership(s, b), 'Ending a share'),
    'add-person': g('properties.edit', onProp((b, s) => pm.addContactRole(s, b)), 'Adding a person'),
    'remove-person': g('properties.edit', (b, s) => pm.removeContactRole(s, b), 'Removing a person'),
    'link-job': g('properties.edit', g('jobs.edit', onProp((b, s) => pm.linkJob(s, b)), 'Linking a job'), 'Linking a job'),
    'unlink-job': g('properties.edit', g('jobs.edit', (b, s) => pm.unlinkJob(s, b), 'Unlinking a job'), 'Unlinking a job'),
    'new-job': g('properties.edit', g('jobs.edit', onProp((b, s) => pm.createPropertyJob(s, b)), 'Starting a job'), 'Starting a job'),
    'new-transaction': g('properties.edit', g('jobs.edit', onProp(async (b, s) => { if (!blankOf(b.opportunity_id) && !(await hasApp(ctx.req.auth, 'crm'))) throw Object.assign(new Error('CRM is not enabled for this workspace.'), { statusCode: 403, crm: true }); return transactions.startTransaction(s, b); }), 'Starting a transaction'), 'Starting a transaction'),
    'link-deal': g('properties.edit', async (b, s) => { if (!(await hasApp(ctx.req.auth, 'crm'))) throw Object.assign(new Error('CRM is not enabled for this workspace.'), { statusCode: 403, crm: true }); return transactions.linkDealToProperty(s, { ...b, property_id: b.property_id || b.id }); }, 'Linking a CRM opportunity'),
    'unlink-deal': g('properties.edit', async (b, s) => { if (!(await hasApp(ctx.req.auth, 'crm'))) throw Object.assign(new Error('CRM is not enabled for this workspace.'), { statusCode: 403, crm: true }); return transactions.unlinkDealFromProperty(s, { ...b, property_id: b.property_id || b.id }); }, 'Unlinking a CRM opportunity'),
    // Realty field RF3: the owner portal link (properties.edit + money.view: it lists prices and approvals).
    'owner-link': g('properties.edit', g('money.view', onProp((b, s) => portal.createOwnerLink(s, b)), 'The owner portal (it shows prices and approvals)'), 'The owner portal'),
    'owner-link-off': g('properties.edit', g('money.view', onProp((b, s) => portal.revokeOwnerLink(s, b)), 'The owner portal (it shows prices and approvals)'), 'The owner portal'),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return finish({ ...team.denied('properties.view', 'Properties'), source: src() }, done);
  const id = param(ctx, 'id', 'property_id');
  if (!id) return finish({ state: 'empty', message: 'Open a property from Properties.', source: src() }, done);
  let data;
  try { data = await pm.readProperty(s, id); }
  catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const pr = data.property;
  const canEdit = perms.properties_edit && !pr.archived_at;
  const crmEnabled = await hasApp(ctx.req.auth, 'crm');
  const here = `/pm/property?project=${pid}`;
  const jobs = perms.jobs_view ? data.jobs : [];
  const portalAllowed = perms.properties_edit && perms.money_view && !pr.archived_at; // realty field RF3
  const ownerLinks = portalAllowed ? await portal.ownerLinksFor(s, pr.id) : [];
  const pickers = canEdit
    ? {
      contacts: await contactsOf(s),
      companies: await q('SELECT id, name FROM crm_companies WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY name, id LIMIT 500', [s.workspaceId, pid]),
      documents: await q('SELECT id, name FROM field_documents WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY id DESC LIMIT 200', [s.workspaceId, pid]),
      open_jobs: perms.jobs_edit ? await openJobs(s) : [],
      linkable_deals: crmEnabled ? await transactions.unlinkedDeals(s, pr.id) : [],
    }
      : { contacts: [], companies: [], documents: [], open_jobs: [], linkable_deals: [] };
  const linkedDeals = crmEnabled ? await transactions.dealsForProperty(s, pr.id) : [];
  const vm = {
    state: 'ok', view: 'field-property', source: src(),
    kpis: [
      { label: 'Units', value: data.units.length },
      { label: 'Vacant', value: data.units.filter((u) => u.status === 'vacant').length },
      { label: 'Owners', value: data.owners.filter((o) => o.active).length },
      { label: 'Jobs', value: jobs.length },
    ],
    tables: [
      {
        title: 'Units',
        columns: [{ key: 'label', label: 'Unit', link: 'href' }, { key: 'status', label: 'Status' }, { key: 'beds', label: 'Beds', align: 'right' }, { key: 'baths', label: 'Baths', align: 'right' }, { key: 'sqft', label: 'Sq ft', align: 'right', kind: 'int' }, { key: 'market_rent', label: 'Market rent ($)' }, { key: 'jobs', label: 'Jobs', align: 'right', kind: 'int' }],
        rows: data.units.map((u) => ({ href: `/pm/unit?project=${pid}&id=${u.id}`, label: u.label, status: u.status, beds: u.beds, baths: u.baths, sqft: u.sqft, market_rent: usd(u.market_rent_cents), jobs: u.jobs })),
      },
      {
        title: 'Owners',
        columns: [{ key: 'name', label: 'Owner' }, { key: 'share', label: 'Share' }, { key: 'from_on', label: 'Since' }, { key: 'to_on', label: 'Until' }, { key: 'actions', label: '', kind: 'actions' }],
        rows: data.owners.map((o) => ({ name: o.name, share: o.share, from_on: o.from_on, to_on: o.to_on || '', actions: [
          ...(canEdit && o.active ? [post(here, { action: 'end-owner', id: pr.id, ownership_id: o.id }, 'End share')] : []),
          ...(portalAllowed && o.active && o.contact_id ? [post(here, { action: 'owner-link', id: pr.id, contact_id: o.contact_id }, 'Owner portal link')] : []),
        ] })),
        note: data.owners.length ? undefined : 'No owners yet. A job on this property needs an owner or a picked contact.',
      },
      {
        title: 'People',
        columns: [{ key: 'name', label: 'Contact' }, { key: 'role', label: 'Role' }, { key: 'unit_label', label: 'Unit' }, { key: 'actions', label: '', kind: 'actions' }],
        rows: data.people.map((x) => ({ name: x.name, role: x.role, unit_label: x.unit_label || '', actions: canEdit && x.role !== 'owner' ? [post(here, { action: 'remove-person', id: pr.id, person_id: x.id }, 'Remove')] : [] })),
      },
      {
        title: 'Jobs',
        columns: [{ key: 'job_code', label: 'Job', link: 'href' }, { key: 'type', label: 'Type' }, { key: 'status', label: 'Status' }, { key: 'unit_label', label: 'Unit' }, { key: 'actions', label: '', kind: 'actions' }],
        rows: jobs.map((j) => ({ href: `/field/job?project=${pid}&job=${j.id}`, job_code: j.job_code, type: j.type, status: j.status, unit_label: j.unit_label || 'Whole property', actions: canEdit && perms.jobs_edit ? [post(here, { action: 'unlink-job', id: pr.id, job_id: j.id }, 'Unlink')] : [] })),
      },
      ...(crmEnabled ? [{
        title: 'CRM opportunities',
        columns: [{ key: 'title', label: 'Opportunity' }, { key: 'contact_name', label: 'Contact' }, { key: 'stage_name', label: 'Stage' }, { key: 'status', label: 'Status' }, { key: 'actions', label: '', kind: 'actions' }],
        rows: linkedDeals.map((d) => ({ title: d.title, contact_name: d.contact_name, stage_name: d.stage_name || '', status: d.status || 'open', actions: canEdit ? [post(here, { action: 'unlink-deal', id: pr.id, opportunity_id: d.id }, 'Unlink')] : [] })),
        note: linkedDeals.length ? undefined : 'No CRM opportunities linked yet.',
      }] : []),
    ],
    extra: {
      ...data, jobs, ...pickers, types: jobTypes(), kinds: pm.KINDS, statuses: pm.STATUSES, unit_statuses: pm.UNIT_STATUSES,
      person_roles: pm.CONTACT_ROLES.filter((r) => r !== 'owner'), perms,
      owner_portal_allowed: portalAllowed, owner_links: ownerLinks, facility_links_enabled: isPmFacilityLinksEnabled(process.env), facility_url: `/pm/facility/onboarding?project=${pid}&property=${pr.id}`, facility_cards_url: `/pm/facility/cards?project=${pid}&property=${pr.id}`, new_owner_link: done.action === 'owner-link' && done.result?.token ? { contact_id: done.result.contact_id, url: `${String(config.appUrl || '').replace(/\/$/, '')}${done.result.path}` } : null, crm_enabled: crmEnabled,
    },
  };
  return finish(masked(vm, perms), done, (r, action) => (action === 'owner-link' ? null : ['new-job', 'new-transaction'].includes(action) ? `/field/job?project=${pid}&job=${r.id}&tab=checklists` : `/pm/property?project=${pid}&id=${pr.id}&saved=${action}`));
}, { cost: 'local' });

registerTool('pm/units', async (ctx) => {
  if (!ctx.project) return noProject();
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return { ...team.denied('properties.view', 'Units'), source: src() };
  let rows;
  try { rows = await pm.listUnits(s, { property_id: param(ctx, 'property_id'), status: param(ctx, 'status') }); }
  catch (e) { if (e.crm) return failed(e); throw e; }
  const by = (st) => rows.filter((u) => u.status === st).length;
  const vm = {
    state: 'ok', source: src(),
    kpis: [{ label: 'Units', value: rows.length }, { label: 'Vacant', value: by('vacant') }, { label: 'On notice', value: by('notice') }, { label: 'In turn', value: by('turn') }],
    tables: [{
      title: 'Units',
      columns: [{ key: 'label', label: 'Unit', link: 'href' }, { key: 'property_name', label: 'Property', link: 'property_href' }, { key: 'status', label: 'Status' }, { key: 'beds', label: 'Beds', align: 'right' }, { key: 'baths', label: 'Baths', align: 'right' }, { key: 'sqft', label: 'Sq ft', align: 'right', kind: 'int' }, { key: 'market_rent', label: 'Market rent ($)' }, { key: 'jobs', label: 'Jobs', align: 'right', kind: 'int' }],
      rows: rows.map((u) => ({ href: `/pm/unit?project=${pid}&id=${u.id}`, label: u.label, property_href: `/pm/property?project=${pid}&id=${u.property_id}`, property_name: u.property_name, status: u.status, beds: u.beds, baths: u.baths, sqft: u.sqft, market_rent: usd(u.market_rent_cents), jobs: u.jobs })),
      note: rows.length ? undefined : 'No units yet. Add a property on Properties first.',
    }],
    extra: { units: rows, statuses: pm.UNIT_STATUSES, perms },
  };
  return masked(vm, perms);
}, { cost: 'local' });

registerTool('pm/unit', async (ctx) => {
  if (!ctx.project) return noProject();
  const onUnit = (fn) => async (b, s) => { const u = (await pm.readUnit(s, b.unit_id || b.id)).unit; return fn({ ...b, property_id: u.property_id, unit_id: u.id }, s); };
  const done = await perform(ctx, {
    update: edit((b, s) => pm.updateUnit(s, b), 'Changing a unit'),
    'add-person': g('properties.edit', onUnit((b, s) => pm.addContactRole(s, b)), 'Adding a person'),
    'remove-person': g('properties.edit', (b, s) => pm.removeContactRole(s, b), 'Removing a person'),
    'new-job': g('properties.edit', g('jobs.edit', onUnit((b, s) => pm.createPropertyJob(s, b)), 'Starting a job'), 'Starting a job'),
    'schedule-inspection': g('properties.edit', g('jobs.edit', onUnit((b, s) => insp.scheduleInspection(s, b)), 'Scheduling an inspection'), 'Scheduling an inspection'), // realty field RF4
    'open-turnover': g('properties.edit', g('jobs.edit', onUnit((b, s) => tv.openTurnover(s, b)), 'Opening a turnover'), 'Opening a turnover'), // realty field RF4
    'set-expiry': g('properties.edit', g('documents.edit', onUnit((b, s) => pd.setDocumentExpiry(s, b)), 'Typing a document expiry'), 'Typing a document expiry'), // realty field RF6
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return finish({ ...team.denied('properties.view', 'Units'), source: src() }, done);
  const id = param(ctx, 'id', 'unit_id');
  if (!id) return finish({ state: 'empty', message: 'Open a unit from Units or from its property.', source: src() }, done);
  let data;
  try { data = await pm.readUnit(s, id); }
  catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const u = data.unit;
  const canEdit = perms.properties_edit && !u.property_archived;
  const here = `/pm/unit?project=${pid}`;
  const jobs = perms.jobs_view ? data.jobs : [];
  // Realty field RF2 (route 3): the unit's requests and its "Report a problem" QR, which opens the request form with
  // this unit in the hidden question. No QR until the form is set up and active.
  const reqs = await mr.listRequests(s, { unit_id: u.id, status: 'all' });
  const unitInspections = await insp.listInspections(s, { unit_id: u.id }); // realty field RF4 (route 3 lists inspections)
  const unitTurns = await tv.listTurnovers(s, { unit_id: u.id, status: 'all' });
  const unitLeases = perms.leases_view ? await ls.listLeases(s, { unit_id: u.id, status: 'all' }) : []; // realty field RF5
  const unitDocs = perms.documents_view ? await pd.unitDocuments(s, u.id) : null; // realty field RF6 (null = section left out)
  const intake = reqs.settings.intake;
  const reportUrl = intake && intake.active ? mr.reportUrl(intake, u.qr_token) : null;
  let reportSvg = null;
  if (reportUrl) { try { reportSvg = qrSvg(reportUrl, { scale: 4, title: `Report a problem: unit ${u.label}` }); } catch { reportSvg = null; } }
  const vm = {
    state: 'ok', view: 'field-unit', source: src(),
    kpis: [{ label: 'Status', value: u.status }, { label: 'People', value: data.people.length }, { label: 'Jobs', value: jobs.length }, { label: 'Open requests', value: reqs.rows.filter((r) => r.open).length }],
    tables: [
      {
        title: 'People',
        columns: [{ key: 'name', label: 'Contact' }, { key: 'role', label: 'Role' }, { key: 'actions', label: '', kind: 'actions' }],
        rows: data.people.map((x) => ({ name: x.name, role: x.role, actions: canEdit && x.role !== 'owner' ? [post(here, { action: 'remove-person', id: u.id, person_id: x.id }, 'Remove')] : [] })),
        note: data.people.length ? undefined : 'Nobody on this unit yet.',
      },
      {
        title: 'Jobs',
        columns: [{ key: 'job_code', label: 'Job', link: 'href' }, { key: 'type', label: 'Type' }, { key: 'status', label: 'Status' }],
        rows: jobs.map((j) => ({ href: `/field/job?project=${pid}&job=${j.id}`, job_code: j.job_code, type: j.type, status: j.status })),
      },
      {
        title: 'Requests',
        columns: [{ key: 'ref', label: 'Request', link: 'href' }, { key: 'priority', label: 'Priority' }, { key: 'status', label: 'Status' }, { key: 'reported', label: 'Reported' }],
        rows: reqs.rows.map((r) => ({ href: `/pm/maintenance-request?project=${pid}&id=${r.id}`, ref: `#${r.id} ${shortText(r.description)}`, priority: r.priority, status: r.status_label, reported: dayOf(r.created_at) })),
        note: reqs.rows.length ? undefined : 'No maintenance requests on this unit yet.',
      },
      {
        title: 'Inspections',
        columns: [{ key: 'ref', label: 'Inspection', link: 'href' }, { key: 'date', label: 'Date' }, { key: 'status', label: 'Status' }, { key: 'report', label: 'Report' }],
        rows: unitInspections.map((r) => ({ href: `/pm/inspection?project=${pid}&id=${r.id}`, ref: `#${r.id} ${r.kind_label}`, date: r.performed_on, status: r.status_label, report: r.report_document_id ? 'PDF' : '' })),
        note: unitInspections.length ? undefined : 'No inspections on this unit yet.',
      },
      {
        title: 'Turnovers',
        columns: [{ key: 'ref', label: 'Turnover', link: 'href' }, { key: 'status', label: 'Status' }, { key: 'move_out', label: 'Move-out' }, { key: 'target_ready', label: 'Ready by' }],
        rows: unitTurns.map((r) => ({ href: `/pm/turns?project=${pid}&id=${r.id}`, ref: `#${r.id}`, status: r.status_label, move_out: r.move_out_on, target_ready: r.target_ready_on || '' })),
        note: unitTurns.length ? undefined : 'No turnovers on this unit yet.',
      },
      ...(perms.leases_view ? [{
        title: 'Leases',
        columns: [{ key: 'ref', label: 'Lease', link: 'href' }, { key: 'tenant', label: 'Tenant' }, { key: 'dates', label: 'Dates' }, { key: 'status', label: 'Status' }],
        rows: unitLeases.map((r) => ({ href: `/pm/lease?project=${pid}&id=${r.id}`, ref: `#${r.id}`, tenant: r.tenant_name, dates: `${r.start_on} to ${r.end_on || 'month to month'}`, status: r.status_label })),
        note: unitLeases.length ? undefined : 'No leases on this unit yet.',
      }] : []),
    ],
    extra: {
      ...data, jobs, contacts: canEdit ? await contactsOf(s) : [], types: jobTypes(), unit_statuses: pm.UNIT_STATUSES, person_roles: ['tenant', 'cosigner', 'occupant', 'vendor'], perms,
      requests: reqs.rows, report_url: reportUrl, report_qr_svg: reportSvg,
      inspection_kinds: insp.INSPECTION_KINDS, inspection_kind_labels: insp.KIND_LABELS, open_turnover: unitTurns.find((r) => tv.OPEN_TURN.includes(r.status)) || null,
      unit_documents: unitDocs, expiring_documents: unitDocs ? pd.expiringOf(unitDocs) : null, doc_types: pd.DOC_TYPES, doc_type_labels: pd.DOC_TYPE_LABELS, expiring_days: pd.EXPIRING_DAYS,
    },
  };
  const back = (r, action) => (action === 'new-job' ? `/field/job?project=${pid}&job=${r.id}`
    : action === 'schedule-inspection' ? `/pm/inspection?project=${pid}&id=${r.id}`
      : action === 'open-turnover' ? `/pm/turns?project=${pid}&id=${r.id}`
        : `/pm/unit?project=${pid}&id=${u.id}&saved=${action}`);
  return finish(masked(vm, perms), done, back);
}, { cost: 'local' });

// ---------- realty field RF2: maintenance (routes 6 and 7) ----------
registerTool('pm/maintenance', async (ctx) => {
  if (!ctx.project) return noProject();
  const done = await perform(ctx, {
    'add-request': g('properties.edit', (b, s) => mr.createRequest(s, b), 'Adding a maintenance request'),
    targets: g('admin', (b, s) => mr.saveTargets(s, b), 'Setting response targets'),
    'setup-intake': g('admin', (b, s) => mr.seedIntakeForm(s), 'Setting up the request form'),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return finish({ ...team.denied('properties.view', 'Maintenance'), source: src() }, done);
  const filter = { status: String(param(ctx, 'status') || 'open'), priority: String(param(ctx, 'priority') || ''), property_id: String(param(ctx, 'property_id') || '') };
  let data;
  try { data = await mr.listRequests(s, filter); }
  catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const { rows, settings } = data;
  const vm = {
    state: 'ok', view: 'field-maintenance', source: src(),
    kpis: [
      { label: 'Open requests', value: rows.filter((r) => r.open).length },
      { label: 'Emergencies open', value: rows.filter((r) => r.open && r.priority === 'emergency').length },
      { label: 'Past target', value: rows.filter((r) => r.overdue).length },
      { label: 'Not placed', value: rows.filter((r) => r.open && !r.unit_id).length },
    ],
    tables: [{
      title: 'Requests',
      columns: [
        { key: 'ref', label: 'Request', link: 'href' }, { key: 'priority', label: 'Priority' }, { key: 'status', label: 'Status' }, { key: 'place', label: 'Unit' },
        { key: 'category', label: 'Category' }, { key: 'age', label: 'Age' }, { key: 'target', label: 'Target' }, { key: 'work_order', label: 'Work order' },
      ],
      rows: rows.map((r) => ({
        href: `/pm/maintenance-request?project=${pid}&id=${r.id}`, ref: `#${r.id} ${shortText(r.description)}`, priority: r.priority, status: r.status_label,
        place: r.unit_id ? `${r.property_name} · ${r.unit_label}` : 'Not placed', category: r.category_label || 'Not sorted', age: ageText(r.age_hours),
        target: r.target_hours == null ? '' : `${r.overdue ? 'Past ' : ''}${r.target_hours} h`, work_order: r.wo ? r.wo.status_label : '',
      })),
      note: rows.length ? undefined : 'No requests here. Tenants report a problem with the QR code on their unit page; staff can add one below.',
    }],
    extra: {
      requests: rows, settings, filter, intake_url: settings.intake ? `${config.appUrl}${settings.intake.path}` : null,
      priorities: mr.PRIORITIES, statuses: mr.REQUEST_STATUSES, status_labels: mr.STATUS_LABELS, trades: mr.TRADES,
      units: perms.properties_edit ? await pm.listUnits(s) : [], contacts: perms.properties_edit ? await contactsOf(s) : [], perms,
    },
  };
  return finish(masked(vm, perms), done, (r, action) => (action === 'add-request' ? `/pm/maintenance-request?project=${pid}&id=${r.id}&saved=add-request` : `/pm/maintenance?project=${pid}&saved=${action}`));
}, { cost: 'local' });

registerTool('pm/maintenance-request', async (ctx) => {
  if (!ctx.project) return noProject();
  const onReq = (fn) => (b, s) => fn({ ...b, request_id: b.request_id || b.id }, s);
  // A typed NTE is an amount (money.edit); a blank one is not, so a manager without money can still make the work order.
  const nteGate = (fn) => async (b, s) => { if (!blankOf(b.nte)) await team.requirePerm(s, 'money.edit', 'Typing a not-to-exceed price'); return fn(b, s); };
  const done = await perform(ctx, {
    triage: g('properties.edit', onReq((b, s) => mr.triageRequest(s, b)), 'Triaging a request'),
    'make-work-order': g('properties.edit', g('jobs.edit', nteGate(onReq((b, s) => mr.makeWorkOrder(s, b))), 'Making a work order'), 'Making a work order'),
    nte: g('properties.edit', g('money.edit', onReq((b, s) => mr.setNte(s, b)), 'Typing a not-to-exceed price'), 'Typing a not-to-exceed price'),
    chargeback: g('properties.edit', onReq((b, s) => mr.setChargeback(s, b)), 'Changing the charge-back'),
    close: g('properties.edit', onReq((b, s) => mr.closeRequest(s, b)), 'Closing a request'),
    reopen: g('properties.edit', onReq((b, s) => mr.reopenRequest(s, b)), 'Reopening a request'),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return finish({ ...team.denied('properties.view', 'Maintenance'), source: src() }, done);
  const id = param(ctx, 'id', 'request_id');
  if (!id) return finish({ state: 'empty', message: 'Open a request from Maintenance.', source: src() }, done);
  let r;
  try { r = await mr.readRequest(s, id); }
  catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const canEdit = perms.properties_edit && r.open && !r.property_archived;
  const vm = {
    state: 'ok', view: 'field-maintenance-request', source: src(),
    kpis: [
      { label: 'Status', value: r.status_label }, { label: 'Priority', value: r.priority },
      { label: 'Age', value: ageText(r.age_hours) }, { label: 'Days in status', value: r.days_in_status ?? 0 },
    ],
    tables: [{
      title: 'Request',
      columns: [{ key: 'field', label: 'Field' }, { key: 'value', label: 'Value' }],
      rows: [
        ['Where', r.unit_id ? `${r.property_name}, unit ${r.unit_label}` : (r.property_id ? `${r.property_name}, no unit yet` : 'Not placed on a unit yet')],
        ['Reported by', r.contact_name || 'Staff'], ['Came from', r.source === 'form' ? 'The request form' : 'Typed by staff'], ['Reported on', dayOf(r.created_at)],
        ['Category', r.category_label || 'Not sorted'], ['What is wrong', r.description], ['When to come', r.availability],
        ['Entry', r.entry_ok ? 'May enter when nobody is home' : 'Only when someone is home'], ['Pets', r.pets],
        ['Response target', r.target_hours == null ? 'None set' : `${r.target_hours} h${r.overdue ? ' (past)' : ''}`],
      ].map(([field, value]) => ({ field, value })),
    }],
    extra: {
      request: r, perms, priorities: mr.PRIORITIES, status_labels: mr.STATUS_LABELS, trades: mr.TRADES,
      units: canEdit && !r.work_order_id ? await pm.listUnits(s) : [],
      crews: canEdit && perms.jobs_edit && !r.work_order_id ? await listCrews(s) : [],
      wo_href: r.job_id && r.work_order_id ? `/field/work-orders?project=${pid}&wo=${r.work_order_id}` : null, // null when the login may not see the job (finding 5)
      job_href: r.job_id ? `/field/job?project=${pid}&job=${r.job_id}` : null,
      photos_href: r.job_id ? `/field/photos?project=${pid}&job=${r.job_id}` : null,
    },
  };
  return finish(masked(vm, perms), done, (res, action) => `/pm/maintenance-request?project=${pid}&id=${res.id}&saved=${action}`);
}, { cost: 'local' });

// ---------- realty field RF3: owner approvals (route 11) ----------
// A priced work order the owner must approve (src/pm/approvals.js) waits here and on the owner portal. Staff may record
// the owner's answer given another way; that needs properties.edit and money.view (the amount is read). Nothing is sent.
registerTool('pm/approvals', async (ctx) => {
  if (!ctx.project) return noProject();
  const decide = (decision, what) => g('properties.edit', g('money.view', (b, s) => ap.decideApproval(s, { ...b, approval_id: b.approval_id || b.id, decision }), what), what);
  const done = await perform(ctx, {
    approve: decide('approve', "Recording the owner's approval"),
    decline: decide('decline', "Recording the owner's decline"),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return finish({ ...team.denied('properties.view', 'Owner approvals'), source: src() }, done);
  const filter = { status: String(param(ctx, 'status') || 'all'), property_id: String(param(ctx, 'property_id') || '') };
  let rows;
  try { rows = await ap.listApprovals(s, filter); }
  catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const here = `/pm/approvals?project=${pid}`;
  const canDecide = perms.properties_edit && perms.money_view;
  const by = (st) => rows.filter((a) => a.status === st).length;
  const vm = {
    state: 'ok', view: 'field-approvals', source: src(),
    kpis: [{ label: 'Waiting on the owner', value: by('pending') }, { label: 'Approved', value: by('approved') }, { label: 'Declined', value: by('declined') }, { label: 'No longer needed', value: by('expired') }],
    tables: [{
      title: 'Approvals',
      columns: [
        { key: 'work_order', label: 'Work order', link: 'href' }, { key: 'property', label: 'Property' }, { key: 'owner', label: 'Owner' }, { key: 'amount', label: 'Amount ($)' },
        { key: 'status', label: 'Status' }, { key: 'asked', label: 'Asked' }, { key: 'decided', label: 'Decided' }, { key: 'via', label: 'Via' }, { key: 'note', label: 'Note' }, { key: 'actions', label: '', kind: 'actions' },
      ],
      rows: rows.map((a) => ({
        href: a.request_id ? `/pm/maintenance-request?project=${pid}&id=${a.request_id}` : `/field/work-orders?project=${pid}&wo=${a.work_order_id}`,
        work_order: `#${a.work_order_id} ${a.wo_title}`, property: a.unit_label ? `${a.property_name} · ${a.unit_label}` : a.property_name, owner: a.owner_name || '',
        amount: usd(a.amount_cents), status: a.status_label, asked: dayOf(a.created_at), decided: dayOf(a.decided_at), via: a.decided_at ? (a.via === 'portal' ? 'Owner portal' : 'Staff') : '', note: a.decided_note,
        actions: canDecide && a.status === 'pending' ? [post(here, { action: 'approve', id: a.id }, 'Approve for the owner')] : [],
      })),
      note: rows.length ? undefined : "Nothing waits on an owner. A work order priced above the property's approval limit (or any price when the limit is blank) lands here and on the owner portal.",
    }],
    extra: { approvals: rows, filter, statuses: ap.APPROVAL_STATUSES, status_labels: ap.APPROVAL_LABELS, can_decide: canDecide, perms },
  };
  return finish(masked(vm, perms), done, (r, action) => `/pm/approvals?project=${pid}&saved=${action}`);
}, { cost: 'local' });

// ---------- realty field RF4: inspections (route 9) ----------
// An inspection is a checklist on the unit's standing Inspection job (src/pm/inspections.js). Reads need properties.view;
// scheduling and filling need properties.edit and jobs.edit; marking done properties.edit; the report PDF (customer access,
// so the owner portal shows it) also needs documents.edit. Nothing is sent.
registerTool('pm/inspections', async (ctx) => {
  if (!ctx.project) return noProject();
  const done = await perform(ctx, {
    schedule: g('properties.edit', g('jobs.edit', (b, s) => insp.scheduleInspection(s, b), 'Scheduling an inspection'), 'Scheduling an inspection'),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return finish({ ...team.denied('properties.view', 'Inspections'), source: src() }, done);
  const filter = { status: String(param(ctx, 'status') || 'all'), kind: String(param(ctx, 'kind') || ''), property_id: String(param(ctx, 'property_id') || ''), unit_id: String(param(ctx, 'unit_id') || '') };
  let rows;
  try { rows = await insp.listInspections(s, filter); }
  catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const vm = {
    state: 'ok', view: 'field-inspections', source: src(),
    kpis: [{ label: 'Scheduled', value: rows.filter((r) => r.status === 'scheduled').length }, { label: 'Done', value: rows.filter((r) => r.status !== 'scheduled').length }, { label: 'With a report', value: rows.filter((r) => r.report_document_id).length }],
    tables: [{
      title: 'Inspections',
      columns: [
        { key: 'inspection', label: 'Inspection', link: 'href' }, { key: 'property', label: 'Property' }, { key: 'unit', label: 'Unit' }, { key: 'kind', label: 'Kind' },
        { key: 'date', label: 'Date' }, { key: 'status', label: 'Status' }, { key: 'items', label: 'Items done' }, { key: 'report', label: 'Report' },
      ],
      rows: rows.map((r) => ({
        href: `/pm/inspection?project=${pid}&id=${r.id}`, inspection: `#${r.id} ${r.kind_label}`, property: r.property_name, unit: r.unit_label, kind: r.kind_label,
        date: r.performed_on, status: r.status_label, items: `${r.items_done}/${r.items_total}`, report: r.report_document_id ? 'PDF' : '',
      })),
      note: rows.length ? undefined : 'No inspections yet. Schedule one below or from a unit page.',
    }],
    extra: {
      inspections: rows, filter, kinds: insp.INSPECTION_KINDS, kind_labels: insp.KIND_LABELS, statuses: insp.INSPECTION_STATUSES, status_labels: insp.STATUS_LABELS,
      units: perms.properties_edit && perms.jobs_edit ? await pm.listUnits(s) : [], perms,
    },
  };
  return finish(masked(vm, perms), done, (r) => `/pm/inspection?project=${pid}&id=${r.id}&saved=schedule`);
}, { cost: 'local' });

registerTool('pm/inspection', async (ctx) => {
  if (!ctx.project) return noProject();
  const on = (fn) => (b, s) => fn({ ...b, inspection_id: b.inspection_id || b.id }, s);
  const fill = (fn, what) => g('properties.edit', g('jobs.edit', on(fn), what), what);
  const done = await perform(ctx, {
    check: fill((b, s) => insp.checkItem(s, b), 'Filling in an inspection'),
    value: fill((b, s) => insp.setItemValue(s, b), 'Filling in an inspection'),
    note: fill((b, s) => insp.noteItem(s, b), 'Filling in an inspection'),
    pair: fill((b, s) => insp.pairPhotos(s, b), 'Making a before/after pair'),
    done: g('properties.edit', on((b, s) => insp.markDone(s, b)), 'Marking an inspection done'),
    report: g('properties.edit', g('documents.edit', on((b, s) => insp.makeReport(s, b)), 'Saving the inspection report'), 'Saving the inspection report'),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return finish({ ...team.denied('properties.view', 'Inspections'), source: src() }, done);
  const id = param(ctx, 'id', 'inspection_id');
  if (!id) return finish({ state: 'empty', message: 'Open an inspection from Inspections or from its unit page.', source: src() }, done);
  let n;
  try { n = await insp.readInspection(s, id); }
  catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const shown = n.items.filter((i) => i.visible);
  const vm = {
    state: 'ok', view: 'field-inspection', source: src(),
    kpis: [{ label: 'Items done', value: n.progress.label }, { label: 'Photos', value: shown.reduce((a, i) => a + i.photo_ids.length, 0) }, { label: 'Status', value: n.status_label }],
    tables: [
      {
        title: 'Items',
        columns: [{ key: 'position', label: '#', align: 'right' }, { key: 'item', label: 'Item' }, { key: 'done', label: 'Done' }, { key: 'answer', label: 'Answer' }, { key: 'note', label: 'Note' }, { key: 'photos', label: 'Photos', align: 'right', kind: 'int' }],
        rows: shown.map((i) => ({ position: i.position, item: i.text, done: i.done ? 'yes' : '', answer: i.value ?? '', note: i.note, photos: i.photo_ids.length })),
      },
      ...(n.compare ? [{
        title: 'Compared with the move-in',
        columns: [{ key: 'position', label: '#', align: 'right' }, { key: 'now', label: 'Now' }, { key: 'now_photos', label: 'Photos now', align: 'right', kind: 'int' }, { key: 'before', label: 'Then' }, { key: 'before_photos', label: 'Photos then', align: 'right', kind: 'int' }],
        rows: n.compare.rows.map((r) => ({ position: r.position, now: r.now?.text || '', now_photos: r.now ? r.now.photo_ids.length : 0, before: r.before?.text || '', before_photos: r.before ? r.before.photo_ids.length : 0 })),
      }] : []),
    ],
    extra: { inspection: n, perms, value_kinds: VALUE_KINDS, report_url: n.report_document_id ? `/field/documents/${n.report_document_id}/download` : null },
  };
  return finish(masked(vm, perms), done, (r, action) => `/pm/inspection?project=${pid}&id=${n.id}&saved=${action}`);
}, { cost: 'local' });

// ---------- realty field RF4: turns (route 8) ----------
// Turnovers on the Turn board (src/pm/turnovers.js): open ones by default, a column per status, one turnover's detail with
// ?id=. Moving needs properties.edit and jobs.edit and the Turn board's allowed roles; dates need properties.edit;
// deductions need properties.edit and money.edit, and their amounts leave the page without money.view. Nothing is posted.
registerTool('pm/turns', async (ctx) => {
  if (!ctx.project) return noProject();
  const on = (fn) => (b, s) => fn({ ...b, turnover_id: b.turnover_id || b.id }, s);
  const done = await perform(ctx, {
    move: g('properties.edit', g('jobs.edit', on((b, s) => tv.setTurnoverStatus(s, b)), 'Moving a turnover'), 'Moving a turnover'),
    target: g('properties.edit', on((b, s) => tv.updateTurnover(s, b)), 'Changing a turnover'),
    'add-deduction': g('properties.edit', g('money.edit', on((b, s) => tv.addDeduction(s, b)), 'Typing a deduction amount'), 'Adding a deduction'),
    'remove-deduction': g('properties.edit', g('money.edit', (b, s) => tv.removeDeduction(s, b), 'Removing a deduction'), 'Removing a deduction'),
  });
  const s = scopeOf(ctx); const pid = ctx.project.id;
  const perms = await team.permFlags(s);
  if (!perms.properties_view) return finish({ ...team.denied('properties.view', 'Turns'), source: src() }, done);
  const filter = { status: String(param(ctx, 'status') || 'open'), property_id: String(param(ctx, 'property_id') || '') };
  const id = param(ctx, 'id', 'turnover_id');
  let rows; let detail = null;
  try { rows = await tv.listTurnovers(s, filter); if (id) detail = await tv.readTurnover(s, id); }
  catch (e) { if (e.crm) return finish(failed(e), done); throw e; }
  const by = (st) => rows.filter((r) => r.status === st);
  const vm = {
    state: 'ok', view: 'field-turns', source: src(),
    kpis: [...['notice', 'vacant', 'make_ready', 'ready'].map((k) => ({ label: tv.TURN_LABELS[k], value: by(k).length })), { label: 'Late', value: rows.filter((r) => r.late).length }],
    tables: [{
      title: 'Turnovers',
      columns: [
        { key: 'unit', label: 'Unit', link: 'href' }, { key: 'property', label: 'Property' }, { key: 'status', label: 'Status' }, { key: 'move_out', label: 'Move-out' },
        { key: 'target_ready', label: 'Ready by' }, { key: 'days', label: 'Days in status', align: 'right' }, { key: 'deductions', label: 'Deductions', align: 'right', kind: 'int' },
        { key: 'deductions_total', label: 'Deductions ($)' },
      ],
      rows: rows.map((r) => ({
        href: `/pm/turns?project=${pid}&id=${r.id}`, unit: r.unit_label, property: r.property_name, status: r.status_label + (r.late ? ' (late)' : ''),
        move_out: r.move_out_on, target_ready: r.target_ready_on || '', days: r.days_in_status ?? '', deductions: r.deductions, deductions_total: usd(r.deductions_total_cents),
      })),
      note: rows.length ? undefined : 'No open turnovers. Open one from a unit page.',
    }],
    extra: {
      turnovers: rows, turnover: detail, filter, statuses: tv.TURN_STATUSES, status_labels: tv.TURN_LABELS, perms,
      columns: tv.TURN_STATUSES.filter((k) => filter.status !== 'open' || k !== 'leased').map((k) => ({ status: k, label: tv.TURN_LABELS[k], cards: by(k) })),
    },
  };
  return finish(masked(vm, perms), done, (r, action) => `/pm/turns?project=${pid}&id=${r.turnover_id || r.id}&saved=${action}`);
}, { cost: 'local' });
