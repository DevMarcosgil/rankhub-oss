// test/crm.docs-w64c.db.test.js - GHL parity W6.4 (pass 3): D-A1-136 declined contracts in the staff list and D-A1-149 duplicate a
// contract template. Both behind flags that default off (CRM_DOC_DECLINED_LIST, CRM_DOC_TEMPLATE_CLONE). Needs MariaDB:
// TEST_DATABASE_URL=.../rankhub_test_w64c node --test test/crm.docs-w64c.db.test.js. Names and addresses are example.com fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const { config } = await import('../src/config.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); setFlags(false); });

const FLAGS = ['docDeclinedList', 'docTemplateClone'];
const setFlags = (on) => { for (const f of FLAGS) config.crm[f] = on; };
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/contracts?format=json&project=${projectId}${extra}`;
  return {
    b, userId, workspaceId, projectId, scope: { workspaceId, projectId, userId },
    read: async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); },
    act: (payload) => b.post(url(), payload),
    must: async (payload) => { const r = await b.post(url(), payload); assert.equal(r.statusCode, 200, `${payload.action}: ${r.body.slice(0, 400)}`); return r.json().result; },
  };
}
async function tenant(tag) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `${tag}-owner@example.com`, password: 'longenough123', workspaceName: `WS ${tag}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CPS Kentucky', `${tag}.example`]);
  const user = async (role, perms = null) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, `${role}-${tag}-${crypto.randomBytes(3).toString('hex')}@example.com`, hashPassword('longenough123'), `${role} person`, role]);
    if (perms) { const ro = await team.createRole({ workspaceId, projectId: p.insertId, userId }, { name: `R ${r.insertId}`, permissions: perms }); await team.setUserRole({ workspaceId, projectId: p.insertId, userId }, { user_id: r.insertId, role_id: ro.id }); }
    return client(r.insertId, workspaceId, p.insertId);
  };
  return { workspaceId, projectId: p.insertId, userId, owner: client(userId, workspaceId, p.insertId), user };
}
async function prepared(t, { title = 'Service agreement', body = 'Agreement for {{contact.name}}.' } = {}) {
  const tpl = await t.owner.must({ action: 'save-template', name: title, body, category: 'Service' });
  const cid = Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Paula Manager', 'paula@example.com'])).insertId);
  const k = await t.owner.must({ action: 'create-contract', template_id: tpl.id, contact_id: cid });
  return { tpl, k };
}

test('flags default off', () => {
  for (const f of FLAGS) assert.equal(config.crm[f], false, `${f} must default off`);
});

// ---------- D-A1-136: declined shows in the staff list ----------
test('D-A1-136: flag off, the list has no decline fields; flag on, a declined contract shows the reason', async () => {
  const t = await tenant('dec');
  const { k } = await prepared(t);
  await q("UPDATE crm_contracts SET declined_at=NOW(3), decline_reason='price' WHERE id=? AND workspace_id=?", [k.id, t.workspaceId]);
  const off = await t.owner.read();
  assert.equal(off.extra.contracts[0].decline_label, undefined, 'flag off: no decline label in the list');
  assert.equal(off.extra.contracts[0].declined_at, undefined, 'flag off: no declined column in the list');
  setFlags(true);
  const on = await t.owner.read();
  const row = on.extra.contracts.find((c) => Number(c.id) === Number(k.id));
  assert.equal(row.decline_label, 'The price', 'the reason is shown in words');
  assert.ok(row.declined_at, 'declined time is in the row');
  assert.equal(row.status, 'draft', 'the stored status is unchanged; the list adds the decline');
});

test('D-A1-136: a contract that was not declined has no decline label, flag on', async () => {
  setFlags(true);
  const t = await tenant('dec2');
  await prepared(t);
  const r = await t.owner.read();
  assert.equal(r.extra.contracts[0].decline_label, '', 'no decline label without a decline');
});

