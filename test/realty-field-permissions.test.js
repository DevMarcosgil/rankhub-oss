// test/realty-field-permissions.test.js — realty field RF1 (spec "Permissions" and "Tests", realty-field-permissions):
// properties.view / properties.edit and the properties.assigned_only restriction; the presets; the Field entitlement on
// the property pages; money masked without money.view. "Construction vertical hides the sections" lands with platform P2:
// RF1 ships before P2 (Marcos 2026-10-08), so this file pins that the section has no pack key yet. Fake fixtures only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const team = await import('../src/field/team.js');
const access = await import('../src/pm/access.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email = 'pm-perm@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  await setWorkspaceApps(workspaceId, ['pm'], { source: 'owner' }); // Property Management is its own app (2026-10-12)
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Rentals', `rentals-${email.split('@')[0]}.example`])).insertId;
  const scope = { workspaceId, projectId, userId };
  return { workspaceId, userId, projectId, scope, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
// A login in the tenant's workspace with a workspace role and, when permissions are given, its own field role.
async function user(t, email, wsRole = 'member', permissions = null) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Pat Example', wsRole]);
  let roleId = null;
  if (permissions) {
    roleId = (await team.createRole(t.scope, { name: `Role ${email}`, permissions })).id;
    await team.setUserRole(t.scope, { user_id: u.insertId, role_id: roleId });
  }
  return { userId: u.insertId, roleId, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: u.insertId }, b: createBrowser(app, { cookie: `rh_session=${session(u.insertId, t.workspaceId)}` }) };
}

test('properties.view and properties.edit are permissions; properties.assigned_only is a restriction; the two presets', () => {
  for (const p of ['properties.view', 'properties.edit', 'leases.view', 'leases.edit']) {
    assert.ok(team.PERMISSIONS.includes(p), p);
    assert.ok(team.PERMISSION_LABELS[p], `${p} has a label`);
  }
  assert.ok(team.RESTRICTIONS.includes('properties.assigned_only'));
  assert.ok(team.RESTRICTIONS.includes('jobs.assigned_only'), 'the job restriction stays');
  assert.ok(!team.PERMISSIONS.includes('properties.assigned_only'), 'a restriction is never in the owner grant set');
  assert.ok(team.RESTRICTION_LABELS['properties.assigned_only']);
  assert.equal(access.PROPERTIES_ASSIGNED_ONLY, 'properties.assigned_only');
  assert.deepEqual(team.DEFAULT_ROLES.find((r) => r.name === 'Property manager').permissions, ['jobs.view', 'jobs.edit', 'documents.view', 'documents.edit', 'properties.view', 'properties.edit', 'leases.view', 'leases.edit']);
  assert.deepEqual(team.DEFAULT_ROLES.find((r) => r.name === 'Leasing agent').permissions, ['properties.view', 'leases.view']);
  assert.deepEqual(team.DEFAULT_ROLES.find((r) => r.name === 'Owner').permissions, team.PERMISSIONS);
  assert.deepEqual(team.parsePermissions(['properties.view', 'properties.assigned_only', 'nonsense']), ['properties.view', 'properties.assigned_only']);
  assert.equal(access.hasPropertyRestriction('["properties.view","properties.assigned_only"]'), true);
  assert.equal(access.hasPropertyRestriction(['jobs.assigned_only']), false);
});

test('workspace fallback: a member without a field role views and edits properties, a viewer only views, the owner holds both', async () => {
  const t = await tenant();
  const m = await user(t, 'm@example.com', 'member');
  const v = await user(t, 'v@example.com', 'viewer');
  assert.equal(await team.can(t.scope, 'properties.edit'), true);
  assert.equal(await team.can(m.scope, 'properties.edit'), true);
  assert.equal(await team.can(v.scope, 'properties.view'), true);
  assert.equal(await team.can(v.scope, 'properties.edit'), false);
  assert.equal(await team.can(v.scope, 'leases.view'), true, 'realty field RF5: a viewer reads leases');
  assert.equal(await team.can(v.scope, 'leases.edit'), false);
  assert.equal(await team.can(m.scope, 'leases.edit'), true);
  const flags = await team.permFlags(v.scope);
  assert.equal(flags.properties_view, true);
  assert.equal(flags.properties_edit, false);
  assert.equal(await access.visiblePropertyIds(m.scope), null, 'no field role: no restriction');
  assert.equal(await access.visiblePropertyIds(t.scope), null, 'the owner is never restricted');
  assert.equal(await access.visiblePropertyIds({ workspaceId: t.workspaceId, projectId: t.projectId }), null, 'a scope without a login (worker, token page) is never restricted');
});

