// test/realty-field-properties.test.js — realty field RF1 (spec "Tests", realty-field-properties): property and unit
// CRUD, a one-unit home, owners and people by role, property_id/unit_id on a job, listed-properties-only hides the rest
// (404), the seeds (Task 4) and the pages (Task 5). Every name and address is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const crm = await import('../src/crm/store.js');
const team = await import('../src/field/team.js');
const field = await import('../src/field/store.js');
const pm = await import('../src/pm/properties.js');
const access = await import('../src/pm/access.js');
const seeds = await import('../src/pm/seeds.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (uid, wid) => signSession({ uid, wid, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email = 'pm-owner@example.com') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  await setWorkspaceApps(workspaceId, ['pm'], { source: 'owner' }); // Property Management is its own app (2026-10-12)
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Rentals', `rentals-${email.split('@')[0]}.example`])).insertId;
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
// A member with its own field role; scope() is a fresh object per call.
async function member(t, email, permissions) {
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, hashPassword('longenough123'), 'Pat Example', 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: u.insertId, role_id: role.id });
  return { userId: u.insertId, roleId: role.id, scope: () => ({ workspaceId: t.workspaceId, projectId: t.projectId, userId: u.insertId }), b: createBrowser(app, { cookie: `rh_session=${session(u.insertId, t.workspaceId)}` }) };
}
const contact = (t, name) => crm.createContactTx(t.scope, { name, email: `${name.toLowerCase().replace(/\s+/g, '.')}@example.com` });

test('a single home gets one unit named Main; labels make several units; a label is unique per property in any case', async () => {
  const t = await tenant();
  const home = await pm.createProperty(t.scope, { name: '12 Example Lane', address_line1: '12 Example Lane', city: 'Richmond', state: 'ky', postal: '40475' });
  assert.equal(home.units, 1);
  const h = await pm.readProperty(t.scope, home.id);
  assert.deepEqual(h.units.map((u) => u.label), ['Main']);
  assert.equal(h.property.state, 'KY');
  assert.equal(h.property.approval_limit_cents, null, 'a blank limit stays NULL: always ask the owner');
  assert.equal(h.property.reserve_cents, 0);
  assert.match(h.units[0].qr_token, /^[a-f0-9]{32}$/);
  const duplex = await pm.createProperty(t.scope, { name: 'Sample Duplex', unit_labels: 'A\nB\na', approval_limit: '500' });
  assert.equal(duplex.units, 2, 'A and a are one label');
  const d = await pm.readProperty(t.scope, duplex.id);
  assert.deepEqual(d.units.map((u) => u.label), ['A', 'B']);
  assert.equal(d.property.approval_limit_cents, 50000);
  assert.notEqual(d.units[0].qr_token, d.units[1].qr_token);
  await assert.rejects(pm.createUnit(t.scope, { property_id: duplex.id, label: 'b' }), { statusCode: 409 });
  const main2 = await pm.createUnit(t.scope, { property_id: duplex.id, label: 'Main' });
  assert.ok(main2.id, 'Main is free on this property although the home has its own Main');
  await assert.rejects(pm.createProperty(t.scope, { name: 'Bad State', state: 'Kentucky' }), { statusCode: 400 });
  await assert.rejects(pm.createProperty(t.scope, { name: 'Bad Zip', postal: '4047' }), { statusCode: 400 });
  await assert.rejects(pm.createProperty(t.scope, { name: '' }), { statusCode: 400 });
  await assert.rejects(pm.createProperty(t.scope, { name: 'Bad Kind', kind: 'castle' }), { statusCode: 400 });
  const other = await tenant('pm-other@example.com');
  await assert.rejects(pm.readProperty(other.scope, home.id), { statusCode: 404 });
  assert.deepEqual(await pm.listProperties(other.scope), [], 'another workspace sees nothing');
});

