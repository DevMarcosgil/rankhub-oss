// BUG-057 (unblocks CFG-006): owner-only "Delete test project". Every table with a project_id is seeded for the doomed
// project and for a project that must survive (rows built from the live schema, so a table added later is covered);
// after the purge, 0 rows are left for the doomed project in every one of them and the other project is untouched.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const purge = await import('../src/project-purge.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function owner() {
  const browser = createBrowser(app);
  await browser.post('/signup', { email: 'owner@example.com', password: 'longenough123', name: 'Owner', workspace: 'Co' });
  const user = await one('SELECT id, workspace_id FROM users WHERE email = "owner@example.com"');
  const mk = async (name, domain) => (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, ?, ?)', [user.workspace_id, name, domain])).insertId;
  return { browser, user, doomed: await mk('TEST e2e (safe to delete)', 'test-e2e.example'), keep: await mk('Acme Roofing', 'acmeroofing.example') };
}

// One row per table for a project, values filled from the column types.
// One row in table t, values filled from the column types; `fixed` sets columns (project_id, a parent id).
async function seedRow(db, t, fixed, workspaceId) {
  const cols = await q("SELECT COLUMN_NAME AS c, DATA_TYPE AS dt, COLUMN_TYPE AS ct, CHARACTER_MAXIMUM_LENGTH AS len FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND IS_NULLABLE = 'NO' AND COLUMN_DEFAULT IS NULL AND EXTRA NOT LIKE '%auto_increment%' AND EXTRA NOT LIKE '%GENERATED%'", [db, t]);
  const names = Object.keys(fixed).map((c) => `\`${c}\``); const vals = Object.values(fixed);
  for (const { c, dt, ct, len } of cols) {
    if (c in fixed) continue;
    names.push(`\`${c}\``);
    const rnd = crypto.randomBytes(8).toString('hex');
    if (c === 'workspace_id') vals.push(workspaceId);
    else if (/int|decimal|float|double|bit/.test(dt)) vals.push(/^tinyint\(1\)/.test(ct) ? 0 : Math.floor(Math.random() * 1e6) + 1);
    else if (/date|time/.test(dt)) vals.push(new Date());
    else if (dt === 'json') vals.push('{}');
    else if (dt === 'enum' || dt === 'set') vals.push(ct.match(/'([^']*)'/)[1]);
    else if (/blob|binary/.test(dt)) vals.push(Buffer.from(rnd.slice(0, Math.min(16, Number(len) || 16))));
    else vals.push(rnd.slice(0, Math.max(1, Math.min(16, Number(len) || 16))));
  }
  try { await q(`INSERT INTO \`${t}\` (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, vals); return true; } catch { return false; }
}
// One row per project_id table for a project.
async function seedAll(projectId, workspaceId, { skip = [] } = {}) {
  const tables = await purge.projectTables();
  const db = (await one('SELECT DATABASE() AS db')).db;
  const seeded = [];
  for (const t of tables) if (!skip.includes(t) && await seedRow(db, t, { project_id: projectId }, workspaceId)) seeded.push(t);
  return { tables, seeded };
}
// One child row per NAMED_CHILDREN link pointing at this project's parent row.
async function seedChildren(projectId, workspaceId) {
  const db = (await one('SELECT DATABASE() AS db')).db;
  const out = [];
  for (const l of purge.NAMED_CHILDREN) {
    const par = await one(`SELECT id FROM \`${l.parent}\` WHERE project_id = ? LIMIT 1`, [projectId]).catch(() => null);
    if (par && await seedRow(db, l.child, { [l.col]: par.id }, workspaceId)) out.push({ ...l, parentId: par.id });
  }
  return out;
}
const countFor = async (tables, pid) => { let n = 0; const left = []; for (const t of tables) { const r = await one(`SELECT COUNT(*) AS n FROM \`${t}\` WHERE project_id = ?`, [pid]); if (Number(r.n)) { n += Number(r.n); left.push(t); } } return { n, left }; };