test('a role holding properties.assigned_only with nothing listed sees no property (an empty set, not every property)', async () => {
  const t = await tenant();
  const lead = await user(t, 'lead@example.com', 'member', ['properties.view', 'properties.assigned_only']);
  const vis = await access.visiblePropertyIds(lead.scope);
  assert.ok(vis instanceof Set);
  assert.equal(vis.size, 0);
  assert.deepEqual(await access.propertyFilterSql(lead.scope, 'p.id'), { sql: ' AND 1=0', args: [] });
  await assert.rejects(access.requirePropertyAccess(lead.scope, 1), { statusCode: 404, message: 'Property not found' });
  assert.equal(await access.canSeeProperty(lead.scope, 1), false);
  const plain = await user(t, 'plain@example.com', 'member', ['properties.view', 'jobs.assigned_only']);
  assert.equal(await access.visiblePropertyIds(plain.scope), null, 'the job restriction does not restrict properties');
  await q("UPDATE users SET role='admin' WHERE id=?", [lead.userId]);
  assert.equal(await access.visiblePropertyIds(lead.scope), null, 'an admin workspace role is never restricted, whatever field role it holds');
});

const pm = await import('../src/pm/properties.js');
const { findToolkit } = await import('../src/ia.js');
const { mobileNav, NAV_EXCLUDED } = await import('../src/ui/mobile-nav.js');

test('the thirteen property pages and the three RF7 listing pages are the pm toolkit (Property Management, its own app since 2026-10-12), not a Field section, and every page answers 200 with no id', async () => {
  const tk = findToolkit('pm');
  assert.ok(tk && tk.app === 'pm', 'Property Management is its own app');
  assert.deepEqual(tk.sections.flatMap((s) => s.tools.map((x) => x.slug)), ['properties', 'property', 'units', 'unit', 'maintenance', 'maintenance-request', 'approvals', 'inspections', 'inspection', 'turns', 'leases', 'lease', 'rent-roll', 'listing-prep', 'showings', 'offers', 'tours', 'keys', 'listing-photos' /* 2026-11-01: lux-photo screen, owner workspace only (test/pm-photos.*) */]);
  assert.ok(!findToolkit('field').sections.some((s) => s.title === 'Property management'), 'the Field toolkit no longer carries the section');
  const t = await tenant();
  for (const slug of ['properties', 'property', 'units', 'unit', 'maintenance', 'maintenance-request', 'approvals', 'inspections', 'inspection', 'turns', 'leases', 'lease', 'rent-roll', 'listing-prep', 'showings', 'offers', 'tours', 'keys']) {
    const r = await t.b.get(`/pm/${slug}?project=${t.projectId}`);
    assert.equal(r.statusCode, 200, `${slug}: ${r.body.slice(0, 200)}`);
    assert.match(r.body, /Source:/, `${slug} has the source footer`);
  }
  assert.ok(['/pm/property', '/pm/unit', '/pm/maintenance-request', '/pm/inspection', '/pm/lease'].every((p) => NAV_EXCLUDED.has(p)), 'id pages never in phone nav');
  assert.ok(!mobileNav({ app: 'field' }).groups.some((x) => x.title === 'Property management'), 'the Field More sheet lists no property page');
});

test('Property Management switched off: /pm/properties is the locked page (403), JSON 403, and a POST writes nothing', async () => {
  const t = await tenant();
  await setWorkspaceApps(t.workspaceId, ['pm'], { status: 'canceled', source: 'owner' });
  let r = await t.b.get(`/pm/properties?project=${t.projectId}`);
  assert.equal(r.statusCode, 403);
  assert.match(r.body, /Property Management is not enabled/);
  r = await t.b.get(`/pm/property?format=json&project=${t.projectId}&id=1`);
  assert.equal(r.statusCode, 403);
  assert.equal(r.json().error, 'app_not_enabled');
  assert.equal(r.json().app, 'pm');
  r = await t.b.post(`/pm/properties?format=json&project=${t.projectId}`, { action: 'create', name: 'Locked House' });
  assert.equal(r.statusCode, 403);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_properties')).n), 0);
});