test('property and unit edits are revision-checked, logged without amounts, and archive hides the property and its units', async () => {
  const t = await tenant();
  const p = await pm.createProperty(t.scope, { name: 'Sample Fourplex', unit_labels: '1,2,3,4' });
  let r = await pm.readProperty(t.scope, p.id);
  const up = await pm.updateProperty(t.scope, { property_id: p.id, revision: r.property.revision, status: 'both', approval_limit: '1,250.00', notes: 'Gate on the left' });
  assert.deepEqual(up.changed.sort(), ['approval_limit_cents', 'notes', 'status']);
  await assert.rejects(pm.updateProperty(t.scope, { property_id: p.id, revision: r.property.revision, name: 'Stale' }), { statusCode: 409 });
  r = await pm.readProperty(t.scope, p.id);
  assert.equal(r.property.approval_limit_cents, 125000);
  assert.equal(r.property.status, 'both');
  const log = await q("SELECT said FROM field_log WHERE project_id=? AND kind='property' ORDER BY id", [t.projectId]);
  assert.ok(log.some((l) => /changed: .*approval_limit_cents/.test(l.said)), 'the change is logged by field name');
  assert.ok(log.every((l) => !/\$|1,250|125000/.test(l.said)), 'no amount in the Job Log');
  const unit = r.units.find((u) => u.label === '2');
  await pm.updateUnit(t.scope, { unit_id: unit.id, revision: unit.revision, beds: '2', baths: '1.5', sqft: '900', market_rent: '1100', status: 'occupied' });
  const u = (await pm.readUnit(t.scope, unit.id)).unit;
  assert.deepEqual([u.beds, u.baths, u.sqft, u.market_rent_cents, u.status, u.property_name], [2, 1.5, 900, 110000, 'occupied', 'Sample Fourplex']);
  await assert.rejects(pm.updateUnit(t.scope, { unit_id: unit.id, revision: unit.revision, beds: '3' }), { statusCode: 409 });
  await assert.rejects(pm.updateUnit(t.scope, { unit_id: unit.id, baths: '1.3' }), { statusCode: 400 });
  await assert.rejects(pm.updateUnit(t.scope, { unit_id: unit.id, label: '3' }), { statusCode: 409 });
  assert.equal((await pm.listUnits(t.scope, { status: 'occupied' })).length, 1);
  await pm.archiveProperty(t.scope, { property_id: p.id });
  assert.deepEqual(await pm.listProperties(t.scope), []);
  assert.equal((await pm.listProperties(t.scope, { archived: true })).length, 1);
  assert.deepEqual(await pm.listUnits(t.scope), [], 'units of an archived property leave the list');
  await assert.rejects(pm.createUnit(t.scope, { property_id: p.id, label: '5' }), { statusCode: 409 });
  await pm.archiveProperty(t.scope, { property_id: p.id, restore: 1 });
  assert.equal((await pm.listProperties(t.scope)).length, 1);
  assert.equal((await pm.listProperties(t.scope, { search: 'fourplex' })).length, 1, 'search by name');
  assert.equal((await pm.listProperties(t.scope, { search: 'nothing like it' })).length, 0);
});

test('owners: shares add up to at most 100%, one live share per holder, an ended share frees its percent and the owner role follows it', async () => {
  const t = await tenant();
  const p = await pm.createProperty(t.scope, { name: 'Sample House' });
  const a = await contact(t, 'Olive Owner');
  const b = await contact(t, 'Bert Owner');
  const company = (await q('INSERT INTO crm_companies (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Example Holdings LLC'])).insertId;
  const sa = await pm.addOwner(t.scope, { property_id: p.id, contact_id: a.id, pct: '60', from_on: '2026-01-01' });
  await pm.addOwner(t.scope, { property_id: p.id, company_id: company, pct: '40%', from_on: '2026-01-01' });
  await assert.rejects(pm.addOwner(t.scope, { property_id: p.id, contact_id: b.id, pct: '0.01' }), (e) => e.statusCode === 400 && /100%/.test(e.message));
  await assert.rejects(pm.addOwner(t.scope, { property_id: p.id, contact_id: a.id, pct: '1', from_on: '2026-02-01' }), { statusCode: 409 });
  await assert.rejects(pm.addOwner(t.scope, { property_id: p.id, pct: '10' }), { statusCode: 400 });
  await assert.rejects(pm.addOwner(t.scope, { property_id: p.id, contact_id: b.id, pct: '101' }), { statusCode: 400 });
  let r = await pm.readProperty(t.scope, p.id);
  assert.deepEqual(r.owners.filter((o) => o.active).map((o) => [o.name, o.pct_bp, o.share]), [['Olive Owner', 6000, '60%'], ['Example Holdings LLC', 4000, '40%']]);
  assert.ok(r.people.some((x) => x.role === 'owner' && x.contact_id === a.id), 'a contact owner carries the owner role');
  await assert.rejects(pm.endOwnership(t.scope, { ownership_id: sa.id, to_on: '2025-12-31' }), { statusCode: 400 });
  await pm.endOwnership(t.scope, { ownership_id: sa.id, to_on: '2026-06-30' });
  await assert.rejects(pm.endOwnership(t.scope, { ownership_id: sa.id }), { statusCode: 409 });
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: b.id, pct: '60', from_on: '2026-07-01' });
  r = await pm.readProperty(t.scope, p.id);
  assert.ok(!r.people.some((x) => x.role === 'owner' && x.contact_id === a.id), 'an ended share drops the owner role');
  assert.ok(r.people.some((x) => x.role === 'owner' && x.contact_id === b.id));
  assert.equal(r.owners.length, 3, 'history is kept');
  assert.equal(r.owners.find((o) => o.id === sa.id).to_on, '2026-06-30');
  const list = await pm.listProperties(t.scope);
  assert.deepEqual(list[0].owners.map((o) => o.name).sort(), ['Bert Owner', 'Example Holdings LLC'], 'the list shows live owners only');
});

