// App Factory server-side store (Phase 6.1 follow-up, 2026-12-24) — the
// factory work records live in the production database (migration 931) when
// FACTORY_DB_PATH is unset, so a deployed workspace can use apps/factory
// without the app.db file ever existing on the host:
//   (a) production-shaped config (no FACTORY_DB_PATH) serves reads AND
//       writes from the DB store — no `needs` state;
//   (b) the one-shot import moves the app.db board (fixture shaped like the
//       live board: 2 ideas / 6 specs / 75 items) with counts matching and
//       spec→idea links remapped to the new row ids;
//   (c) the import is idempotent — a second run adds no rows;
//   (d) REST ⇄ MCP parity + cross-transport write round trips re-proven
//       against the DB store (the Phase 6.1 proofs, new backend);
//   (e) project confinement: a second project in the same workspace sees
//       none of the imported records.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

for (const flag of ['RUNTIME', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'DELEGATE', 'ORG']) process.env['HARNESS_' + flag] = '1';
process.env.HARNESS_SIGNING_KEY = 'factorydb-lab-only';
// Production-shaped: the whole point is that this env var is NOT set.
delete process.env.FACTORY_DB_PATH;

const DDL = `
CREATE TABLE ideas (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, pitch TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'explore', notes TEXT NOT NULL DEFAULT '', campaign_id INTEGER,
  sort INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE specs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, content TEXT NOT NULL,
  idea_id INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'todo', sort INTEGER NOT NULL DEFAULT 0,
  meta TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL
);`;

// Fixture shaped like the live Idea to Launch board at the Phase 6.1 gate:
// 2 ideas, 6 specs (id 5 = Phase 4, id 6 = Phase 6), 75 items.
function fixtureBoardFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-board-'));
  const file = path.join(dir, 'app.db');
  const db = new DatabaseSync(file);
  db.exec(DDL);
  const ts = 1766534400000;
  const idea = db.prepare('INSERT INTO ideas (id,title,pitch,stage,notes,campaign_id,sort,created_at) VALUES (?,?,?,?,?,?,?,?)');
  idea.run(1, 'Idea to Launch', 'apps from ideas', 'build', '', null, 1, ts);
  idea.run(2, 'Second Brain Ingest', 'notes become apps', 'research', '', null, 2, ts);
  const spec = db.prepare('INSERT INTO specs (id,title,content,idea_id,created_at) VALUES (?,?,?,?,?)');
  const specTitles = ['Phase 0 — Groundwork', 'Phase 1 — Records', 'Phase 2 — Runners', 'Phase 3 — Drafting',
    'Phase 4 — Non-Blocking Stage Engine', 'Phase 6 — Agent Developer Platform'];
  specTitles.forEach((title, i) => spec.run(i + 1, title, `content ${i + 1}`, (i % 2) + 1, ts));
  const item = db.prepare('INSERT INTO items (id,kind,title,body,status,sort,meta,created_at) VALUES (?,?,?,?,?,?,?,?)');
  const kinds = ['station', 'role', 'asset', 'research', 'phase', 'decision', 'engine_phase'];
  const statuses = ['done', 'doing', 'todo', 'planned'];
  const perKind = {};
  for (let i = 1; i <= 75; i++) {
    const kind = kinds[(i - 1) % kinds.length];
    perKind[kind] = (perKind[kind] || 0) + 1;
    item.run(i, kind, `Board item ${i}`, `body ${i}`, statuses[(i - 1) % statuses.length], perKind[kind], '{}', ts);
  }
  db.close();
  return file;
}

const { dbAvailable, resetTables } = await import('./helpers.js');
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { readBoardFile, importBoard } = await import('../src/apps/factory-import.js');

