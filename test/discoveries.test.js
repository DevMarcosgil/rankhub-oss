import { browserRequest } from './helpers.js';
// Discoveries mirror: parser fixture, sync/upsert, app_status survives a re-sync, id allocation,
// file write-back (local only), owner-only routes and the Reports > Discoveries page.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const disc = await import('../src/discoveries.js');
const { parseDiscoveries, syncDiscoveries, listDiscoveries, setStatus, addDiscovery, nextId, deps } = disc;

const FIXTURE = `# Discoveries log

Status: \`open\` -> \`building\` -> \`done\`.

| ID | Date | Kind | Discovery | Source | Action | Status |
|---|---|---|---|---|---|---|
| D-001 | 2026-09-29 | data | Backlink index holds 6 links; Semrush shows 295. | backlinks/summary | DATA-BRIDGE B1 | open |
| D-002 | 2026-09-29 | insight | Profiles are ~100% spam links (.shop/.online). Pipe \\| inside a cell. | Semrush + DataForSEO | disavow file | building |
| D-015 | 2026-09-29 | trap | GBP posting API still 429. | memory gbp-api-application | GBP Audit page | done |

Add rows at the bottom; never renumber.
`;

let app;
let tmpDir;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-disc-'));
});
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); fs.rmSync(tmpDir, { recursive: true, force: true }); });
beforeEach(async () => { await resetTables(); deps.file = path.join(tmpDir, 'DISCOVERIES.md'); fs.writeFileSync(deps.file, FIXTURE); });

test('parseDiscoveries reads 3 rows from the fixture with the right fields (escaped pipe kept)', () => {
  const rows = parseDiscoveries(FIXTURE);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.id), ['D-001', 'D-002', 'D-015']);
  assert.equal(rows[0].kind, 'data');
  assert.equal(rows[0].status, 'open');
  assert.equal(rows[0].date, '2026-09-29');
  assert.equal(rows[0].source, 'backlinks/summary');
  assert.equal(rows[0].action, 'DATA-BRIDGE B1');
  assert.match(rows[1].discovery, /Pipe \| inside a cell/);
  assert.equal(rows[1].status, 'building');
  assert.equal(rows[2].kind, 'trap');
  assert.equal(rows[2].status, 'done');
  assert.equal(parseDiscoveries('no table here').length, 0);
  assert.equal(nextId(['D-001', 'D-015', 'D-002']), 'D-016');
  assert.equal(nextId([]), 'D-001');
});

test('syncDiscoveries upserts by ID; an app edit persists across a re-sync while file fields refresh', async () => {
  const r1 = await syncDiscoveries();
  assert.equal(r1.parsed, 3);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM discoveries')).n), 3);
  const st = await setStatus('D-001', 'done', 'abc1234');
  assert.equal(st.ok, true);
  assert.equal(st.wroteFile, true, 'NODE_ENV=test and the fixture is writable');
  assert.match(fs.readFileSync(deps.file, 'utf8'), /<!-- status D-001 -> done \(abc1234\)/);
  // The file changes the discovery text and status of D-001; the app status must survive.
  fs.writeFileSync(deps.file, FIXTURE.replace('Backlink index holds 6 links; Semrush shows 295.', 'Backlink index holds 7 links now.').replace('| DATA-BRIDGE B1 | open |', '| DATA-BRIDGE B1 | building |'));
  const r2 = await syncDiscoveries();
  assert.equal(r2.parsed, 3);
  const row = await one('SELECT * FROM discoveries WHERE id = "D-001"');
  assert.equal(row.discovery, 'Backlink index holds 7 links now.');
  assert.equal(row.status, 'building', 'file status refreshed');
  assert.equal(row.app_status, 'done', 'app status untouched by the sync');
  assert.equal(row.commit_hash, 'abc1234');
  const list = await listDiscoveries({});
  assert.equal(list.find((r) => r.id === 'D-001').effective, 'done');
  assert.equal((await listDiscoveries({ tab: 'done' })).length, 2);
  assert.equal((await listDiscoveries({ kind: 'trap' })).length, 1);
  assert.equal((await listDiscoveries({ status: 'building' })).length, 1, 'D-002 only; D-001 is effectively done');
  // bad ids / statuses are refused
  assert.equal((await setStatus('D-999', 'done')).ok, false);
  assert.equal((await setStatus('D-001', 'nonsense')).ok, false);
});