test('people by role: a vendor on the property, a tenant on a unit, no duplicates, owner only through a share, the unit must be on the property', async () => {
  const t = await tenant();
  const p = await pm.createProperty(t.scope, { name: 'Sample Duplex', unit_labels: 'A,B' });
  const far = await pm.createProperty(t.scope, { name: 'Elsewhere' });
  const farUnit = (await pm.readProperty(t.scope, far.id)).units[0];
  const unitA = (await pm.readProperty(t.scope, p.id)).units.find((u) => u.label === 'A');
  const v = await contact(t, 'Vera Vendor');
  const ten = await contact(t, 'Tess Tenant');
  await pm.addContactRole(t.scope, { property_id: p.id, contact_id: v.id, role: 'vendor' });
  const tr = await pm.addContactRole(t.scope, { property_id: p.id, contact_id: ten.id, role: 'tenant', unit_id: unitA.id });
  await assert.rejects(pm.addContactRole(t.scope, { property_id: p.id, contact_id: v.id, role: 'vendor' }), { statusCode: 409 });
  await assert.rejects(pm.addContactRole(t.scope, { property_id: p.id, contact_id: v.id, role: 'owner' }), { statusCode: 400 });
  await assert.rejects(pm.addContactRole(t.scope, { property_id: p.id, contact_id: v.id, role: 'landlord' }), { statusCode: 400 });
  await assert.rejects(pm.addContactRole(t.scope, { property_id: p.id, contact_id: ten.id, role: 'occupant', unit_id: farUnit.id }), { statusCode: 404 });
  assert.deepEqual((await pm.readUnit(t.scope, unitA.id)).people.map((x) => [x.name, x.role]), [['Tess Tenant', 'tenant']]);
  assert.deepEqual((await pm.readProperty(t.scope, p.id)).people.map((x) => [x.name, x.role, x.unit_label]), [['Tess Tenant', 'tenant', 'A'], ['Vera Vendor', 'vendor', null]]);
  await pm.removeContactRole(t.scope, { person_id: tr.id });
  assert.deepEqual((await pm.readUnit(t.scope, unitA.id)).people, []);
});

