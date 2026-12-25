// test/field.templates-autosave.db.test.js — Roofr L3 RX-w3-35: "Changes auto-saved" in the template editor, against the database.
// POST /field/templates/:id/autosave saves ONE section (title, details, option, items) through the same store call as that
// section's Save button. Needs TEST_DATABASE_URL (the pure and render parts are in test/field.templates-autosave.render.test.js).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const tpl = await import('../src/field/templates.js');
const catalog = await import('../src/field/catalog.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const save = (id, payload, project = projectId, who = b) => who.post(`/field/templates/${id}/autosave?project=${project}`, payload);
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, save };
}
async function made(a, name = 'Shingle reroof') {
  await catalog.seedJumpstart(a.scope);
  return tpl.upsertProposalTemplate(a.scope, { name, roof_kind: 'shingle', intro: 'Original intro' });
}
const row = (id) => one('SELECT name, intro, revision, workspace_id, project_id FROM field_templates WHERE id=?', [id]);

test('RX-w3-35 autosave: details save without touching the name, answer the new revision, and the next save needs it', async () => {
  const a = await tenant('as1@example.com'); const t = await made(a);
  const r = await a.save(t.id, { section: 'details', revision: t.revision, name: 'Ignored here', roof_kind: 'flat', intro: 'Typed and left alone.', terms: '', warranty: '' });
  assert.equal(r.statusCode, 200, r.body);
  const j = r.json(); assert.equal(j.ok, true); assert.equal(j.section, 'details'); assert.equal(j.revision, t.revision + 1);
  const after = await row(t.id);
  assert.equal(after.intro, 'Typed and left alone.'); assert.equal(after.name, 'Shingle reroof', 'the title is saved on its own');
  assert.equal(Number(after.revision), t.revision + 1);
  const next = await a.save(t.id, { section: 'details', revision: j.revision, intro: 'Second edit.' });
  assert.equal(next.statusCode, 200, next.body);
  assert.equal((await row(t.id)).intro, 'Second edit.');
});

test('RX-w3-35 autosave: the title is saved on its own and leaves the other fields alone', async () => {
  const a = await tenant('as2@example.com'); const t = await made(a);
  const r = await a.save(t.id, { section: 'title', revision: t.revision, name: 'Metal reroof' });
  assert.equal(r.statusCode, 200, r.body);
  const after = await row(t.id);
  assert.equal(after.name, 'Metal reroof'); assert.equal(after.intro, 'Original intro');
  const blank = await a.save(t.id, { section: 'title', revision: r.json().revision, name: '   ' });
  assert.equal(blank.statusCode, 400); assert.equal(blank.json().ok, false);
  assert.equal((await row(t.id)).name, 'Metal reroof', 'a refused title changes nothing');
});

test('RX-w3-35 autosave: one option and the items each save through their own section', async () => {
  const a = await tenant('as3@example.com'); const t = await made(a);
  const o = await a.save(t.id, { section: 'option', revision: t.revision, option: 'better', label: 'Better plus', pricing: 'margin', rate_pct: '30', description: 'Autosaved description' });
  assert.equal(o.statusCode, 200, o.body);
  const read = await tpl.readProposalTemplate(a.scope, t.id);
  assert.equal(read.options.better.label, 'Better plus'); assert.equal(read.options.better.rate_bp, 3000); assert.equal(read.options.good.rate_bp, null, 'the other options are untouched');
  const cat = (await catalog.listCatalog(a.scope, {})).find(i => i.name === 'Dump fee');
  const it = await a.save(t.id, { section: 'items', revision: o.json().revision, item_option: ['good', 'good'], item_catalog: [String(cat.id), ''], item_qty: ['2', ''], item_sort: ['1', ''] });
  assert.equal(it.statusCode, 200, it.body);
  const items = (await tpl.readProposalTemplate(a.scope, t.id)).items;
  assert.deepEqual(items.map(i => [i.option, Number(i.catalog_id), Number(i.qty_override)]), [['good', cat.id, 2]]);
  const bad = await a.save(t.id, { section: 'items', revision: it.json().revision, item_option: ['good'], item_catalog: [String(cat.id)], item_qty: ['-3'], item_sort: [''] });
  assert.equal(bad.statusCode, 400); assert.match(bad.json().error, /Quantity override/);
  assert.equal((await tpl.readProposalTemplate(a.scope, t.id)).items.length, 1, 'a refused autosave keeps the saved lines');
});

