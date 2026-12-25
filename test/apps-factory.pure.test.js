// Phase 6.1 (2026-12-24) — apps/factory pure suites: the factory store over a
// fixture copy of the Idea to Launch app's SQLite schema (DDL verbatim from
// the Space's drizzle migrations 0001–0004 for the ideas/specs/items tables),
// the MCP transport-envelope parity unit proofs, and the policy classification
// of the new tool. No MySQL needed here; the dispatch-level proofs live in
// test/apps-factory.db.test.js.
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
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  pitch TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'explore',
  notes TEXT NOT NULL DEFAULT '',
  campaign_id INTEGER,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE specs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  idea_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo',
  sort INTEGER NOT NULL DEFAULT 0,
  meta TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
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
  db.prepare('INSERT INTO items (id,kind,title,body,status,sort,meta,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(3, 'phase', 'Phase B', 'b', 'todo', 2, '{}', ts);
  db.close();
  return file;
}

test('factory store mirrors the app record shapes and ordering', async () => {
  process.env.FACTORY_DB_PATH = fixtureDb();
  const store = await import('../src/apps/factory-store.js');

  const ideas = store.listIdeas();
  assert.deepEqual(ideas.map((i) => i.id), [1, 2]); // pipeline order: sort asc, id asc
  assert.deepEqual(Object.keys(ideas[0]).sort(), ['campaign_id', 'created_at', 'id', 'notes', 'pitch', 'stage', 'title']);
  assert.equal(ideas[0].created_at, new Date(1766534400000).toISOString());

  const idea = store.getIdea(2);
  assert.equal(idea.title, 'Beta idea');
  assert.equal(store.getIdea(999), null);

  const specs = store.listSpecs();
  assert.deepEqual(specs.map((s) => s.id), [1]); // newest first (id desc), like listSpecs
  assert.deepEqual(Object.keys(specs[0]).sort(), ['content', 'created_at', 'id', 'idea_id', 'title']);

  const items = store.listItems();
  assert.deepEqual(items.map((i) => i.id), [2, 3, 1]); // board order: sort asc, id asc
  assert.deepEqual(store.listItems('engine_phase').map((i) => i.id), [1]);
  assert.deepEqual(Object.keys(items[0]).sort(), ['body', 'created_at', 'id', 'kind', 'meta', 'sort', 'status', 'title']);
});

test('factory store writes land in the same tables with app semantics', async () => {
  const file = fixtureDb();
  process.env.FACTORY_DB_PATH = file;
  const store = await import('../src/apps/factory-store.js');

  const spec = store.createSpec({ title: 'Phase 6.1 spec', content: 'build it', idea_id: 2 });
  assert.equal(spec.id, 2);
  assert.equal(spec.idea_id, 2);
  assert.deepEqual(store.listSpecs().map((s) => s.id), [2, 1]);

  const updated = store.updateSpec(spec.id, { title: 'Phase 6.1 spec v2' });
  assert.equal(updated.title, 'Phase 6.1 spec v2');
  assert.equal(updated.content, 'build it'); // untouched fields stay
  assert.equal(store.updateSpec(999, { title: 'x' }), null);

  // addItem sort: one past the last sibling OF THE SAME KIND (app semantics).
  const item = store.createItem({ kind: 'phase', title: 'Phase C' });
  assert.equal(item.sort, 3);
  assert.equal(item.status, 'todo');
  assert.equal(item.meta, '{}');
  const firstDecision = store.createItem({ kind: 'decision', title: 'Decide X' });
  assert.equal(firstDecision.sort, 1);

  const moved = store.updateItem(item.id, { status: 'doing' });
  assert.equal(moved.status, 'doing');
  assert.equal(moved.title, 'Phase C');
  assert.equal(store.updateItem(999, { status: 'doing' }), null);

  // The rows are in the app's own tables, readable with the app's own queries.
  const raw = new DatabaseSync(file, { readOnly: true });
  const row = raw.prepare('SELECT title, idea_id FROM specs WHERE id = ?').get(spec.id);
  assert.equal(row.title, 'Phase 6.1 spec v2');
  assert.equal(Number(row.idea_id), 2);
  raw.close();
});

test('factory store validation mirrors the app limits and never creates a missing file', async () => {
  process.env.FACTORY_DB_PATH = fixtureDb();
  const store = await import('../src/apps/factory-store.js');
  assert.throws(() => store.createSpec({ title: 'x'.repeat(121), content: 'c' }), /invalid_args|title/);
  assert.throws(() => store.createSpec({ title: 'ok', content: '' }), /invalid_args|content/);
  assert.throws(() => store.createItem({ kind: 'bogus', title: 't' }), /invalid_args|kind/);
  assert.throws(() => store.createItem({ kind: 'phase', title: 'x'.repeat(161) }), /invalid_args|title/);

  // A missing store file is a hard error, never a silently created fork.
  const missing = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-missing-')), 'app.db');
  process.env.FACTORY_DB_PATH = missing;
  assert.throws(() => store.listIdeas(), /factory_store_not_found/);
  assert.equal(fs.existsSync(missing), false);
});

test('MCP named harness tools carry the transport envelope (session + brief_receipt)', async () => {
  const { toRestCall } = await import('../src/api/mcp-tools.js');

  // The brief itself: the named harness_brief mapper used to build a fresh
  // body with only project+client, dropping session — so every MCP-issued
  // receipt bound session '' and REST writes with the real session got 428.
  const brief = toRestCall('harness_brief', { project: 22, session: 'p61-a' });
  assert.equal(brief.body.session, 'p61-a');

  // A named write tool: the mapper must not strip the envelope either.
  const write = toRestCall('harness_memory_update', {
    project: 22, run: true, body_md: 'note', session: 'p61-b', brief_receipt: 'receipt-1',
  });
  assert.equal(write.body.session, 'p61-b');
  assert.equal(write.body.brief_receipt, 'receipt-1');
});

test('apps/factory classification: reads Tier 0, work-record writes Tier 2', async () => {
  const P = await import('../src/harness/policy.js');
  for (const action of ['createspec', 'createitem', 'updateitem', 'updatespec']) {
    const c = P.classifyCall({ tool: 'apps/factory', action, run: true, args: {} });
    assert.equal(c.tier, 2, `${action} should be a bounded Tier 2 mutation`);
    assert.equal(c.classified_by, 'apps-factory');
  }
  assert.equal(P.classifyCall({ tool: 'apps/factory', action: 'listideas', run: true, args: {} }).tier, 0);
  assert.equal(P.classifyCall({ tool: 'apps/factory', run: false }).tier, 0);
});
