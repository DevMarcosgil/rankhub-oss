// test/r13-crm.templates.test.js — r13 CRM track (2026-10-06), GHL #45: saved email templates on crm_email_templates
// (table from 131, category from 136). Save (blank, from a campaign), edit details and blocks, duplicate, delete
// (confirm), filter by category, and start a campaign from a template (a copy: later template edits do not change it).
// Owner/admin only; another workspace's template is a 404. Names are fake fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/campaigns?format=json&project=${projectId}${extra}`;
  return {
    b,
    read: async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); },
    act: (payload) => b.post(url(), payload),
    must: async (payload) => { const r = await b.post(url(), payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; },
  };
}
let n = 0;
async function tenant() {
  n++;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner${n}@example.com`, password: 'longenough123', workspaceName: `WS tpl ${n}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `crm-tpl-${n}.example`]);
  return { workspaceId, projectId: p.insertId, owner: client(userId, workspaceId, p.insertId) };
}
async function addUser(t, role) {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `${role}${t.workspaceId}-${++n}@example.com`, hashPassword('longenough123'), `${role} person`, role]);
  return client(r.insertId, t.workspaceId, t.projectId);
}

test('templates: save from a campaign, edit, duplicate, filter by category, delete with confirm', async () => {
  const t = await tenant();
  const k = await t.owner.must({ action: 'save-campaign', name: 'Market update', subject: 'Richmond market this month', channel: 'email' });
  await t.owner.must({ action: 'add-block', campaign_id: k.id, block_type: 'button', label: 'See listings', url: 'https://example.com/listings' });
  const tpl = await t.owner.must({ action: 'save-email-template', from_campaign_id: k.id, name: 'Monthly market', subject: 'Market update', category: 'Newsletter' });
  const row = await one('SELECT * FROM crm_email_templates WHERE id=?', [tpl.id]);
  assert.equal(row.category, 'Newsletter');
  assert.equal(JSON.parse(row.blocks).length, 3, 'starter heading + text + the button');
  assert.equal(row.workspace_id, t.workspaceId);
  const blank = await t.owner.must({ action: 'save-email-template', name: 'CPS follow-up', category: 'Follow-up', subject: '' });
  // Edit details and a block of the template.
  await t.owner.must({ action: 'save-email-template', template_id: tpl.id, name: 'Monthly market (MGR)', subject: 'Market update', category: 'Newsletter' });
  await t.owner.must({ action: 'update-block', target: 'template', template_id: tpl.id, index: 2, label: 'See new listings', url: 'https://example.com/new' });
  const edited = await one('SELECT name, blocks, revision FROM crm_email_templates WHERE id=?', [tpl.id]);
  assert.equal(edited.name, 'Monthly market (MGR)');
  assert.equal(JSON.parse(edited.blocks)[2].label, 'See new listings');
  assert.ok(edited.revision >= 3, 'revision bumps on each edit');
  const dup = await t.owner.must({ action: 'duplicate-email-template', template_id: tpl.id });
  assert.equal(dup.name, 'Copy of Monthly market (MGR)');
  let list = await t.owner.read('&tab=templates');
  assert.equal(list.extra.templates.length, 3);
  list = await t.owner.read('&tab=templates&category=Follow-up');
  assert.deepEqual(list.extra.templates.map(x => x.id), [blank.id]);
  const page = await t.owner.b.get(`/crm/campaigns?project=${t.projectId}&tab=templates&template=${tpl.id}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /data-template="\d+"/);
  assert.match(page.body, /data-email-editor="template"/);
  assert.match(page.body, /Start a campaign from this template/);
  const noConfirm = await t.owner.act({ action: 'delete-email-template', template_id: dup.id });
  assert.equal(noConfirm.statusCode, 400);
  assert.deepEqual(await t.owner.must({ action: 'delete-email-template', template_id: dup.id, confirm: '1' }), { deleted: true, id: dup.id });
  assert.equal(await one('SELECT id FROM crm_email_templates WHERE id=?', [dup.id]), null);
  assert.ok(await one("SELECT id FROM crm_activity WHERE action='email_template.deleted' AND entity_id=?", [dup.id]), 'delete is in the activity log');
});

test('templates: start a campaign from one (a copy), new-campaign form accepts template_id; roles and tenants', async () => {
  const t = await tenant();
  const tpl = await t.owner.must({ action: 'save-email-template', name: 'Spring promo', subject: 'Spring roof check', category: 'Promotion', blocks: JSON.stringify([{ type: 'heading', text: 'Spring is here' }, { type: 'text', text: 'Hi {{contact.first_name}}' }]) });
  const k = await t.owner.must({ action: 'use-email-template', template_id: tpl.id, name: 'Spring 2026' });
  const camp = await one('SELECT name, subject, blocks, status, channel FROM crm_campaigns WHERE id=?', [k.id]);
  assert.equal(camp.name, 'Spring 2026');
  assert.equal(camp.subject, 'Spring roof check');
  assert.equal(camp.channel, 'email');
  assert.equal(JSON.parse(camp.blocks)[0].text, 'Spring is here');
  await t.owner.must({ action: 'update-block', target: 'template', template_id: tpl.id, index: 0, text: 'Changed later' });
  assert.equal(JSON.parse((await one('SELECT blocks FROM crm_campaigns WHERE id=?', [k.id])).blocks)[0].text, 'Spring is here', 'the campaign keeps its copy');
  const k2 = await t.owner.must({ action: 'save-campaign', name: 'From form', subject: 'S', channel: 'email', template_id: tpl.id });
  assert.equal(JSON.parse((await one('SELECT blocks FROM crm_campaigns WHERE id=?', [k2.id])).blocks)[0].text, 'Changed later');
  for (const role of ['member', 'viewer']) {
    const u = await addUser(t, role);
    assert.equal((await u.act({ action: 'save-email-template', name: 'x' })).statusCode, 403, role);
    assert.equal((await u.act({ action: 'duplicate-email-template', template_id: tpl.id })).statusCode, 403, role);
    assert.equal((await u.act({ action: 'delete-email-template', template_id: tpl.id, confirm: '1' })).statusCode, 403, role);
    assert.equal((await u.read('&tab=templates')).extra.templates.length, 1, `${role} reads the library`);
  }
  const other = await tenant();
  for (const a of [{ action: 'duplicate-email-template', template_id: tpl.id }, { action: 'delete-email-template', template_id: tpl.id, confirm: '1' }, { action: 'use-email-template', template_id: tpl.id }]) {
    assert.equal((await other.owner.act(a)).statusCode, 404, a.action);
  }
  assert.equal((await other.owner.read('&tab=templates')).extra.templates.length, 0);
});