test('jobs on a property: a new job carries property_id and unit_id, the first owner as customer and the property pin; link and unlink; foreign or trashed jobs refused', async () => {
  const t = await tenant();
  const p = await pm.createProperty(t.scope, { name: 'Sample Duplex', address_line1: '40 Sample Ct', city: 'Richmond', state: 'KY', unit_labels: 'A,B', lat: '37.747800', lng: '-84.294600' });
  const far = await pm.createProperty(t.scope, { name: 'Elsewhere' });
  const units = (await pm.readProperty(t.scope, p.id)).units;
  await assert.rejects(pm.createPropertyJob(t.scope, { property_id: p.id, type: 'Repair' }), (e) => e.statusCode === 400 && /owner/i.test(e.message), 'no owner and no contact: refused, never an invented customer');
  const o = await contact(t, 'Olive Owner');
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: o.id, pct: '100' });
  const job = await pm.createPropertyJob(t.scope, { property_id: p.id, unit_id: units[0].id, type: 'Repair', description: 'Leaking faucet' });
  const row = await one('SELECT property_id, unit_id, contact_id, address, lat, type FROM field_jobs WHERE id=?', [job.id]);
  assert.deepEqual([Number(row.property_id), Number(row.unit_id), Number(row.contact_id)], [p.id, units[0].id, o.id]);
  assert.equal(row.address, '40 Sample Ct, Unit A, Richmond, KY');
  assert.equal(Number(row.lat), 37.7478, 'the property pin, so nothing is geocoded');
  assert.equal(row.type, 'Repair');
  assert.deepEqual((await pm.readProperty(t.scope, p.id)).jobs.map((j) => [j.id, j.unit_label]), [[job.id, 'A']]);
  assert.ok((await q("SELECT said FROM field_log WHERE job_id=? AND kind='property'", [job.id])).length, 'logged on the job');
  const plain = await field.createJobTx(t.scope, { customer_name: 'Walk In', type: 'Repair' });
  await pm.linkJob(t.scope, { property_id: p.id, job_id: plain.id, unit_id: units[1].id });
  assert.equal(Number((await one('SELECT unit_id FROM field_jobs WHERE id=?', [plain.id])).unit_id), units[1].id);
  await pm.unlinkJob(t.scope, { job_id: plain.id });
  const after0 = await one('SELECT property_id, unit_id FROM field_jobs WHERE id=?', [plain.id]);
  assert.deepEqual([after0.property_id, after0.unit_id], [null, null]);
  await assert.rejects(pm.unlinkJob(t.scope, { job_id: plain.id }), { statusCode: 409 });
  const farUnit = (await pm.readProperty(t.scope, far.id)).units[0];
  await assert.rejects(pm.linkJob(t.scope, { property_id: p.id, job_id: plain.id, unit_id: farUnit.id }), { statusCode: 404 });
  const otherProject = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Roofing', 'roofing-pm.example'])).insertId;
  const foreign = await field.createJobTx({ ...t.scope, projectId: otherProject }, { customer_name: 'Other Brand', type: 'Repair' });
  await assert.rejects(pm.linkJob(t.scope, { property_id: p.id, job_id: foreign.id }), { statusCode: 404 });
  await q('UPDATE field_jobs SET deleted_at=NOW() WHERE id=?', [plain.id]);
  await assert.rejects(pm.linkJob(t.scope, { property_id: p.id, job_id: plain.id }), { statusCode: 409 });
  await assert.rejects(pm.createPropertyJob(t.scope, { property_id: p.id, contact_id: '999999' }), { statusCode: 404 });
});

test('listed properties only: a restricted role sees the listed property, every other one is a 404, none listed sees none; owner and plain roles see all', async () => {
  const t = await tenant();
  const a = await pm.createProperty(t.scope, { name: 'Listed House' });
  const b = await pm.createProperty(t.scope, { name: 'Other House' });
  const limited = await member(t, 'limited@example.com', ['properties.view', 'properties.edit', 'jobs.view', 'properties.assigned_only']);
  const plain = await member(t, 'plain@example.com', ['properties.view']);
  assert.deepEqual(await pm.listProperties(limited.scope()), [], 'nothing listed yet: sees none');
  await pm.setRoleProperties(t.scope, { role_id: limited.roleId, property_ids: String(a.id) });
  assert.deepEqual([...(await access.visiblePropertyIds(limited.scope()))], [a.id]);
  assert.deepEqual((await pm.listProperties(limited.scope())).map((p) => p.name), ['Listed House']);
  await assert.rejects(pm.readProperty(limited.scope(), b.id), { statusCode: 404, message: 'Property not found' });
  const bUnit = (await pm.readProperty(t.scope, b.id)).units[0];
  await assert.rejects(pm.readUnit(limited.scope(), bUnit.id), { statusCode: 404, message: 'Unit not found' });
  await assert.rejects(pm.createUnit(limited.scope(), { property_id: b.id, label: 'X' }), { statusCode: 404 });
  await assert.rejects(pm.updateProperty(limited.scope(), { property_id: b.id, name: 'Mine now' }), { statusCode: 404 });
  assert.ok((await pm.listUnits(limited.scope())).every((u) => u.property_id === a.id));
  assert.equal((await pm.readProperty(limited.scope(), a.id)).property.name, 'Listed House');
  assert.equal(await access.visiblePropertyIds(plain.scope()), null, 'no restriction key: every property');
  assert.equal((await pm.listProperties(plain.scope())).length, 2);
  assert.equal((await pm.listProperties(t.scope)).length, 2, 'the owner is never restricted');
  await assert.rejects(pm.setRoleProperties(t.scope, { role_id: limited.roleId, property_ids: '999999' }), { statusCode: 404 });
  assert.deepEqual((await pm.restrictedRoles(t.scope)).map((r) => [r.name, r.property_ids]), [['Role limited@example.com', [a.id]]]);
  await pm.setRoleProperties(t.scope, { role_id: limited.roleId });
  assert.deepEqual(await pm.listProperties(limited.scope()), [], 'an empty save clears the list');
});