test('BUG-057: owner purge deletes every project-scoped row, keeps the other project', async () => {
  const s = await owner();
  // The page first: the generic rows below are junk (a sealed-credential column holds random text), so pages that
  // read them are checked before seeding and the purge itself is called as JSON.
  const page = await s.browser.get('/settings/projects');
  assert.equal(page.statusCode, 200, `settings page answered ${page.statusCode}: ${page.body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 800)}`);
  assert.match(page.body, /Delete test project/);
  assert.match(page.body, /TEST e2e \(safe to delete\)/);

  // project_connections holds sealed credentials that every page of the project unseals; a junk row there makes any
  // request for it fail by design, so it is seeded only after the HTTP checks, before the final purge.
  const SEALED = ['project_connections'];
  const a = await seedAll(s.doomed, s.user.workspace_id, { skip: SEALED });
  await seedAll(s.keep, s.user.workspace_id, { skip: SEALED });
  const kidsDoomed = await seedChildren(s.doomed, s.user.workspace_id);
  const kidsKeep = await seedChildren(s.keep, s.user.workspace_id);
  assert.ok(kidsDoomed.length >= 8, `child rows seeded for ${kidsDoomed.length} links`);
  assert.ok(a.tables.length >= 40, `${a.tables.length} tables carry project_id`);
  assert.ok(a.seeded.length >= Math.floor(a.tables.length * 0.8), `seeded ${a.seeded.length} of ${a.tables.length}`);
  await q('INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?, ?, "0")', [s.user.workspace_id, `drive_mirror.project.${s.doomed}`]);
  const keepBefore = await countFor(a.tables, s.keep);

  let res = await s.browser.post(`/settings/projects/${s.doomed}/purge`, { confirm_name: 'TEST e2e' }, { accept: 'application/json' });
  assert.equal(res.statusCode, 400, 'the typed name must match exactly');
  assert.ok((await countFor(a.tables, s.doomed)).n > 0, 'nothing deleted on a wrong name');

  for (const pid of [s.doomed, s.keep]) await q('INSERT INTO project_connections (workspace_id, project_id, kind, encrypted_config) VALUES (?, ?, "test", "{}")', [s.user.workspace_id, pid]);
  const keepAll = await countFor(a.tables, s.keep);
  assert.ok(keepAll.left.includes('project_connections'));
  const out = await purge.purgeProject({ auth: { kind: 'session', user: { role: 'owner' }, workspace: { id: s.user.workspace_id } }, projectId: s.doomed, confirmName: 'TEST e2e (safe to delete)' });
  assert.equal(out.ok, true, out.error);
  assert.ok(out.deleted.some((d) => d.table === 'projects' && d.rows === 1));
  assert.ok(out.deleted.some((d) => d.table === 'project_connections'));
  const after = await countFor(a.tables, s.doomed);
  assert.equal(after.n, 0, `rows left in ${after.left.join(', ')}`);
  assert.equal(await one('SELECT id FROM projects WHERE id = ?', [s.doomed]), null);
  assert.equal(await one('SELECT k FROM field_workspace_kv WHERE k = ?', [`drive_mirror.project.${s.doomed}`]), null);
  assert.deepEqual(await countFor(a.tables, s.keep), keepAll, 'the other project is untouched');
  void keepBefore;
  assert.ok(await one('SELECT id FROM projects WHERE id = ?', [s.keep]));
  // Child tables with no project_id: the purged project's children are gone, the other project's stay.
  for (const k of kidsDoomed) assert.equal((await one(`SELECT COUNT(*) AS n FROM \`${k.child}\` WHERE \`${k.col}\` = ?`, [k.parentId])).n, 0, `${k.child}.${k.col} left`);
  for (const k of kidsKeep) assert.ok((await one(`SELECT COUNT(*) AS n FROM \`${k.child}\` WHERE \`${k.col}\` = ?`, [k.parentId])).n > 0, `${k.child} of the kept project`);
});

test('BUG-057: refused for non-owners, API keys, other workspaces, sheet sync on and Drive mirroring on', async () => {
  const s = await owner();
  const ws = { id: s.user.workspace_id };
  const name = 'TEST e2e (safe to delete)';
  let r = await purge.purgeProject({ auth: { kind: 'session', user: { role: 'admin' }, workspace: ws }, projectId: s.doomed, confirmName: name });
  assert.equal(r.status, 403);
  r = await purge.purgeProject({ auth: { kind: 'api-key', user: { role: 'owner' }, workspace: ws }, projectId: s.doomed, confirmName: name });
  assert.equal(r.status, 403);
  r = await purge.purgeProject({ auth: { kind: 'session', user: { role: 'owner' }, workspace: { id: ws.id + 999 } }, projectId: s.doomed, confirmName: name });
  assert.equal(r.status, 404);
  await q('INSERT INTO field_sync_settings (workspace_id, project_id, enabled) VALUES (?, ?, 1)', [ws.id, s.doomed]);
  r = await purge.purgeProject({ auth: { kind: 'session', user: { role: 'owner' }, workspace: ws }, projectId: s.doomed, confirmName: name });
  assert.equal(r.status, 409);
  assert.match(r.error, /sheet sync/i);
  await q('UPDATE field_sync_settings SET enabled = 0');
  await q('INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?, ?, "1")', [ws.id, `drive_mirror.project.${s.doomed}`]);
  r = await purge.purgeProject({ auth: { kind: 'session', user: { role: 'owner' }, workspace: ws }, projectId: s.doomed, confirmName: name });
  assert.equal(r.status, 409);
  assert.match(r.error, /Drive/);
  assert.ok(await one('SELECT id FROM projects WHERE id = ?', [s.doomed]), 'still there');
  // the page shows it locked
  const page = await s.browser.get('/settings/projects');
  assert.match(page.body, /locked/);
});

test('BUG-057: the Settings > Projects form deletes over HTTP and reports the rows', async () => {
  const s = await owner();
  await q('INSERT INTO keywords (project_id, keyword) VALUES (?, "roof repair"), (?, "roof repair")', [s.doomed, s.keep]);
  const res = await s.browser.post(`/settings/projects/${s.doomed}/purge`, { confirm_name: 'TEST e2e (safe to delete)' });
  assert.equal(res.statusCode, 200, res.body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 600));
  assert.match(res.body, /Deleted project "TEST e2e \(safe to delete\)"/);
  assert.equal((await one('SELECT COUNT(*) AS n FROM keywords WHERE project_id = ?', [s.doomed])).n, 0);
  assert.equal((await one('SELECT COUNT(*) AS n FROM keywords WHERE project_id = ?', [s.keep])).n, 1);
});