test('apps/factory DB store: import, parity, idempotency, confinement — no FACTORY_DB_PATH', async (t) => {
  assert.ok(await dbAvailable());
  await resetTables();
  const app = await buildApp({ logger: false });
  t.after(async () => { await app.close(); await closePool(); });

  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'factorydb@example.com', password: 'longenough123', workspaceName: 'Factory DB test', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const projectA = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Board','board.example')", [workspaceId])).insertId);
  const projectB = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Other','other.example')", [workspaceId])).insertId);

  const agent = await createKey({ workspaceId, userId, name: 'factorydb-agent', maxSpendUsdMonth: 0, scopes: ['read', 'run', 'write', 'tool:apps/factory', 'tool:harness/brief'] });
  const H = { authorization: 'Bearer ' + agent.raw };
  const rest = (url, payload, headers = H) => app.inject({ method: 'POST', url, headers, payload });
  const rpc = async (method, params, headers = H) => {
    const r = await app.inject({ method: 'POST', url: '/mcp', headers: { ...headers, accept: 'application/json, text/event-stream', 'content-type': 'application/json' }, payload: { jsonrpc: '2.0', id: 1, method, params } });
    assert.equal(r.statusCode, 200);
    return r.json().result;
  };
  const mcpCall = async (name, args, headers = H) => {
    const result = await rpc('tools/call', { name, arguments: args }, headers);
    const text = result.content?.[0]?.text || '';
    let body = null;
    try { body = JSON.parse(text); } catch { body = { text }; }
    return { isError: result.isError === true, body };
  };
  const restBrief = async (session, project) => {
    const r = await rest('/api/v1/tools/harness/brief', { project, session });
    assert.equal(r.statusCode, 200, r.body.slice(0, 300));
    return r.json().brief_receipt;
  };

  // ---- (b) import the fixture board into project A -------------------------
  const board = readBoardFile(fixtureBoardFile());
  assert.equal(board.ideas.length, 2);
  assert.equal(board.specs.length, 6);
  assert.equal(board.items.length, 75);
  const counts = await importBoard({ workspaceId, projectId: projectA }, board);
  assert.deepEqual(counts, { ideas: 2, specs: 6, items: 75 });
  const dbCounts = async (project) => ({
    ideas: Number((await q('SELECT COUNT(*) AS c FROM factory_ideas WHERE workspace_id = ? AND project_id = ?', [workspaceId, project]))[0].c),
    specs: Number((await q('SELECT COUNT(*) AS c FROM factory_specs WHERE workspace_id = ? AND project_id = ?', [workspaceId, project]))[0].c),
    items: Number((await q('SELECT COUNT(*) AS c FROM factory_items WHERE workspace_id = ? AND project_id = ?', [workspaceId, project]))[0].c),
  });
  assert.deepEqual(await dbCounts(projectA), { ideas: 2, specs: 6, items: 75 });
  // Spec→idea links remapped: in the fixture, spec 6 points at source idea 2
  // and spec 5 at source idea 1; the DB rows must point at the DB ideas
  // carrying those source_ids.
  const ideaDbId = async (sourceId) => Number((await q('SELECT id FROM factory_ideas WHERE workspace_id = ? AND project_id = ? AND source_id = ?', [workspaceId, projectA, sourceId]))[0].id);
  const specIdea = async (sourceId) => Number((await q('SELECT idea_id FROM factory_specs WHERE workspace_id = ? AND project_id = ? AND source_id = ?', [workspaceId, projectA, sourceId]))[0].idea_id);
  assert.equal(await specIdea(6), await ideaDbId(2));
  assert.equal(await specIdea(5), await ideaDbId(1));

  // ---- (c) idempotent re-import ---------------------------------------------
  const counts2 = await importBoard({ workspaceId, projectId: projectA }, board);
  assert.deepEqual(counts2, { ideas: 2, specs: 6, items: 75 });
  assert.deepEqual(await dbCounts(projectA), { ideas: 2, specs: 6, items: 75 });

  // ---- (a)+(d) production-shaped reads/writes with REST ⇄ MCP parity -------
  const restIdeas = await rest('/api/v1/tools/apps/factory', { project: projectA, action: 'listideas' });
  assert.equal(restIdeas.statusCode, 200, restIdeas.body.slice(0, 300));
  assert.notEqual(restIdeas.json().state, 'needs');
  assert.equal(restIdeas.json().ideas.length, 2);
  const mcpIdeas = await mcpCall('run_tool', { tool: 'apps/factory', args: { project: projectA, action: 'listideas' } });
  assert.deepEqual(mcpIdeas.body.ideas, restIdeas.json().ideas);

  const restItems = await rest('/api/v1/tools/apps/factory', { project: projectA, action: 'listitems' });
  assert.equal(restItems.json().items.length, 75);
  const mcpItems = await mcpCall('run_tool', { tool: 'apps/factory', args: { project: projectA, action: 'listitems' } });
  assert.deepEqual(mcpItems.body.items, restItems.json().items);

  // REST creates a spec (REST brief) → MCP reads it back.
  const receipt = await restBrief('fdb-rest', projectA);
  const created = await rest('/api/v1/tools/apps/factory', {
    project: projectA, action: 'createspec', run: true, session: 'fdb-rest', brief_receipt: receipt,
    request_id: 'fdb-spec-1', title: 'DB store spec', content: 'written with no FACTORY_DB_PATH',
  });
  assert.equal(created.statusCode, 200, created.body.slice(0, 300));
  const newSpecId = created.json().spec.id;
  const specsViaMcp = await mcpCall('run_tool', { tool: 'apps/factory', args: { project: projectA, action: 'listspecs' } });
  assert.equal(specsViaMcp.body.specs[0].id, newSpecId);
  assert.equal(specsViaMcp.body.specs.length, 7);

  // MCP creates a board item (MCP brief) → REST reads it back; the item sort
  // continues the per-kind sequence from the imported board.
  const mcpBrief = await mcpCall('run_tool', { tool: 'harness/brief', args: { project: projectA, session: 'fdb-mcp' } });
  assert.ok(mcpBrief.body.brief_receipt);
  const madeItem = await mcpCall('run_tool', {
    tool: 'apps/factory', run: true,
    args: { project: projectA, action: 'createitem', session: 'fdb-mcp', brief_receipt: mcpBrief.body.brief_receipt, request_id: 'fdb-item-1', kind: 'phase', title: 'DB store item' },
  });
  assert.equal(madeItem.isError, false, JSON.stringify(madeItem.body).slice(0, 300));
  const itemsViaRest = await rest('/api/v1/tools/apps/factory', { project: projectA, action: 'listitems', kind: 'phase' });
  const dbItem = itemsViaRest.json().items.find((i) => i.title === 'DB store item');
  assert.ok(dbItem, 'REST sees the MCP-created item');
  const importedPhaseSorts = itemsViaRest.json().items.filter((i) => i.title.startsWith('Board item')).map((i) => i.sort);
  assert.equal(dbItem.sort, Math.max(...importedPhaseSorts) + 1);

  // ---- (e) confinement: project B sees none of it ---------------------------
  const bIdeas = await rest('/api/v1/tools/apps/factory', { project: projectB, action: 'listideas' });
  assert.deepEqual(bIdeas.json().ideas, []);
  const bItems = await rest('/api/v1/tools/apps/factory', { project: projectB, action: 'listitems' });
  assert.deepEqual(bItems.json().items, []);
  const importedIdeaId = restIdeas.json().ideas[0].id;
  const bGet = await rest('/api/v1/tools/apps/factory', { project: projectB, action: 'getidea', id: importedIdeaId });
  assert.equal(bGet.json().state, 'empty');
  assert.equal(bGet.statusCode, 404);
  assert.deepEqual(await dbCounts(projectB), { ideas: 0, specs: 0, items: 0 });
});
