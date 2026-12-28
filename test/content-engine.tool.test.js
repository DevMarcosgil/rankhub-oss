// G-06 tool tests: content/research-engine renders the queue in the shared tool vm
// (the surface both shells render), generate works through the tool, approve is
// owner/admin-gated, and with CONTENT_ENGINE off the tool is not registered at all.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { getTool } = await import('../src/tools/registry.js');
process.env.CONTENT_ENGINE = '1';
await import('../src/tools/content-engine.js');
const CE = await import('../src/tools/content-engine.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); await resetTables(); });
after(async () => { await app?.close(); await closePool(); });

async function tenant(email) {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES (?, ?, "internal")', [`WS ${email}`, email.split('@')[0]]);
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code) VALUES (?, "Brand", ?, 2840)', [ws.insertId, `${email.split('@')[0]}.example`]);
  const project = { id: Number(pr.insertId), name: 'Brand', domain: `${email.split('@')[0]}.example` };
  return { workspace: { id: Number(ws.insertId), plan: 'internal' }, project };
}
const ctx = (t, input = {}, query = {}, role = 'owner') => ({
  req: { query, method: 'POST', auth: { user: { id: 1, role }, kind: 'session' } },
  user: { id: 1 }, workspace: t.workspace, project: t.project, projects: [t.project],
  input: { run: false, ...input },
});

test('tool: empty project explains itself; generate drafts through the tool; queue renders', async () => {
  const t = await tenant('tool@example.com');
  await q("INSERT INTO brain_documents (workspace_id, project_id, collection, title, body_md, status) VALUES (?, ?, 'procedures', 'Gutter install', ?, 'current')",
    [t.workspace.id, t.project.id, '# Gutter install\n\n## What happens after you call\nWe come out, measure every run, and check the fascia for hidden rot damage.\nThen you get the options in writing and decide with no pressure at all.']);
  const handler = getTool('content/research-engine').handler;
  const empty = await handler(ctx(t));
  assert.equal(empty.state, 'ok'); // topics mined even before generation
  const gen = await handler(ctx(t, { run: true, action: 'generate' }, { action: 'generate' }));
  assert.match(gen.message, /Drafted \d+ new page\(s\)/);
  assert.match(gen.message, /Nothing is published/);
  const view = await handler(ctx(t));
  assert.ok(view.kpis.find((k) => k.label === 'Drafts awaiting review').value >= 1);
  assert.ok(view.tables.some((tb) => /Review queue/.test(tb.title)));
});

test('tool: approve is owner/admin only — a member gets 403 and the draft stays queued', async () => {
  const t = await tenant('gate@example.com');
  await CE.generateDrafts(t.workspace.id, t.project.id, 1, {}).catch(() => {});
  await q("INSERT INTO brain_documents (workspace_id, project_id, collection, title, body_md, status) VALUES (?, ?, 'procedures', 'Siding repair', ?, 'current')",
    [t.workspace.id, t.project.id, '# Siding repair\n\n## How long does siding repair take?\nMost repairs are finished in a single day once the crew starts the work.\nWe match the profile and color as closely as the manufacturer allows today.']);
  await CE.generateDrafts(t.workspace.id, t.project.id, 1, {});
  const [draft] = await CE.listQueue(t.workspace.id, t.project.id);
  assert.ok(draft, 'a draft exists');
  const handler = getTool('content/research-engine').handler;
  const refused = await handler(ctx(t, { run: true, action: 'approve', page_id: draft.id, site_id: 1 }, { action: 'approve' }, 'member'));
  assert.equal(refused.statusCode, 403);
  const still = await CE.getQueued(t.workspace.id, t.project.id, draft.id);
  assert.equal(still.status, 'draft');
});

test('flag off: a fresh process without CONTENT_ENGINE does not register the tool', () => {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    "process.env.TEST_DATABASE_URL = process.env.TEST_DATABASE_URL || 'mysql://root:rankhub@127.0.0.1:3306/rankhub_test_g06'; delete process.env.CONTENT_ENGINE; const { config } = await import('./src/config.js'); if (config.seo.contentEngine) { console.log('FLAG_ON'); process.exit(0); } await import('./src/tools/index.js'); const { getTool } = await import('./src/tools/registry.js'); console.log(getTool('content/research-engine') ? 'REGISTERED' : 'ABSENT');"],
    { cwd: new URL('..', import.meta.url).pathname, encoding: 'utf8', env: { ...process.env, CONTENT_ENGINE: '' } });
  assert.match(r.stdout, /ABSENT/, r.stdout + r.stderr);
});
