// Website Builder — Study-First stage (STUDY_FIRST=1) DB tests: the seeded
// roofing corpus, workspace brief editing (copy-on-write over the seed),
// brief-driven draft generation through the store AND the harness tool
// path, draft-only preservation, and the re-study service with an injected
// scrape (no live Firecrawl in tests). Run with its own database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.WEBSITE_BUILDER = '1';
process.env.STUDY_FIRST = '1';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const S = await import('../src/webbuilder/store.js');
const SS = await import('../src/webbuilder/study-store.js');
const K = await import('../src/api/keys.js');
const { parseScopes } = await import('../src/security.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `sf-${seq}@example.com`, password: 'longenough123', workspaceName: `SF Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `sf-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
async function keyAuth(t) {
  const k = await K.createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'sf test', scopes: ['read', 'run', 'toolkit:sites'] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: parseScopes(row.scopes), apiKeyId: k.id, apiKey: row };
}
const tool = async (t, slug, params = {}) => {
  const auth = await keyAuth(t);
  const res = await runTool({ auth, toolkit: 'sites', slug, args: { project: t.projectId, ...params }, method: 'POST' });
  return { status: res.status, ...(res.body || {}) };
};

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('seed: the trial roofing corpus is planted once and reads back complete', async () => {
  const t = await tenant();
  await SS.ensureSeed();
  await SS.ensureSeed(); // idempotent
  const rows = await q('SELECT * FROM wb_study_corpora WHERE workspace_id=0');
  assert.equal(rows.length, 1);
  const corpus = await SS.getCorpus(t.workspaceId, 'roofing');
  assert.ok(corpus, 'a fresh workspace sees the system seed');
  assert.equal(corpus.category, 'roofing');
  assert.equal(corpus.site_count, 38);
  const records = typeof corpus.corpus === 'string' ? JSON.parse(corpus.corpus) : corpus.corpus;
  assert.equal(records.length, 38);
  assert.equal(records.filter((r) => r.signals.phone).length, 36, 'measured phone coverage matches the trial (36/38)');
  assert.match(corpus.brief_md, /Pattern brief/);
  const briefJson = typeof corpus.brief_json === 'string' ? JSON.parse(corpus.brief_json) : corpus.brief_json;
  assert.equal(briefJson.counts.reviews.n, 35);
  const list = await SS.listCorpora(t.workspaceId);
  assert.equal(list.length, 1);
  assert.equal(list[0].source, 'seed');
});

test('brief editing is copy-on-write: the workspace gets its own brief, the seed and other workspaces keep the original', async () => {
  const a = await tenant(); const b = await tenant();
  await SS.ensureSeed();
  const edited = await SS.updateBrief(a.workspaceId, 'roofing', '# My edited brief\nLocal rules first.', a.userId);
  assert.equal(edited.workspace_id, a.workspaceId);
  assert.match(edited.brief_md, /My edited brief/);
  const seedRow = await one('SELECT * FROM wb_study_corpora WHERE workspace_id=0 AND category=?', ['roofing']);
  assert.match(seedRow.brief_md, /Pattern brief/, 'seed brief untouched');
  const forB = await SS.getCorpus(b.workspaceId, 'roofing');
  assert.match(forB.brief_md, /Pattern brief/, 'another workspace still reads the seed brief');
  const forA = await SS.getCorpus(a.workspaceId, 'roofing');
  assert.match(forA.brief_md, /My edited brief/, 'the editing workspace reads its own brief');
  assert.equal(forA.site_count, 38, 'the corpus rides along on the workspace copy');
});