test('D-A1-136: tenant isolation: another workspace and another project of the same workspace never see the contract', async () => {
  setFlags(true);
  const t = await tenant('deciso');
  const { k } = await prepared(t);
  await q("UPDATE crm_contracts SET declined_at=NOW(3), decline_reason='terms' WHERE id=?", [k.id]);
  const other = await tenant('decother');
  assert.equal((await other.owner.read()).extra.contracts.length, 0, 'other workspace sees no contracts');
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second brand', 'second.example'])).insertId);
  const second = client(t.userId, t.workspaceId, p2);
  assert.equal((await second.read()).extra.contracts.length, 0, 'other project of the same workspace sees no contracts');
});

// ---------- D-A1-149: duplicate a contract template ----------
test('D-A1-149: flag off, the duplicate action is refused and nothing is copied', async () => {
  const t = await tenant('cl0');
  const { tpl } = await prepared(t);
  const r = await t.owner.act({ action: 'clone-template', template_id: tpl.id });
  assert.notEqual(r.statusCode, 200, 'refused with the flag off');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_contract_templates WHERE workspace_id=?', [t.workspaceId]))[0].n, 1);
});

test('D-A1-149: an owner duplicates a template: the copy keeps the text, category and settings, gets its own id and a "(copy)" name', async () => {
  setFlags(true);
  const t = await tenant('cl1');
  const { tpl } = await prepared(t, { title: 'Service agreement', body: 'Work for {{contact.name}}. Pay in 30 days.' });
  const copied = await t.owner.must({ action: 'clone-template', template_id: tpl.id });
  assert.notEqual(Number(copied.id), Number(tpl.id));
  const rows = await q('SELECT id, name, category, body FROM crm_contract_templates WHERE workspace_id=? AND project_id=? ORDER BY id', [t.workspaceId, t.projectId]);
  assert.equal(rows.length, 2);
  const orig = rows.find((r) => Number(r.id) === Number(tpl.id));
  const cp = rows.find((r) => Number(r.id) === Number(copied.id));
  assert.equal(cp.name, 'Service agreement (copy)');
  assert.equal(cp.body, orig.body, 'the text is copied as it is');
  assert.equal(cp.category, 'Service');
  assert.equal(orig.name, 'Service agreement', 'the original is not changed');
});

test('D-A1-149: a long template name is cut so the copy name still fits', async () => {
  setFlags(true);
  const t = await tenant('cl2');
  const { tpl } = await prepared(t, { title: 'N'.repeat(120) });
  const copied = await t.owner.must({ action: 'clone-template', template_id: tpl.id });
  const cp = (await q('SELECT name FROM crm_contract_templates WHERE id=?', [copied.id]))[0];
  assert.ok(cp.name.length <= 120 && cp.name.endsWith(' (copy)'));
});

test('D-A1-149: a member without template rights cannot duplicate one', async () => {
  setFlags(true);
  const t = await tenant('cl3');
  const { tpl } = await prepared(t);
  const member = await t.user('member');
  const r = await member.act({ action: 'clone-template', template_id: tpl.id });
  assert.notEqual(r.statusCode, 200, 'a member is refused');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_contract_templates WHERE workspace_id=?', [t.workspaceId]))[0].n, 1, 'no copy was made');
});

test('D-A1-149: tenant isolation: another workspace and another project cannot duplicate a template', async () => {
  setFlags(true);
  const t = await tenant('cl4');
  const { tpl } = await prepared(t);
  const other = await tenant('cl5');
  assert.notEqual((await other.owner.act({ action: 'clone-template', template_id: tpl.id })).statusCode, 200, 'other workspace refused');
  const p2 = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second brand', 'second2.example'])).insertId);
  const second = client(t.userId, t.workspaceId, p2);
  assert.notEqual((await second.act({ action: 'clone-template', template_id: tpl.id })).statusCode, 200, 'other project refused');
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_contract_templates WHERE workspace_id=?', [t.workspaceId]))[0].n, 1);
});

test('D-A1-149: the templates page gets the copy flag only with the flag on', async () => {
  const t = await tenant('cl6');
  await prepared(t);
  const off = await t.owner.read('&tab=templates');
  assert.equal(off.extra.docTemplateClone, undefined, 'flag off: no copy flag in the page data');
  setFlags(true);
  assert.equal((await t.owner.read('&tab=templates')).extra.docTemplateClone, true);
});