test('addDiscovery allocates D-016 after D-015 and writes the markdown row after the last table row (local only)', async () => {
  await syncDiscoveries();
  const a = await addDiscovery({ kind: 'gap', discovery: 'Semrush has a Topics rail | we do not', source: 'Keyword Magic', action: 'G19', status: 'open' });
  assert.equal(a.ok, true);
  assert.equal(a.id, 'D-016');
  assert.equal(a.wroteFile, true);
  const md = fs.readFileSync(deps.file, 'utf8');
  const lines = md.split('\n');
  const i15 = lines.findIndex((l) => l.startsWith('| D-015 '));
  assert.ok(i15 >= 0);
  assert.match(lines[i15 + 1], /^\| D-016 \| \d{4}-\d{2}-\d{2} \| gap \| Semrush has a Topics rail \\\| we do not \| Keyword Magic \| G19 \| open \|$/);
  assert.match(lines[i15 + 2], /^$/, 'the table is still followed by the blank line');
  assert.equal(parseDiscoveries(md).length, 4, 'the file re-parses with the new row');
  assert.equal((await addDiscovery({ discovery: '   ' })).ok, false);
  // production never touches the file
  const env = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const b = await addDiscovery({ kind: 'data', discovery: 'prod row' });
    assert.equal(b.id, 'D-017');
    assert.equal(b.wroteFile, false);
    assert.equal((await setStatus('D-017', 'parked')).wroteFile, false);
  } finally { process.env.NODE_ENV = env; }
  assert.equal(parseDiscoveries(fs.readFileSync(deps.file, 'utf8')).length, 4, 'file unchanged in production');
});

test('Reports > Discoveries page: tabs, filters, owner forms; POST routes are owner-only', async () => {
  await syncDiscoveries();
  const res0 = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'o@example.com', password: 'longenough123', name: 'Owner', workspace: 'O Co' } });
  const cookie = cookieFrom(res0);
  await q('UPDATE workspaces SET plan = "internal"'); // This report contains private operator knowledge.
  let r = await app.inject({ method: 'GET', url: '/reports/discoveries', headers: { cookie } });
  assert.equal(r.statusCode, 200);
  assert.match(r.body, /D-001/);
  assert.match(r.body, /Add discovery<[/]h3>/);
  assert.match(r.body, /Source:/);
  const vm = (await app.inject({ method: 'GET', url: '/reports/discoveries?format=json', headers: { cookie } })).json();
  assert.equal(vm.state, 'ok');
  assert.deepEqual(vm.tabs.map((t) => `${t.key}:${t.count}`), ['all:3', 'open:1', 'building:1', 'done:1', 'parked:0', 'opportunities:0']);
  const done = (await app.inject({ method: 'GET', url: '/reports/discoveries?tab=done&format=json', headers: { cookie } })).json();
  assert.deepEqual(done.tables[0].rows.map((x) => x.id), ['D-015']);
  const kind = (await app.inject({ method: 'GET', url: '/reports/discoveries?kind=insight&format=json', headers: { cookie } })).json();
  assert.deepEqual(kind.tables[0].rows.map((x) => x.id), ['D-002']);

  // owner: status + add
  r = await browserRequest(app, { method: 'POST', url: '/reports/discoveries/D-002/status', headers: { cookie }, payload: { app_status: 'done', commit_hash: 'deadbee', back: '/reports/discoveries?tab=done' } });
  assert.equal(r.statusCode, 302);
  assert.equal(r.headers.location, '/reports/discoveries?tab=done');
  assert.equal((await one('SELECT app_status FROM discoveries WHERE id = "D-002"')).app_status, 'done');
  r = await browserRequest(app, { method: 'POST', url: '/reports/discoveries/add', headers: { cookie }, payload: { kind: 'insight', discovery: 'Added from the app', source: 'test', action: 'none', status: 'open' } });
  assert.equal(r.statusCode, 302);
  assert.match(r.headers.location, /added=D-016/);
  assert.ok(await one('SELECT id FROM discoveries WHERE id = "D-016"'));
  r = await browserRequest(app, { method: 'POST', url: '/reports/discoveries/D-404/status', headers: { cookie }, payload: { app_status: 'done' } });
  assert.equal(r.statusCode, 400);

  // a member (non-owner) cannot edit
  const ws = await one('SELECT workspace_id FROM users WHERE email = "o@example.com"');
  await q('UPDATE users SET role = "member" WHERE email = "o@example.com"');
  r = await browserRequest(app, { method: 'POST', url: '/reports/discoveries/D-001/status', headers: { cookie }, payload: { app_status: 'parked' } });
  assert.equal(r.statusCode, 403);
  r = await browserRequest(app, { method: 'POST', url: '/reports/discoveries/add', headers: { cookie }, payload: { kind: 'data', discovery: 'nope' } });
  assert.equal(r.statusCode, 403);
  assert.ok(ws);
  // and the page hides the forms
  r = await app.inject({ method: 'GET', url: '/reports/discoveries', headers: { cookie } });
  assert.doesNotMatch(r.body, /Add discovery<[/]h3>/);
  assert.match(r.body, /owner-only/);
  // logged out -> redirect
  r = await browserRequest(app, { method: 'POST', url: '/reports/discoveries/D-001/status', payload: { app_status: 'done' } });
  assert.equal(r.statusCode, 302);
});
