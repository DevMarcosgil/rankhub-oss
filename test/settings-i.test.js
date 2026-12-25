// test/settings-i.test.js — lane I (migration 331), database side. Needs the test database (same harness as test/field.team.test.js).
// Fixture names are fake. Nothing here sends email.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const si = await import('../src/field/settings-i.js');
const team = await import('../src/field/team.js');
const catalog = await import('../src/field/catalog.js');
const notes = await import('../src/crm/notifications.js');
const { clearProfileCache, getProfile } = await import('../src/field/workspace-profile.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); clearProfileCache(); });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  return { ...scope, scope, b };
}
async function member(t, email, role = 'member') {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, 'x', 'Pat Pine', role]);
  return { userId: r.insertId, scope: { workspaceId: t.workspaceId, projectId: t.projectId, userId: r.insertId } };
}

test('RX-13 / RX-14 / RX-15: standard roles, group toggle, reset, members from the role card', async () => {
  const t = await tenant('a@i1.example'); const m = await member(t, 'm@i1.example');
  assert.equal((await si.seedStandardRoles(t.scope)).added.length, 6);
  assert.deepEqual((await si.seedStandardRoles(t.scope)).added, [], 'second run adds nothing');
  const tech = (await team.listRoles(t.scope)).find(r => r.name === 'Field Technician');
  await si.setRoleGroup(t.scope, { role_id: tech.id, group: 'money', on: '1' });
  assert.ok((await team.listRoles(t.scope)).find(r => r.id === tech.id).permissions.includes('money.view'));
  await si.resetRole(t.scope, { role_id: tech.id });
  assert.ok(!(await team.listRoles(t.scope)).find(r => r.id === tech.id).permissions.includes('money.view'));
  assert.deepEqual(await si.setRoleMembers(t.scope, { role_id: tech.id, user_ids: [String(m.userId)] }), { role_id: tech.id, added: 1, removed: 0 });
  assert.equal((await team.permissionsFor(m.scope)).has('money.view'), false);
  assert.deepEqual((await si.setRoleMembers(t.scope, { role_id: tech.id, user_ids: [] })).removed, 1);
  await team.createRole(t.scope, { name: 'Mine', permissions: ['jobs.view'] });
  const mine = (await team.listRoles(t.scope)).find(r => r.name === 'Mine');
  await assert.rejects(si.resetRole(t.scope, { role_id: mine.id }), /no default/);
  await si.saveRoleLook(t.scope, { role_id: tech.id, color: '#112233', description: 'On the roof' });
  assert.equal((await si.roleDetails(t.scope)).get(tech.id).color, '#112233');
});

test('RX-11 / RX-12: seat cap counts members and pending invitations; several invitations at once send nothing', async () => {
  const t = await tenant('a@i2.example');
  await si.savePreferences(t.scope, { team_seat_cap: '3' });
  const r = await si.inviteMany(t.scope, { emails: 'a1@i2.example, a2@i2.example, bad', workspace_role: 'member' });
  assert.equal(r.invited.length, 2);
  assert.ok(r.invited.every(i => i.sent === false && i.link.includes('/accept-invite')));
  assert.equal(r.refused.length, 1);
  await assert.rejects(si.inviteMany(t.scope, { emails: 'a3@i2.example' }), /cap is 3/);
  await assert.rejects(team.inviteMember(t.scope, { email: 'a4@i2.example' }), /team is full/);
  await si.savePreferences(t.scope, { team_seat_cap: '' });
  assert.equal((await team.inviteMember(t.scope, { email: 'a4@i2.example' })).sent, false);
  const m = await member(t, 'm@i2.example');
  await si.saveUserProfile(m.scope, { phone: '859 555 0100', job_title: 'Estimator' });
  const list = await si.membersWithProfile(t.scope, { q: 'estimator' });
  assert.equal(list.length, 1);
  assert.equal(list[0].phone, '859 555 0100');
});

