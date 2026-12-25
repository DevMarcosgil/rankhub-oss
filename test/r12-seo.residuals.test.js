// r12 track 6 (SEO + AI), PR #120 residuals:
//   1. the scheduled social publish job passes the project to prePublishQA, so the realty licence 900100 is blocked on
//      the roofing project (the bare "Ours is 900100" shape included) and still passes on the realty project;
//   2. stored ai_runs rows that carry Gemini's grounding redirect host never surface on the PR pages, and the ai_run job
//      stores the cleaned list.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

delete process.env.META_PAGE_TOKEN;
delete process.env.META_PAGE_ID;

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
await import('../src/jobs/index.js');
await import('../src/jobs/social_publish.js');
await import('../src/tools/index.js');
const { enqueue, tick } = await import('../src/jobs.js');
const { getTool } = await import('../src/tools/registry.js');
const { PLANS } = await import('../src/plans.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t", "internal")');
  const crr = (await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874, "Richmond KY")', [ws.insertId])).insertId;
  const mgr = (await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Property Group", "acmeproperty.example", 1017818, "Lexington KY")', [ws.insertId])).insertId;
  return { ws: ws.insertId, crr, mgr };
}

const TEXT = 'Questions about your home? Call 555-010-0100. Ours is 900100.';

test('scheduled social publish: 900100 is blocked on the roofing project', async () => {
  const s = await seed();
  await q('INSERT INTO social_posts (project_id, channel, body, scheduled_at, status) VALUES (?, "facebook", ?, NOW() - INTERVAL 1 MINUTE, "scheduled")', [s.crr, TEXT]);
  await enqueue('social_publish', {});
  await tick();
  const row = await one('SELECT status, error FROM social_posts');
  assert.equal(row.status, 'draft', 'the gate sends the post back to draft');
  assert.match(String(row.error), /blocked by publish gate: .*PQ-03/);
});

test('scheduled social publish: the same text passes the gate on the realty project', async () => {
  const s = await seed();
  await q('INSERT INTO social_posts (project_id, channel, body, scheduled_at, status) VALUES (?, "facebook", ?, NOW() - INTERVAL 1 MINUTE, "scheduled")', [s.mgr, TEXT]);
  await enqueue('social_publish', {});
  await tick();
  const row = await one('SELECT status, error FROM social_posts');
  assert.equal(row.status, 'scheduled', 'not blocked: held only because Meta is not configured');
  assert.doesNotMatch(String(row.error), /publish gate/);
  assert.match(String(row.error), /META_PAGE_TOKEN/);
});

test('qaContextFor carries the project only for the workspace that owns it', async () => {
  const s = await seed();
  const { qaContextFor } = await import('../src/harvest/qa-db.js');
  assert.equal((await qaContextFor({ projectId: s.crr, workspaceId: s.ws })).project.domain, 'acmeroofing.example');
  assert.equal((await qaContextFor({ projectId: s.crr, workspaceId: s.ws + 99 })).project, undefined);
});

const ctx = (s, project) => ({ req: { query: {}, method: 'GET' }, user: { id: 1, role: 'owner' }, workspace: { id: s.ws, plan: 'internal' }, plan: PLANS.internal, project, projects: [project], input: { domain: project.domain, tab: '', run: false }, dfs: { call: async () => { throw new Error('paid'); } }, log: console });

test('BUG-039: stored vertexaisearch hosts never appear on the PR pages', async () => {
  const s = await seed();
  const project = await one('SELECT * FROM projects WHERE id = ?', [s.crr]);
  const dirty = JSON.stringify(['vertexaisearch.cloud.google.com', 'angi.com', 'www.bbb.org', 'grounding-api-redirect.googleapis.com']);
  await q('INSERT INTO ai_runs (project_id, engine, prompt, answer, mentions_brand, mentions_domain, cited_domains) VALUES (?, "gemini", "best roofer", "a", 0, 0, ?), (?, "gemini", "roof cost", "b", 1, 0, ?)', [s.crr, dirty, s.crr, dirty]);
  for (const key of ['pr/ai-cited-media', 'pr/dashboard']) {
    const vm = await getTool(key).handler(ctx(s, project));
    const text = JSON.stringify(vm);
    assert.doesNotMatch(text, /vertexaisearch|grounding-api-redirect/, `${key} shows a redirect host`);
    if (key === 'pr/dashboard') assert.equal(vm.kpis.find((k) => k.label === 'AI-cited domains').value, 2);
    else assert.deepEqual(vm.tables[0].rows.map((r) => r.domain).sort(), ['angi.com', 'bbb.org']);
  }
});

test('BUG-039: the ai_run job stores the cleaned cited list', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../src/jobs/ai_run.js', import.meta.url), 'utf8');
  assert.match(src, /cited_domains[\s\S]*JSON\.stringify\(direct\.cleanCited\(out\.cited\)\)/);
  const { cleanCited } = await import('../src/integrations/llm-direct.js');
  assert.deepEqual(cleanCited(['vertexaisearch.cloud.google.com', 'Angi.com']), ['angi.com']);
});
