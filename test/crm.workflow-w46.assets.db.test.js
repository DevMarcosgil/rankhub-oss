// test/crm.workflow-w46.assets.db.test.js - GHL parity W4.6, row D-A3-024 (where a tag, form, email template or calendar is used)
// against the test database (CI). Pure rules first (usesIn), then the page: flag off has no panel and no key; flag on lists the
// live workflows that use the asset, from their drafts only, never a trashed one, never one in a folder the person may not open,
// and never another workspace's or another project's. Invented data only; nothing is sent or changed.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const assets = await import('../src/crm/workflow-assets.js');
const folders = await import('../src/crm/workflow-folders.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { config.crm.workflowAssetUsage = false; await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); config.crm.workflowAssetUsage = false; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const workflow = async (name, folder, def, { status = 'draft', deleted = false, p2 = projectId, ws = workspaceId } = {}) => (await q(
    `INSERT INTO crm_workflows (workspace_id, project_id, name, folder, status, draft_definition, trigger_type, deleted_at) VALUES (?,?,?,?,?,?,'manual',${deleted ? 'NOW()' : 'NULL'})`,
    [ws, p2, name, folder, status, JSON.stringify(def)])).insertId;
  return { workspaceId, projectId, userId, scope: { workspaceId, projectId, userId, role: 'owner', customUrl: true }, workflow, b, page: (extra = '') => b.get(`/crm/workflows?project=${projectId}&tab=admin${extra}`) };
}

test('D-A3-024 rules: a tag matches without case, an id matches as text, a trigger filter and a step both count, nothing else does', () => {
  const def = {
    trigger: { type: 'contact_tag', filters: { tag: 'VIP' } },
    steps: [
      { id: 's1', type: 'add_contact_tag', config: { tag: ' vip ' } },
      { id: 's2', type: 'draft_email', config: { template_id: '12' } },
      { id: 's3', type: 'book_appointment', config: { calendar_id: 7 } },
      { id: 's4', type: 'add_note', config: { body: 'vip in text is not a tag' } },
    ],
  };
  assert.deepEqual(assets.usesIn(def, 'tag', 'Vip'), [{ where: 'trigger', step: 0, type: 'contact_tag' }, { where: 'step', step: 1, type: 'add_contact_tag' }]);
  assert.deepEqual(assets.usesIn(def, 'template', 12), [{ where: 'step', step: 2, type: 'draft_email' }]);
  assert.deepEqual(assets.usesIn(def, 'template', '1'), []);
  assert.deepEqual(assets.usesIn(def, 'calendar', '7'), [{ where: 'step', step: 3, type: 'book_appointment' }]);
  assert.deepEqual(assets.usesIn(def, 'form', '7'), []);
  assert.deepEqual(assets.usesIn(null, 'tag', 'vip'), []);
  assert.deepEqual(assets.usesIn({ steps: [null, 'x', { type: 'add_note' }] }, 'tag', 'vip'), []);
  assert.deepEqual(assets.usesIn({ trigger: { type: 'form_submitted', filters: { form_id: '4' } } }, 'form', 4), [{ where: 'trigger', step: 0, type: 'form_submitted' }]);
});

test('D-A3-024 page: flag off has no panel and no key; flag on lists the live workflows that use it and no others', async () => {
  const a = await tenant('w46-assets@example.com');
  const hit = await a.workflow('Nurture', 'Leads', { trigger: { type: 'contact_tag', filters: { tag: 'hot' } }, steps: [] });
  await a.workflow('Gone', 'Leads', { trigger: { type: 'contact_tag', filters: { tag: 'hot' } }, steps: [] }, { deleted: true });
  await a.workflow('Other tag', 'Leads', { trigger: { type: 'contact_tag', filters: { tag: 'cold' } }, steps: [] });
  // flag off: the page has no panel, and a query for an asset changes nothing
  let r = await a.page('&asset_kind=tag&asset_value=hot');
  assert.equal(r.statusCode, 200);
  assert.doesNotMatch(r.body, /Where is it used|name="asset_kind"|name="asset_value"/);
  assert.equal(assets.assetUsageOn(), false);
  // flag on
  config.crm.workflowAssetUsage = true;
  r = await a.page('&asset_kind=tag&asset_value=HOT');
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.match(r.body, /Where is it used\?/);
  assert.match(r.body, /<strong>1<\/strong> workflow use hot\./);
  assert.match(r.body, />Nurture</);
  assert.doesNotMatch(r.body, />Gone</);
  assert.doesNotMatch(r.body, />Other tag</);
  const usage = await assets.assetUsage(a.scope, { kind: 'tag', value: 'hot' });
  assert.deepEqual(usage.workflows.map((w) => w.workflow_id), [hit]);
  // a bad request is a plain message, not an error page
  r = await a.page('&asset_kind=nope&asset_value=1');
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /Choose a tag, form, email template or calendar/);
  r = await a.page('&asset_kind=template&asset_value=abc');
  assert.match(r.body, /found by its number/);
});

test('D-A3-024: another workspace, another project and a person who may not open the folder see none of it', async () => {
  config.crm.workflowAssetUsage = true;
  const a = await tenant('w46-assets-a@example.com');
  const b = await tenant('w46-assets-b@example.com');
  await a.workflow('Secret', 'Restricted', { trigger: { type: 'contact_tag', filters: { tag: 'vip' } }, steps: [] });
  await a.workflow('Open one', 'Open', { trigger: { type: 'contact_tag', filters: { tag: 'vip' } }, steps: [] });
  const fid = (await folders.createFolder(a.scope, { name: 'Restricted' })).id;
  await q('UPDATE crm_workflow_folders SET restricted=1 WHERE id=?', [fid]);
  // another workspace
  assert.equal((await assets.assetUsage(b.scope, { kind: 'tag', value: 'vip' })).count, 0);
  // another project of the same workspace
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [a.workspaceId, 'Second', 'second.example'])).insertId;
  assert.equal((await assets.assetUsage({ ...a.scope, projectId: p2 }, { kind: 'tag', value: 'vip' })).count, 0);
  // a member who is not on the restricted folder: only the open workflow is listed
  const m = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())", [a.workspaceId, 'w46-assets-m@example.com', 'x', 'Member', 'member']);
  const member = { workspaceId: a.workspaceId, projectId: a.projectId, userId: m.insertId, role: 'member' };
  const seen = await assets.assetUsage(member, { kind: 'tag', value: 'vip' });
  assert.deepEqual(seen.workflows.map((w) => w.name), ['Open one']);
  // the owner sees both
  assert.equal((await assets.assetUsage(a.scope, { kind: 'tag', value: 'vip' })).count, 2);
  // the page for the member, through HTTP, shows no restricted name
  const mb = createBrowser(app, { cookie: `rh_session=${session(m.insertId, a.workspaceId)}` });
  const r = await mb.get(`/crm/workflows?project=${a.projectId}&tab=admin&asset_kind=tag&asset_value=vip`);
  assert.equal(r.statusCode, 200);
  assert.doesNotMatch(r.body, />Secret</);
  assert.match(r.body, />Open one</);
});
