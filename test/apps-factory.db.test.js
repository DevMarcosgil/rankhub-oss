// Phase 6.1 (2026-12-24) — apps/factory dispatch proofs, REST ⇄ MCP:
//   (a) an agent key lists + reads ideas/specs/board via REST AND via MCP
//       with identical results;
//   (b) an agent key creates a spec/board item in the sandbox scope and
//       reads it back on the OTHER transport (cross-transport round trip);
//   (c) a brief receipt issued via MCP is accepted by a REST write and vice
//       versa (both directions — the Dec 24 capability audit's exact
//       failure), and the receipt requirement itself is NOT weakened
//       (no receipt / wrong session still refuse 428);
//   (d) no fork: a record created via the API is present in the app's own
//       tables under the app's own query shapes;
//   (e) scope refusal: a read-only key cannot write.
// The factory store is a fixture copy of the Idea to Launch app's SQLite
// schema (DDL verbatim from the Space's drizzle migrations 0001–0004).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

for (const flag of ['RUNTIME', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'DELEGATE', 'ORG']) process.env['HARNESS_' + flag] = '1';
process.env.HARNESS_SIGNING_KEY = 'phase61-lab-only';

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

function fixtureDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-fixture-'));
  const file = path.join(dir, 'app.db');
  const db = new DatabaseSync(file);
  db.exec(DDL);
  const ts = 1766534400000;
  db.prepare('INSERT INTO ideas (id,title,pitch,stage,notes,campaign_id,sort,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(1, 'Alpha idea', 'pitch a', 'explore', '', null, 1, ts);
  db.prepare('INSERT INTO ideas (id,title,pitch,stage,notes,campaign_id,sort,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(2, 'Beta idea', 'pitch b', 'build', 'note b', null, 2, ts);
  db.prepare('INSERT INTO specs (id,title,content,idea_id,created_at) VALUES (?,?,?,?,?)')
    .run(1, 'Spec One', 'content one', 2, ts);
  db.prepare('INSERT INTO items (id,kind,title,body,status,sort,meta,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(1, 'engine_phase', 'Phase 6 — The Engine Runs a Whole Build', 'body', 'planned', 6, '{}', ts);
  db.prepare('INSERT INTO items (id,kind,title,body,status,sort,meta,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(2, 'phase', 'Phase A', 'b', 'todo', 1, '{}', ts);
  db.close();
  return file;
}

const FACTORY_FILE = fixtureDb();
process.env.FACTORY_DB_PATH = FACTORY_FILE;

const { dbAvailable, resetTables } = await import('./helpers.js');
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');

test('apps/factory: REST ⇄ MCP parity, cross-transport writes, receipt parity, no fork, scope refusal', async (t) => {
  assert.ok(await dbAvailable());
  await resetTables();
  const app = await buildApp({ logger: false });
  t.after(async () => { await app.close(); await closePool(); });

  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'factory@example.com', password: 'longenough123', workspaceName: 'Factory test', plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const project = Number((await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Sandbox','sandbox.example')", [workspaceId])).insertId);

  const agent = await createKey({ workspaceId, userId, name: 'phase61-agent', maxSpendUsdMonth: 0, scopes: ['read', 'run', 'write', 'tool:apps/factory', 'tool:harness/brief', 'tool:harness/memory-update'] });
  const reader = await createKey({ workspaceId, userId, name: 'phase61-reader', maxSpendUsdMonth: 0, scopes: ['read', 'tool:apps/factory', 'tool:harness/brief'] });
  const H = { authorization: 'Bearer ' + agent.raw };
  const HR = { authorization: 'Bearer ' + reader.raw };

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
  const restBrief = async (session, headers = H) => {
    const r = await rest('/api/v1/tools/harness/brief', { project, session }, headers);
    assert.equal(r.statusCode, 200, r.body.slice(0, 300));
    assert.ok(r.json().brief_receipt, 'REST brief issues a receipt');
    return r.json().brief_receipt;
  };

  // ---- (a) identical reads on both transports -----------------------------
  const restIdeas = await rest('/api/v1/tools/apps/factory', { project, action: 'listideas' });
  assert.equal(restIdeas.statusCode, 200, restIdeas.body.slice(0, 300));
  const mcpIdeas = await mcpCall('run_tool', { tool: 'apps/factory', args: { project, action: 'listideas' } });
  assert.equal(mcpIdeas.isError, false, JSON.stringify(mcpIdeas.body).slice(0, 300));
  assert.deepEqual(mcpIdeas.body.ideas, restIdeas.json().ideas);
  assert.deepEqual(restIdeas.json().ideas.map((i) => i.title), ['Alpha idea', 'Beta idea']);

  const restSpecs = await rest('/api/v1/tools/apps/factory', { project, action: 'listspecs' });
  const mcpSpecs = await mcpCall('run_tool', { tool: 'apps/factory', args: { project, action: 'listspecs' } });
  assert.deepEqual(mcpSpecs.body.specs, restSpecs.json().specs);

  const restItems = await rest('/api/v1/tools/apps/factory', { project, action: 'listitems' });
  const mcpItems = await mcpCall('run_tool', { tool: 'apps/factory', args: { project, action: 'listitems' } });
  assert.deepEqual(mcpItems.body.items, restItems.json().items);
  const mcpPhases = await mcpCall('run_tool', { tool: 'apps/factory', args: { project, action: 'listitems', kind: 'engine_phase' } });
  assert.deepEqual(mcpPhases.body.items.map((i) => i.id), [1]);

  const restIdea = await rest('/api/v1/tools/apps/factory', { project, action: 'getidea', id: 2 });
  assert.equal(restIdea.json().idea.title, 'Beta idea');
  const mcpIdea = await mcpCall('run_tool', { tool: 'apps/factory', args: { project, action: 'getidea', id: 2 } });
  assert.deepEqual(mcpIdea.body.idea, restIdea.json().idea);

  // ---- (b) cross-transport round trips ------------------------------------
  // REST creates a spec (REST brief) → MCP reads it back.
  const receiptRest = await restBrief('p61-rest');
  const created = await rest('/api/v1/tools/apps/factory', {
    project, action: 'createspec', run: true, session: 'p61-rest', brief_receipt: receiptRest,
    request_id: 'p61-spec-1', title: 'Phase 6.1 spec', content: 'work records over both transports', idea_id: 2,
  });
  assert.equal(created.statusCode, 200, created.body.slice(0, 300));
  const specId = created.json().spec.id;
  assert.ok(specId > 1);
  // Idempotent replay: the same request_id returns the stored result, no second row.
  const replay = await rest('/api/v1/tools/apps/factory', {
    project, action: 'createspec', run: true, session: 'p61-rest', brief_receipt: receiptRest,
    request_id: 'p61-spec-1', title: 'Phase 6.1 spec', content: 'work records over both transports', idea_id: 2,
  });
  assert.equal(replay.json().idempotent_replay, true);
  const specsAfter = await mcpCall('run_tool', { tool: 'apps/factory', args: { project, action: 'listspecs' } });
  assert.equal(specsAfter.body.specs.filter((s) => s.title === 'Phase 6.1 spec').length, 1);
  assert.equal(specsAfter.body.specs[0].id, specId);

  // MCP creates a board item (brief via run_tool) → REST reads it back.
  const mcpBrief = await mcpCall('run_tool', { tool: 'harness/brief', args: { project, session: 'p61-mcp' } });
  assert.ok(mcpBrief.body.brief_receipt, 'MCP brief (run_tool) issues a receipt');
  const madeItem = await mcpCall('run_tool', {
    tool: 'apps/factory', run: true,
    args: { project, action: 'createitem', session: 'p61-mcp', brief_receipt: mcpBrief.body.brief_receipt, request_id: 'p61-item-1', kind: 'phase', title: 'Phase 6.1 probe item' },
  });
  assert.equal(madeItem.isError, false, JSON.stringify(madeItem.body).slice(0, 300));
  const itemsAfter = await rest('/api/v1/tools/apps/factory', { project, action: 'listitems', kind: 'phase' });
  assert.ok(itemsAfter.json().items.some((i) => i.title === 'Phase 6.1 probe item'), 'REST sees the MCP-created item');

  // MCP updates the spec REST created → REST reads the update back.
  const upd = await mcpCall('run_tool', {
    tool: 'apps/factory', run: true,
    args: { project, action: 'updatespec', session: 'p61-mcp', brief_receipt: mcpBrief.body.brief_receipt, request_id: 'p61-spec-2', id: specId, title: 'Phase 6.1 spec (updated)' },
  });
  assert.equal(upd.isError, false, JSON.stringify(upd.body).slice(0, 300));
  const specsFinal = await rest('/api/v1/tools/apps/factory', { project, action: 'listspecs' });
  assert.equal(specsFinal.json().specs.find((s) => s.id === specId).title, 'Phase 6.1 spec (updated)');

  // ---- (c) receipt parity, both directions --------------------------------
  // Direction 1: MCP named harness_brief (session named) → REST write.
  const namedBrief = await mcpCall('harness_brief', { project, session: 'p61-x1' });
  assert.ok(namedBrief.body.brief_receipt, 'named MCP brief issues a receipt');
  const crossWrite = await rest('/api/v1/tools/apps/factory', {
    project, action: 'createspec', run: true, session: 'p61-x1', brief_receipt: namedBrief.body.brief_receipt,
    request_id: 'p61-spec-x1', title: 'Cross-channel spec', content: 'receipt issued on MCP, spent on REST',
  });
  assert.equal(crossWrite.statusCode, 200, crossWrite.body.slice(0, 300));

  // Direction 2: REST brief → MCP write via run_tool (the channel runtime
  // keys use for writes: named write shortcuts are refused by design under
  // HARNESS_RUNTIME — src/api/mcp-catalog.js runtimeShortcut — so run_tool
  // is the MCP write path, and it must honor a REST-issued receipt).
  const receiptRest2 = await restBrief('p61-x2');
  const mcpWrite = await mcpCall('run_tool', {
    tool: 'apps/factory', run: true,
    args: { project, action: 'createspec', session: 'p61-x2', brief_receipt: receiptRest2, request_id: 'p61-spec-x2', title: 'REST-brief spec', content: 'receipt issued on REST, spent on MCP' },
  });
  assert.equal(mcpWrite.isError, false, JSON.stringify(mcpWrite.body).slice(0, 300));
  assert.equal(mcpWrite.body.spec.title, 'REST-brief spec');

  // The requirement itself is not weakened: no receipt → 428; wrong session → 428.
  const noReceipt = await rest('/api/v1/tools/apps/factory', {
    project, action: 'createspec', run: true, session: 'p61-x1', request_id: 'p61-spec-bad1', title: 'Nope', content: 'no receipt',
  });
  assert.equal(noReceipt.statusCode, 428);
  assert.equal(noReceipt.json().error, 'brief_required');
  const wrongSession = await rest('/api/v1/tools/apps/factory', {
    project, action: 'createspec', run: true, session: 'someone-else', brief_receipt: namedBrief.body.brief_receipt,
    request_id: 'p61-spec-bad2', title: 'Nope', content: 'wrong session',
  });
  assert.equal(wrongSession.statusCode, 428);

  // ---- (d) no fork: the app's own tables hold the API-created records -----
  const raw = new DatabaseSync(FACTORY_FILE, { readOnly: true });
  const specRows = raw.prepare('SELECT id, title, content, idea_id, created_at FROM specs ORDER BY id DESC').all();
  assert.ok(specRows.some((r) => r.title === 'Cross-channel spec'));
  const itemRows = raw.prepare('SELECT id, kind, title, body, status, sort, meta, created_at FROM items ORDER BY sort ASC, id ASC').all();
  assert.ok(itemRows.some((r) => r.title === 'Phase 6.1 probe item'));
  raw.close();

  // ---- (e) a read-only key cannot write ------------------------------------
  const roBrief = await restBrief('p61-ro', HR);
  const roWrite = await rest('/api/v1/tools/apps/factory', {
    project, action: 'createspec', run: true, session: 'p61-ro', brief_receipt: roBrief,
    request_id: 'p61-spec-ro', title: 'Reader write attempt', content: 'must not land',
  }, HR);
  assert.equal(roWrite.statusCode, 403, roWrite.body.slice(0, 300));
  const rawCheck = new DatabaseSync(FACTORY_FILE, { readOnly: true });
  assert.equal(rawCheck.prepare("SELECT COUNT(*) AS c FROM specs WHERE title = 'Reader write attempt'").get().c, 0);
  rawCheck.close();
  // …but the read-only key reads fine.
  const roRead = await rest('/api/v1/tools/apps/factory', { project, action: 'listideas' }, HR);
  assert.equal(roRead.statusCode, 200);
});
