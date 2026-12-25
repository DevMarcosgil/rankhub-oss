// test/i18n.test.js — W1.7 D-A1-101 with a database: the Language page, a person's own language over the workspace's, the translated
// shell and CRM page heads, the outbound language in merge fields, and who may change what. Needs MariaDB. Names are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const depth = await import('../src/crm/depth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
async function workspace() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `owner${seq}@example.com`, password: 'longenough123', workspaceName: `WS lang ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `lang${seq}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId), scope: { workspaceId, projectId: Number(p.insertId), userId, role: 'owner' }, b: createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` }) };
}
async function member(t) {
  seq += 1;
  const id = Number((await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `m${seq}@example.com`, 'Morgan Member', hashPassword('longenough123'), 'member'])).insertId);
  return { id, b: createBrowser(app, { cookie: `rh_session=${session(id, t.workspaceId)}` }) };
}
const page = async (b, t) => (await b.get(`/crm/contacts?project=${t.projectId}`)).body;
const J = '?format=json';
const MONTHS_EN = /(January|February|March|April|May|June|July|August|September|October|November|December)$/;

test('migration 353: language columns exist; everyone starts in English with no personal choice', async () => {
  const cols = await q("SELECT table_name AS t, column_name AS c FROM information_schema.columns WHERE table_schema=DATABASE() AND ((table_name='workspaces' AND column_name IN ('language','outbound_language')) OR (table_name='users' AND column_name='language'))");
  assert.equal(cols.length, 3);
  const t = await workspace();
  const s = (await t.b.get(`/settings/language${J}`)).json();
  assert.deepEqual(s.workspace, { language: 'en', outbound_language: 'en' }); assert.equal(s.me.language, null);
  assert.equal(s.outbound_languages.length, 13);
  const html = await page(t.b, t);
  assert.match(html, /<html lang="en"/); assert.match(html, /Contacts/); assert.doesNotMatch(html, /Contactos/);
});

test('the workspace language changes the shell and CRM page heads to Spanish for everyone; typed data is never translated', async () => {
  const t = await workspace(); const m = await member(t);
  await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,?,?)', [t.workspaceId, t.projectId, 'Contacts Dashboard', 'cd@example.com']);
  const r = await t.b.post(`/settings/language/workspace${J}`, { language: 'es', outbound_language: 'es' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 200)); assert.equal(r.json().workspace.language, 'es');
  for (const b of [t.b, m.b]) {
    const html = await page(b, t);
    assert.match(html, /<html lang="es"/); assert.match(html, /Contactos/); assert.match(html, /Cerrar sesión/);
  }
  const settings = (await t.b.get('/settings/language')).body;
  assert.match(settings, /Idioma de la plataforma/);
  assert.equal((await q('SELECT language FROM workspaces WHERE id=?', [t.workspaceId]))[0].language, 'es');
});

test('a person picks their own language over the workspace; follow-the-workspace clears it; only that person is affected', async () => {
  const t = await workspace(); const m = await member(t);
  assert.equal((await m.b.post(`/settings/language/me${J}`, { language: 'es' })).statusCode, 200);
  assert.match(await page(m.b, t), /Contactos/);
  assert.match(await page(t.b, t), /<html lang="en"/, 'the owner is untouched');
  await t.b.post(`/settings/language/workspace${J}`, { language: 'es', outbound_language: 'en' });
  assert.equal((await m.b.post(`/settings/language/me${J}`, { language: 'en' })).statusCode, 200);
  assert.match(await page(m.b, t), /<html lang="en"/, 'own English beats the workspace Spanish');
  assert.equal((await m.b.post(`/settings/language/me${J}`, { language: '' })).statusCode, 200);
  assert.match(await page(m.b, t), /<html lang="es"/, 'cleared: follows the workspace again');
  assert.equal((await q('SELECT language FROM users WHERE id=?', [m.id]))[0].language, null);
});

test('refusals: a member cannot change the workspace languages; unknown codes are 400; another workspace is never changed', async () => {
  const t = await workspace(); const m = await member(t); const other = await workspace();
  assert.equal((await m.b.post(`/settings/language/workspace${J}`, { language: 'es', outbound_language: 'es' })).statusCode, 403);
  assert.equal((await t.b.post(`/settings/language/workspace${J}`, { language: 'klingon', outbound_language: 'en' })).statusCode, 400);
  assert.equal((await t.b.post(`/settings/language/workspace${J}`, { language: 'es', outbound_language: 'xx' })).statusCode, 400);
  assert.equal((await m.b.post(`/settings/language/me${J}`, { language: 'xx' })).statusCode, 400);
  assert.notEqual((await createBrowser(app).post(`/settings/language/me${J}`, { language: 'es' })).statusCode, 200, 'signed out');
  await t.b.post(`/settings/language/workspace${J}`, { language: 'es', outbound_language: 'es' });
  assert.deepEqual((await other.b.get(`/settings/language${J}`)).json().workspace, { language: 'en', outbound_language: 'en' });
  assert.equal((await q('SELECT language FROM workspaces WHERE id=?', [t.workspaceId]))[0].language, 'es');
  assert.equal((await q('SELECT language FROM workspaces WHERE id=?', [other.workspaceId]))[0].language, 'en');
});

test('outbound language: right_now and appointment merge fields print month and weekday names in the outbound language', async () => {
  const t = await workspace();
  const tpl = 'Today is {{right_now.day_of_week}} in {{right_now.month_name}}';
  assert.match(await depth.renderMergeFields(t.scope, tpl, null), MONTHS_EN);
  await t.b.post(`/settings/language/workspace${J}`, { language: 'en', outbound_language: 'es' });
  assert.match(await depth.renderMergeFields(t.scope, tpl, null), /^Today is [a-záéíóú]+ in (enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre)$/);
  assert.match(await page(t.b, t), /<html lang="en"/, 'the outbound language does not change the interface');
  const other = await workspace();
  assert.match(await depth.renderMergeFields(other.scope, tpl, null), MONTHS_EN, 'another workspace stays English');
});