test('setup: six job types, the Maintenance and Turn boards with their own first status, ten starters; a replay writes nothing', async () => {
  const t = await tenant();
  for (const ty of field.PM_TYPES) assert.ok(field.typeLabels({}).includes(ty), ty);
  assert.deepEqual(field.TYPES.slice(0, 6), ['Repair', 'Reroof', 'Paint', 'Doors', 'Interior', 'Other'], 'the roofing types keep their order');
  const roof = await field.seedStarterTemplates(t.scope); // the roofing starters first: their "Final walkthrough" must not block a property starter
  assert.equal(roof.created.length, 3);
  const first = await seeds.seedPropertyManagement(t.scope);
  assert.deepEqual(first.boards.map((b) => [b.name, b.created]), [['Maintenance', true], ['Turn', true]]);
  assert.equal(seeds.PM_STARTER_TEMPLATES.length, 10);
  assert.equal(first.starters.created.length, 10);
  const wf = await q('SELECT name, job_type, is_default FROM field_workflows WHERE project_id=? ORDER BY id', [t.projectId]);
  assert.deepEqual(wf.map((w) => [w.name, Number(w.is_default)]), [['Default', 1], ['Maintenance', 0], ['Turn', 0]], 'the Default board is made first and stays the default');
  assert.deepEqual(wf.slice(1).map((w) => w.job_type), ['Maintenance', 'Turn']);
  const visible = async (name) => (await q(`SELECT s.label FROM field_statuses s JOIN field_workflows w ON w.id=s.workflow_id
    WHERE w.project_id=? AND w.name=? AND s.archived_at IS NULL AND s.hidden=0 ORDER BY s.sort, s.id`, [t.projectId, name])).map((r) => r.label);
  assert.deepEqual(await visible('Maintenance'), ['New', 'Triaged', 'Scheduled', 'In Progress', 'Waiting on owner', 'Done']);
  assert.deepEqual(await visible('Turn'), ['Notice', 'Vacant', 'Make-ready', 'Ready', 'Leased']);
  const counts = async () => Object.values(await one(`SELECT
      (SELECT COUNT(*) FROM field_workflows WHERE project_id=?) AS w,
      (SELECT COUNT(*) FROM field_statuses WHERE project_id=?) AS s,
      (SELECT COUNT(*) FROM field_statuses WHERE project_id=? AND hidden=1) AS h,
      (SELECT COUNT(*) FROM field_checklist_templates WHERE project_id=?) AS c,
      (SELECT COUNT(*) FROM field_checklist_template_items i JOIN field_checklist_templates c ON c.id=i.template_id WHERE c.project_id=?) AS i`,
    [t.projectId, t.projectId, t.projectId, t.projectId, t.projectId])).map(Number);
  const before0 = await counts();
  const again = await seeds.seedPropertyManagement(t.scope);
  assert.deepEqual(again.boards.map((b) => b.created), [false, false]);
  assert.deepEqual(again.starters.created, []);
  assert.deepEqual(await counts(), before0, 'a replay writes nothing');
  const names = (await q('SELECT name FROM field_checklist_templates WHERE project_id=?', [t.projectId])).map((r) => r.name);
  for (const s of seeds.PM_STARTER_TEMPLATES) assert.ok(names.includes(s.name), s.name);
  assert.ok(names.includes('Final walkthrough'), 'the roofing starter stays');
  for (const s of seeds.PM_STARTER_TEMPLATES) for (const [text, stage] of s.items) {
    assert.ok(text.length <= 255, `${s.name}: item too long`);
    assert.ok(stage === null || field.PHOTO_STAGES.includes(stage), `${s.name}: bad stage ${stage}`);
    assert.doesNotMatch(text, /\b(code|password|combination)\b/i, `${s.name}: no lockbox or door codes (spec decision 9)`);
  }
});