test('RX-51: the managers-only costing switch removes money permissions from non-managers', async () => {
  const t = await tenant('a@i3.example'); const m = await member(t, 'm@i3.example');
  assert.equal((await team.permissionsFor(m.scope)).has('money.view'), true);
  await si.savePreferences(t.scope, { limit_costing_to_managers: '1' });
  assert.equal((await team.permissionsFor(m.scope)).has('money.view'), false);
  assert.equal((await team.permissionsFor(t.scope)).has('money.view'), true, 'the owner keeps it');
  await si.savePreferences(t.scope, { limit_costing_to_managers: '0' });
  assert.equal((await team.permissionsFor(m.scope)).has('money.view'), true);
  await assert.rejects(si.savePreferences(m.scope, { units: 'metric' }), /admin/);
});

// What a browser sends for the Preferences form as GET /settings/company renders it, in page order; tick sets the checkbox.
async function preferencesBody(b, { tick }) {
  const page = await b.get('/settings/company');
  assert.equal(page.statusCode, 200, page.body);
  const form = page.body.match(/<form[^>]*>(?:(?!<\/form>)[\s\S])*?name="part" value="preferences"[\s\S]*?<\/form>/)[0];
  const attr = (tag, k) => (tag.match(new RegExp(`\\s${k}="([^"]*)"`)) || [])[1];
  const fields = [];
  for (const [tag] of form.matchAll(/<input\b[^>]*>|<select\b[^>]*>[\s\S]*?<\/select>|<textarea\b[^>]*>[\s\S]*?<\/textarea>/g)) {
    const name = attr(tag, 'name'); if (!name) continue;
    if (tag.startsWith('<select')) { const opts = [...tag.matchAll(/<option\b[^>]*>/g)].map(o => o[0]); fields.push([name, attr(opts.find(o => /\sselected\b/.test(o)) || opts[0], 'value')]); }
    else if (tag.startsWith('<textarea')) fields.push([name, tag.replace(/^<textarea\b[^>]*>|<\/textarea>$/g, '')]);
    else if (attr(tag, 'type') === 'checkbox') { if (tick) fields.push([name, attr(tag, 'value')]); }
    else fields.push([name, attr(tag, 'value') ?? '']);
  }
  return { form, body: new URLSearchParams(fields).toString() };
}

test('the managers-only costing box can be ticked and then unticked through the Preferences form', async () => {
  const t = await tenant('a@i3f.example');
  const post = (payload) => t.b.request({ method: 'POST', url: '/settings/company', headers: { 'content-type': 'application/x-www-form-urlencoded' }, payload });
  const saved = async () => { clearProfileCache(); return (await getProfile(t.workspaceId)).limit_costing_to_managers; };
  const { form } = await preferencesBody(t.b, { tick: false });
  const hidden = form.indexOf('<input type="hidden" name="limit_costing_to_managers" value="0">');
  assert.ok(hidden > -1 && hidden < form.indexOf('<input type="checkbox" name="limit_costing_to_managers"'), 'the page renders the hidden 0 before the box');
  await post((await preferencesBody(t.b, { tick: true })).body); // ticked: hidden 0 then the box
  assert.equal(Number(await saved()), 1);
  await post((await preferencesBody(t.b, { tick: false })).body); // unticked: only the hidden 0
  assert.equal(Number(await saved()), 0);
  await si.savePreferences(t.scope, { limit_costing_to_managers: '1' });
  await si.savePreferences(t.scope, { units: 'metric' }); // a JSON caller that leaves the field out keeps it
  assert.equal(Number(await saved()), 1);
});