test('properties.view gates every property page, properties.edit gates writes, a viewer reads but cannot write', async () => {
  const t = await tenant();
  const p = await pm.createProperty(t.scope, { name: 'Sample House' });
  const unitId = (await pm.readProperty(t.scope, p.id)).units[0].id;
  const crew = await user(t, 'crew@example.com', 'member', ['jobs.view', 'time.edit', 'documents.view']);
  for (const [slug, qs] of [['properties', ''], ['units', ''], ['property', `&id=${p.id}`], ['unit', `&id=${unitId}`]]) {
    const r = await crew.b.get(`/pm/${slug}?format=json&project=${t.projectId}${qs}`);
    assert.equal(r.statusCode, 403, slug);
    assert.equal(r.json().denied, 'properties.view', slug);
  }
  const html = await crew.b.get(`/pm/properties?project=${t.projectId}`);
  assert.equal(html.statusCode, 403);
  assert.match(html.body, /properties\.view/);
  const reader = await user(t, 'reader@example.com', 'member', ['properties.view']);
  let r = await reader.b.post(`/pm/properties?format=json&project=${t.projectId}`, { action: 'create', name: 'Nope' });
  assert.equal(r.statusCode, 403);
  assert.match(r.json().error, /properties\.edit/);
  r = await reader.b.post(`/pm/property?format=json&project=${t.projectId}`, { action: 'update', id: String(p.id), name: 'Nope' });
  assert.equal(r.statusCode, 403);
  r = await reader.b.post(`/pm/properties?format=json&project=${t.projectId}`, { action: 'seed' });
  assert.equal(r.statusCode, 403, 'set up needs admin');
  const page = await reader.b.get(`/pm/properties?project=${t.projectId}`);
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /Add a property/, 'no form for a reader');
  const viewer = await user(t, 'viewer@example.com', 'viewer');
  r = await viewer.b.get(`/pm/properties?format=json&project=${t.projectId}`);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().extra.properties.length, 1);
  r = await viewer.b.post(`/pm/properties?format=json&project=${t.projectId}`, { action: 'create', name: 'Nope' });
  assert.equal(r.statusCode, 403, 'a viewer workspace role never writes');
  assert.deepEqual((await q('SELECT name FROM pm_properties')).map((x) => x.name), ['Sample House']);
});