test('a Maintenance job on a property lands in New on the Maintenance board, a Turn job in Notice, a Repair job on Default', async () => {
  const t = await tenant();
  await seeds.seedPropertyManagement(t.scope);
  const p = await pm.createProperty(t.scope, { name: 'Sample House' });
  const o = await contact(t, 'Olive Owner');
  await pm.addOwner(t.scope, { property_id: p.id, contact_id: o.id, pct: '100' });
  const m = await pm.createPropertyJob(t.scope, { property_id: p.id, type: 'Maintenance', description: 'Furnace noise' });
  const tn = await pm.createPropertyJob(t.scope, { property_id: p.id, type: 'Turn' });
  const rp = await pm.createPropertyJob(t.scope, { property_id: p.id, type: 'Repair' });
  const rows = await q('SELECT j.id, j.status, w.name AS board FROM field_jobs j JOIN field_workflows w ON w.id=j.workflow_id WHERE j.id IN (?) ORDER BY j.id', [[m.id, tn.id, rp.id]]);
  assert.deepEqual(rows.map((r) => [r.board, r.status]), [['Maintenance', 'New'], ['Turn', 'Notice'], ['Default', 'Needs Bid']]);
  assert.equal(m.status, 'New');
});

test('pages: add a property by POST, set up, add an owner, start a Maintenance job from a unit, forms render and browser posts redirect', async () => {
  const t = await tenant();
  let r = await t.b.post(`/pm/properties?format=json&project=${t.projectId}`, { action: 'create', name: 'Sample Duplex', unit_labels: 'A\nB', address_line1: '40 Sample Ct', city: 'Richmond', state: 'KY' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const id = r.json().result.id;
  r = await t.b.post(`/pm/properties?format=json&project=${t.projectId}`, { action: 'seed' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.deepEqual(r.json().result.boards.map((x) => x.created), [true, true]);
  const x = (await t.b.get(`/pm/property?format=json&project=${t.projectId}&id=${id}`)).json().extra;
  assert.deepEqual(x.units.map((u) => u.label), ['A', 'B']);
  const o = await contact(t, 'Olive Owner');
  r = await t.b.post(`/pm/property?format=json&project=${t.projectId}`, { action: 'add-owner', id: String(id), contact_id: String(o.id), pct: '100' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  r = await t.b.post(`/pm/unit?format=json&project=${t.projectId}`, { action: 'new-job', id: String(x.units[0].id), type: 'Maintenance', description: 'Dripping tub' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  const job = await one('SELECT status, property_id, unit_id, contact_id FROM field_jobs WHERE id=?', [r.json().result.id]);
  assert.deepEqual([job.status, Number(job.property_id), Number(job.unit_id), Number(job.contact_id)], ['New', id, x.units[0].id, o.id]);
  r = await t.b.post(`/pm/property?project=${t.projectId}`, { action: 'add-unit', id: String(id), label: 'C' });
  assert.equal(r.statusCode, 302);
  assert.equal(r.headers.location, `/pm/property?project=${t.projectId}&id=${id}&saved=add-unit`);
  r = await t.b.post(`/pm/properties?project=${t.projectId}`, { action: 'create', name: 'Second Home' });
  assert.equal(r.statusCode, 302);
  assert.match(r.headers.location, new RegExp(`^/pm/property\\?project=${t.projectId}&id=\\d+&saved=create$`));
  for (const [url, re] of [
    [`/pm/properties?project=${t.projectId}`, /Add a property/],
    [`/pm/properties?project=${t.projectId}`, /Set up property management/],
    [`/pm/property?project=${t.projectId}&id=${id}`, /Add a unit/],
    [`/pm/property?project=${t.projectId}&id=${id}`, /Olive Owner/],
    [`/pm/units?project=${t.projectId}`, /Sample Duplex/],
    [`/pm/unit?project=${t.projectId}&id=${x.units[0].id}`, /Start a job on this unit/],
  ]) {
    const h = await t.b.get(url);
    assert.equal(h.statusCode, 200, url);
    assert.match(h.body, re, `${url} ${re}`);
  }
  assert.equal((await t.b.get(`/pm/property?format=json&project=${t.projectId}&id=999999`)).statusCode, 404);
  const csv = await t.b.get(`/pm/units?format=csv&table=0&project=${t.projectId}`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /Sample Duplex/);
});