test('RX-01 / RX-03 / RX-07 / RX-08 / RX-09: company profile, preferences and share defaults', async () => {
  const t = await tenant('a@i4.example');
  await si.saveCompany(t.scope, { legal_name: 'Acme Roofing LLC', license_number: 'KY-1', facebook_url: 'facebook.com/acme' });
  await si.savePreferences(t.scope, { units: 'metric', currency: 'CAD' });
  const p = await si.readProfile(t.scope);
  assert.equal(p.legal_name, 'Acme Roofing LLC'); assert.equal(p.facebook_url, 'https://facebook.com/acme'); assert.equal(p.units, 'metric'); assert.equal(p.currency, 'CAD');
  await si.saveCompany(t.scope, { city: 'Richmond' });
  assert.equal((await si.readProfile(t.scope)).legal_name, 'Acme Roofing LLC', 'a save that omits a field keeps it');
  await si.saveShareDefault(t.scope, { trigger: 'invoice_sent', emails: 'office@acme.example' });
  assert.deepEqual(await si.defaultRecipients(t.workspaceId, 'invoice_sent'), ['office@acme.example']);
  assert.equal((await si.listShareDefaults(t.scope)).find(s => s.key === 'invoice_sent').emails.length, 1);
  const page = await t.b.get('/settings/company?format=json');
  assert.equal(page.statusCode, 200, page.body);
});

test('RX-36..RX-40 / RX-44 / RX-45: catalog columns, sort, supplier filter, stats, bulk, reorder, defaults, CSV round trip, archive all', async () => {
  const t = await tenant('a@i5.example');
  await si.savePreferences(t.scope, { catalog_default_waste_pct: '10', catalog_default_tax_pct: '6' });
  const a = await catalog.upsertCatalogItem(t.scope, { name: 'Ridge cap', unit: 'bundle', coverage: 20, supplier: 'ABC' });
  const b = await catalog.upsertCatalogItem(t.scope, { name: 'Felt', unit: 'roll', coverage: 400, waste_pct: '0' });
  assert.equal(a.waste_pct, 10); assert.equal(a.tax_pct, 6); assert.equal(b.waste_pct, 0, 'a typed waste wins');
  assert.ok(/^[0-9a-f-]{36}$/.test((await catalog.readCatalogItem(t.scope, a.id)).public_id));
  const v = await si.catalogView(t.scope, { sort: 'name_desc' });
  assert.deepEqual(v.items.map(i => i.name), ['Ridge cap', 'Felt']);
  assert.equal(v.stats.items, 2); assert.equal(v.stats.with_supplier, 1);
  assert.deepEqual((await si.catalogView(t.scope, { supplier: '(none)' })).items.map(i => i.name), ['Felt']);
  assert.deepEqual((await si.saveColumns(t.scope, { columns: ['cost', 'sku'] })).columns, ['name', 'cost', 'sku']);
  await si.bulkCatalog(t.scope, { ids: [a.id, b.id], bulk: 'supplier', value: 'QXO' });
  assert.equal((await catalog.readCatalogItem(t.scope, b.id)).supplier, 'QXO');
  await si.bulkCatalog(t.scope, { ids: String(a.id), bulk: 'type', value: 'labor' });
  assert.equal((await catalog.readCatalogItem(t.scope, a.id)).type, 'labor');
  await si.reorderCatalog(t.scope, { order: `${b.id},${a.id}` });
  assert.deepEqual((await si.catalogView(t.scope, { sort: 'manual' })).items.map(i => i.name), ['Felt', 'Ridge cap']);
  // download, rename in the file, upload again: the same item is updated, not duplicated
  const csv = (await si.exportCsv(t.scope)).replace('Felt', 'Felt 30 lb');
  const prev = await catalog.importCatalogCsv(t.scope, { text: csv, apply: true });
  assert.equal(prev.counts.update, 1); assert.equal(prev.counts.new, 0);
  assert.equal((await catalog.readCatalogItem(t.scope, b.id)).name, 'Felt 30 lb');
  assert.equal((await q('SELECT COUNT(*) AS n FROM field_catalog WHERE workspace_id=?', [t.workspaceId]))[0].n, 2);
  await assert.rejects(si.archiveAll(t.scope, { confirm: 'yes' }), /Archive all/);
  assert.equal((await si.archiveAll(t.scope, { confirm: 'Archive all' })).archived, 2);
  assert.equal((await catalog.listCatalog(t.scope, { active: '1' })).length, 0);
  assert.equal((await catalog.listCatalog(t.scope, { active: '0' })).length, 2, 'archived, not deleted');
});