test('RX-w3-35 autosave: a stale revision (another tab saved first) is refused with 409 and nothing is written', async () => {
  const a = await tenant('as4@example.com'); const t = await made(a);
  const first = await a.save(t.id, { section: 'details', revision: t.revision, intro: 'Tab one.' });
  assert.equal(first.statusCode, 200);
  for (const payload of [{ section: 'details', intro: 'Tab two.' }, { section: 'title', name: 'Tab two name' }, { section: 'option', option: 'good', label: 'Tab two', pricing: 'margin' }, { section: 'items', item_catalog: [] }]) {
    const stale = await a.save(t.id, { ...payload, revision: t.revision });
    assert.equal(stale.statusCode, 409, stale.body); assert.equal(stale.json().ok, false);
  }
  const after = await row(t.id);
  assert.equal(after.intro, 'Tab one.'); assert.equal(after.name, 'Shingle reroof'); assert.equal(Number(after.revision), t.revision + 1);
  assert.equal((await tpl.readProposalTemplate(a.scope, t.id)).options.good.label, 'Good');
});

test('RX-w3-35 autosave: a blank revision or an unknown section is refused (it can never skip the stale check) and writes nothing', async () => {
  const a = await tenant('as5@example.com'); const t = await made(a);
  const noRev = await a.save(t.id, { section: 'title', name: 'No revision' });
  assert.equal(noRev.statusCode, 400);
  const blankRev = await a.save(t.id, { section: 'title', revision: '', name: 'Blank revision' });
  assert.equal(blankRev.statusCode, 400);
  const odd = await a.save(t.id, { section: 'create', revision: t.revision, name: 'Made by autosave' });
  assert.equal(odd.statusCode, 400);
  const dup = await a.save(t.id, { section: 'duplicate', revision: t.revision });
  assert.equal(dup.statusCode, 400);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_templates')).n), 1, 'autosave never creates a template');
  assert.equal((await row(t.id)).name, 'Shingle reroof');
});

test('RX-w3-35 autosave: another workspace, and another project of the same workspace, cannot save (404, nothing written)', async () => {
  const a = await tenant('as6a@example.com'); const b = await tenant('as6b@example.com'); const t = await made(a);
  const other = await a.save(t.id, { section: 'details', revision: t.revision, intro: 'Stolen.' }, b.projectId, b.b);
  assert.equal(other.statusCode, 404, other.body);
  const noProject = await b.save(t.id, { section: 'details', revision: t.revision, intro: 'Stolen.' });
  assert.equal(noProject.statusCode, 404, noProject.body);
  const second = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second brand', 'second.example'])).insertId;
  const sib = await a.save(t.id, { section: 'title', revision: t.revision, name: 'Stolen name' }, second);
  assert.equal(sib.statusCode, 404, sib.body);
  const after = await row(t.id);
  assert.equal(after.intro, 'Original intro'); assert.equal(after.name, 'Shingle reroof'); assert.equal(Number(after.revision), t.revision);
});

test('RX-w3-35 autosave: a Crew role (no money.edit) gets 403 and nothing is written; an archived template is refused (409)', async () => {
  const a = await tenant('as7@example.com'); const t = await made(a);
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, 'as7-crew@example.com', hashPassword('longenough123'), 'Pat Pine', 'member']);
  await team.seedDefaultRoles(a.scope);
  const crewRole = (await team.listRoles(a.scope)).find(r => r.name === 'Crew');
  await team.setUserRole(a.scope, { user_id: u.insertId, role_id: crewRole.id });
  const crew = createBrowser(app, { cookie: `rh_session=${session(u.insertId, a.workspaceId)}` });
  const denied = await a.save(t.id, { section: 'details', revision: t.revision, intro: 'Crew edit.' }, a.projectId, crew);
  assert.equal(denied.statusCode, 403, denied.body);
  assert.equal((await row(t.id)).intro, 'Original intro');
  await tpl.archiveProposalTemplate(a.scope, { template_id: t.id });
  const arch = await row(t.id);
  const frozen = await a.save(t.id, { section: 'details', revision: arch.revision, intro: 'Too late.' });
  assert.equal(frozen.statusCode, 409, frozen.body);
  assert.equal((await row(t.id)).intro, 'Original intro');
});

test('RX-w3-35: the editor page carries the status line and the script, and every Save button is still there', async () => {
  const a = await tenant('as8@example.com'); const t = await made(a);
  const html = (await a.b.get(`/field/templates?project=${a.projectId}&template=${t.id}`)).body;
  assert.match(html, /data-tpl-autosave-status data-tpl-autosave-url="\/field\/templates\/\d+\/autosave\?project=\d+"/);
  assert.ok(html.includes('field-template-autosave.js'));
  for (const section of ['details', 'option', 'items']) assert.ok(html.includes(`data-tpl-autosave="${section}"`), section);
  assert.ok(html.includes('Save template') && html.includes('Save items') && html.includes('>Save Good<') && html.includes('data-autosave-title'));
  await tpl.archiveProposalTemplate(a.scope, { template_id: t.id });
  const arch = (await a.b.get(`/field/templates?project=${a.projectId}&template=${t.id}`)).body;
  assert.ok(!arch.includes('data-tpl-autosave') && !arch.includes('field-template-autosave.js'), 'an archived template is read-only: no autosave');
});