test('generation: createSite with study_category stamps the draft with the brief order — draft only, never live', async () => {
  const t = await tenant();
  const { site, snapshot } = await S.createSite(t.workspaceId, t.projectId, { template_slug: 'trade-pro', name: 'Acme Site', business_name: 'Acme Roofing', study_category: 'roofing' }, 'user', t.userId);
  assert.equal(site.status, 'draft');
  assert.equal(site.live_seq, null, 'study-first generation never publishes');
  assert.equal(snapshot.studyFirst.category, 'roofing');
  assert.equal(snapshot.studyFirst.siteCount, 38);
  const types = snapshot.pages[0].sections.map((s) => s.type);
  assert.deepEqual(types.slice(0, 2), ['hero', 'stats'], 'hero, then the proof strip — the brief order');
  assert.deepEqual(snapshot.studyFirst.sectionOrder, types);
  const hist = await S.history(t.workspaceId, t.projectId, site.id);
  assert.match(hist[0].summary, /Study-first: Roofing brief \(38 sites\)/);
  const plain = await S.createSite(t.workspaceId, t.projectId, { template_slug: 'trade-pro', name: 'Plain Site', business_name: 'Acme Roofing' }, 'user', t.userId);
  assert.equal(plain.snapshot.studyFirst, undefined, 'no category chosen -> no study-first, exactly as today');
});

test('generation through the harness tools: create_from_template + study_categories + study_brief', async () => {
  const t = await tenant();
  const cats = await tool(t, 'study_categories');
  assert.equal(cats.status, 200);
  assert.equal(cats.extra.corpora[0].category, 'roofing');
  assert.equal(cats.extra.corpora[0].site_count, 38);
  const brief = await tool(t, 'study_brief', { category: 'roofing' });
  assert.equal(brief.status, 200);
  assert.match(brief.extra.brief_md, /Pattern brief/);
  const made = await tool(t, 'create_from_template', { template_slug: 'trade-pro', name: 'Tool Site', business_name: 'Acme Roofing', study_category: 'roofing' });
  assert.equal(made.status, 200);
  assert.equal(made.extra.snapshot.studyFirst.category, 'roofing');
  assert.equal(made.extra.site.status, 'draft');
  assert.equal(made.extra.site.live_seq, null);
});

test('re-study: injected scrape assembles, distills and stores a workspace corpus with measured cost', async () => {
  const t = await tenant();
  const pages = {
    'https://a.example/': '# A Roofing\nCall 859-555-0100. [Free Estimate](/e) Licensed. Reviews 5 stars. Since 2010.',
    'https://b.example/': '# B Roofing\n[Free Quote](/q) Financing available. Our process is simple. Warranty included.',
    'https://c.example/': null, // scrape failure is reported, not fatal
  };
  const scrape = async (url) => (pages[url] ? { ok: true, markdown: pages[url], branding: null, metadata: { title: url } } : { ok: false, error: 'boom' });
  const out = await SS.restudyCategory(t.workspaceId, 'roofing', Object.keys(pages), { scrape, userId: t.userId });
  assert.equal(out.siteCount, 2);
  assert.deepEqual(out.failed, ['https://c.example/']);
  assert.ok(out.costUsd > 0 && out.costUsd < 0.05, `cost is per-scrape and small (got ${out.costUsd})`);
  const corpus = await SS.getCorpus(t.workspaceId, 'roofing');
  assert.equal(corpus.workspace_id, t.workspaceId, 'the re-study is stored as the workspace corpus');
  assert.equal(corpus.source, 'restudy');
  assert.equal(corpus.site_count, 2);
  assert.ok(Math.abs(Number(corpus.cost_usd) - out.costUsd) < 1e-9);
  const briefJson = typeof corpus.brief_json === 'string' ? JSON.parse(corpus.brief_json) : corpus.brief_json;
  assert.equal(briefJson.counts.phone.n, 1);
  const seedRow = await one('SELECT * FROM wb_study_corpora WHERE workspace_id=0 AND category=?', ['roofing']);
  assert.ok(!seedRow || Number(seedRow.site_count) === 38, 'a workspace re-study never overwrites the system seed');
});

test('re-study tool refuses an empty URL list without spending anything', async () => {
  const t = await tenant();
  const out = await tool(t, 'study_restudy', { category: 'roofing', urls: [] });
  assert.equal(out.statusCode, 400);
  assert.match(String(out.message || ''), /url/i);
});