test('money: without money.view the approval limit, reserve and market rent leave JSON and tables; typing one needs money.edit', async () => {
  const t = await tenant();
  const p = await pm.createProperty(t.scope, { name: 'Sample Duplex', unit_labels: 'A', approval_limit: '750', reserve: '300' });
  const unit = (await pm.readProperty(t.scope, p.id)).units[0];
  await pm.updateUnit(t.scope, { unit_id: unit.id, market_rent: '1200' });
  const mgr = await user(t, 'pmgr@example.com', 'member', ['properties.view', 'properties.edit', 'jobs.view']);
  let j = (await mgr.b.get(`/pm/properties?format=json&project=${t.projectId}`)).json();
  assert.equal(j.extra.properties[0].approval_limit_cents, null);
  assert.equal(j.extra.properties[0].reserve_cents, null);
  assert.equal(j.extra.money_hidden, true);
  assert.ok(!j.tables[0].columns.some((c) => /\$/.test(c.label)), 'no money column');
  assert.ok(!j.tables[0].rows.some((row) => 'approval_limit' in row), 'no money cell');
  j = (await mgr.b.get(`/pm/property?format=json&project=${t.projectId}&id=${p.id}`)).json();
  assert.equal(j.extra.property.approval_limit_cents, null);
  assert.equal(j.extra.property.reserve_cents, null);
  assert.equal(j.extra.units[0].market_rent_cents, null);
  j = (await mgr.b.get(`/pm/units?format=json&project=${t.projectId}`)).json();
  assert.equal(j.extra.units[0].market_rent_cents, null);
  assert.ok(!j.tables[0].rows.some((row) => 'market_rent' in row));
  let r = await mgr.b.post(`/pm/property?format=json&project=${t.projectId}`, { action: 'update', id: String(p.id), approval_limit: '1' });
  assert.equal(r.statusCode, 403);
  assert.match(r.json().error, /money\.edit/);
  r = await mgr.b.post(`/pm/property?format=json&project=${t.projectId}`, { action: 'update', id: String(p.id), notes: 'Side gate' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.equal(Number((await one('SELECT approval_limit_cents FROM pm_properties WHERE id=?', [p.id])).approval_limit_cents), 75000, 'a save without the amount keeps it');
  const html = await mgr.b.get(`/pm/property?project=${t.projectId}&id=${p.id}`);
  assert.equal(html.statusCode, 200);
  assert.doesNotMatch(html.body, /name="approval_limit"/, 'no amount input without money.edit');
  assert.doesNotMatch(html.body, /\$750/);
  const full = await user(t, 'full@example.com', 'member', ['properties.view', 'money.view']);
  assert.equal((await full.b.get(`/pm/properties?format=json&project=${t.projectId}`)).json().extra.properties[0].approval_limit_cents, 75000);
});

test('listed properties only over HTTP: the other property and its unit answer 404 in JSON and HTML, the list shows one', async () => {
  const t = await tenant();
  const a = await pm.createProperty(t.scope, { name: 'Listed House' });
  const b = await pm.createProperty(t.scope, { name: 'Other House' });
  const bUnit = (await pm.readProperty(t.scope, b.id)).units[0];
  const lead = await user(t, 'site@example.com', 'member', ['properties.view', 'properties.edit', 'properties.assigned_only']);
  let r = await t.b.post(`/pm/properties?format=json&project=${t.projectId}`, { action: 'role-properties', role_id: String(lead.roleId), property_ids: String(a.id) });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  r = await lead.b.get(`/pm/properties?format=json&project=${t.projectId}`);
  assert.deepEqual(r.json().extra.properties.map((x) => x.name), ['Listed House']);
  r = await lead.b.get(`/pm/property?format=json&project=${t.projectId}&id=${b.id}`);
  assert.equal(r.statusCode, 404);
  r = await lead.b.get(`/pm/unit?format=json&project=${t.projectId}&id=${bUnit.id}`);
  assert.equal(r.statusCode, 404);
  r = await lead.b.get(`/pm/property?project=${t.projectId}&id=${b.id}`);
  assert.equal(r.statusCode, 404);
  assert.doesNotMatch(r.body, /Other House/);
  r = await lead.b.post(`/pm/property?format=json&project=${t.projectId}`, { action: 'add-unit', id: String(b.id), label: 'X' });
  assert.equal(r.statusCode, 404);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pm_units WHERE property_id=?', [b.id])).n), 1);
  r = await lead.b.post(`/pm/properties?format=json&project=${t.projectId}`, { action: 'role-properties', role_id: String(lead.roleId), property_ids: String(b.id) });
  assert.equal(r.statusCode, 403, 'limiting roles needs admin');
});

test('money.edit without money.view: the amount inputs are not rendered and a save never wipes the amounts', async () => {
  const t = await tenant();
  const p = await pm.createProperty(t.scope, { name: 'Sample Fourplex', unit_labels: 'A', approval_limit: '750', reserve: '300' });
  const unit = (await pm.readProperty(t.scope, p.id)).units[0];
  await pm.updateUnit(t.scope, { unit_id: unit.id, market_rent: '1200' });
  const blind = await user(t, 'blind@example.com', 'member', ['properties.view', 'properties.edit', 'money.edit']);
  for (const url of [`/pm/property?project=${t.projectId}&id=${p.id}`, `/pm/unit?project=${t.projectId}&id=${unit.id}`, `/pm/properties?project=${t.projectId}`]) {
    const html = await blind.b.get(url);
    assert.equal(html.statusCode, 200, url);
    assert.doesNotMatch(html.body, /name="(approval_limit|reserve|market_rent)"/, `no amount input in ${url}`);
  }
  // Even a stale or hand-made form that posts the fields blank leaves the columns alone.
  let r = await blind.b.post(`/pm/property?format=json&project=${t.projectId}`, { action: 'update', id: String(p.id), notes: 'Gate code changed', approval_limit: '', reserve: '' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  r = await blind.b.post(`/pm/unit?format=json&project=${t.projectId}`, { action: 'update', id: String(unit.id), beds: '2', market_rent: '' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const row = await one('SELECT approval_limit_cents, reserve_cents, notes FROM pm_properties WHERE id=?', [p.id]);
  assert.equal(Number(row.approval_limit_cents), 75000);
  assert.equal(Number(row.reserve_cents), 30000);
  assert.equal(row.notes, 'Gate code changed');
  const u = await one('SELECT market_rent_cents, beds FROM pm_units WHERE id=?', [unit.id]);
  assert.equal(Number(u.market_rent_cents), 120000);
  assert.equal(Number(u.beds), 2);
});

test('linking a job off its current property needs access to that property too', async () => {
  const t = await tenant();
  const field = await import('../src/field/store.js');
  const listed = await pm.createProperty(t.scope, { name: 'Listed House' });
  const hidden = await pm.createProperty(t.scope, { name: 'Hidden House' });
  const job = await field.createJobTx(t.scope, { customer_name: 'Walk In', type: 'Repair' });
  await pm.linkJob(t.scope, { property_id: hidden.id, job_id: job.id });
  const lead = await user(t, 'lead2@example.com', 'member', ['properties.view', 'properties.edit', 'jobs.view', 'jobs.edit', 'properties.assigned_only']);
  await pm.setRoleProperties(t.scope, { role_id: lead.roleId, property_ids: String(listed.id) });
  await assert.rejects(pm.linkJob(lead.scope, { property_id: listed.id, job_id: job.id }), { statusCode: 404 });
  assert.equal(Number((await one('SELECT property_id FROM field_jobs WHERE id=?', [job.id])).property_id), hidden.id, 'the job did not move');
  await q('UPDATE field_jobs SET property_id=NULL, unit_id=NULL WHERE id=?', [job.id]);
  await pm.linkJob(lead.scope, { property_id: listed.id, job_id: job.id });
  assert.equal(Number((await one('SELECT property_id FROM field_jobs WHERE id=?', [job.id])).property_id), listed.id, 'an unlinked job links as before');
});