test('RX-05 / RX-06: the Text column is stored and one channel can be switched off for every kind', async () => {
  const t = await tenant('a@i6.example');
  const me = { workspaceId: t.workspaceId, userId: t.userId };
  await notes.savePrefs(me, { prefs_sms: '1', sms_task_overdue: '1', in_app_mention: '1', email_mention: '1' });
  const row = (await notes.getPrefs(me)).find(p => p.kind === 'task_overdue');
  assert.equal(row.sms, true);
  const r = await notes.setChannelAll(me, 'email', false);
  assert.equal(r.kinds, notes.NOTIFICATION_KINDS.length);
  const after = await notes.getPrefs(me);
  assert.ok(after.every(p => p.email === false));
  assert.equal(after.find(p => p.kind === 'mention').in_app, true, 'other channels keep their value');
  assert.equal(after.find(p => p.kind === 'task_overdue').sms, true);
  await assert.rejects(notes.setChannelAll(me, 'pigeon', false), /Channel/);
});

test('RX-47: retiring a lead source moves the contacts and jobs that used it', async () => {
  const t = await tenant('a@i7.example');
  const from = (await q('INSERT INTO crm_lead_sources (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Flyer'])).insertId;
  const to = (await q('INSERT INTO crm_lead_sources (workspace_id, project_id, name) VALUES (?,?,?)', [t.workspaceId, t.projectId, 'Referral'])).insertId;
  await q("INSERT INTO crm_contacts (workspace_id, project_id, name, source) VALUES (?,?,'Pat Pine','Flyer')", [t.workspaceId, t.projectId]);
  const r = await si.reassignLeadSource(t.scope, { source_id: from, to_source_id: to });
  assert.equal(r.contacts, 1);
  assert.equal((await one('SELECT source FROM crm_contacts WHERE workspace_id=?', [t.workspaceId])).source, 'Referral');
  assert.ok((await one('SELECT archived_at FROM crm_lead_sources WHERE id=?', [from])).archived_at);
  await assert.rejects(si.reassignLeadSource(t.scope, { source_id: to, to_source_id: to }), /different/);
});

test('catalog CSV download route returns the import header', async () => {
  const t = await tenant('a@i8.example');
  await catalog.upsertCatalogItem(t.scope, { name: 'Nails', unit: 'box', coverage: 1 });
  const r = await t.b.get(`/field/catalog/export.csv?project=${t.projectId}`);
  assert.equal(r.statusCode, 200, r.body);
  assert.ok(r.body.startsWith('uuid,name,type,'));
  assert.ok(r.body.includes('Nails'));
});

test('RX-27: change the sign-in email with a code sent to the new address', async () => {
  const { requestEmailChange, confirmEmailChange } = await import('../src/account-email.js');
  const t = await tenant('a@i9.example');
  const me = { workspaceId: t.workspaceId, userId: t.userId };
  const sent = [];
  const mailer = async (m) => { sent.push(m); return { sent: true }; };
  await assert.rejects(requestEmailChange(me, { new_email: 'new@i9.example', password: 'wrong-password-123' }, { mailer }), /password/);
  assert.equal(sent.length, 0);
  await requestEmailChange(me, { new_email: 'New@i9.example', password: 'longenough123' }, { mailer, code: '424242' });
  assert.equal(sent[0].to, 'new@i9.example'); assert.ok(sent[0].text.includes('424242'));
  assert.equal((await one('SELECT email FROM users WHERE id=?', [t.userId])).email, 'a@i9.example', 'unchanged until the code is typed');
  await assert.rejects(confirmEmailChange(me, { code: '000000' }), /not right/);
  assert.deepEqual(await confirmEmailChange(me, { code: '424242' }), { email: 'new@i9.example' });
  assert.equal((await one('SELECT email FROM users WHERE id=?', [t.userId])).email, 'new@i9.example');
  await assert.rejects(requestEmailChange(me, { new_email: 'x@i9.example', password: 'longenough123' }, { mailer: async () => ({ sent: false }) }), /not set up to send/);
});
