import { browserRequest } from './helpers.js';
// Gap lane 3, AI PR: G212 brand hub, G211 pitch drafter, G208 topic search, G210 suggested list with topic
// tags, G214 competitor terms in the news job. Injected Claude/fetch and a fake DataForSEO http only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.ANTHROPIC_API_KEY;
delete process.env.OPENAI_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.SMTP_HOST;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { tick } = await import('../src/jobs.js');
const { PLANS } = await import('../src/plans.js');
const { getTool } = await import('../src/tools/registry.js');
const { config } = await import('../src/config.js');
const pr = await import('../src/tools/pr.js');
const aiJob = await import('../src/jobs/ai_run.js');
const news = await import('../src/jobs/news_watch.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); config.anthropicKey = ''; aiJob.deps.http = undefined; news.deps.http = undefined; news.deps.mail = undefined; });

async function seed() {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("W", "w-1", "internal")');
  const p = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874, "Richmond, Kentucky")', [ws.insertId]);
  return { workspace: { id: ws.insertId, plan: 'internal' }, project: await one('SELECT * FROM projects WHERE id = ?', [p.insertId]) };
}

const ctx = (s, input = {}, query = {}) => ({ req: { query, method: 'GET' }, user: { id: 1 }, workspace: s.workspace, plan: PLANS.internal, project: s.project, projects: [s.project], input: { tab: '', run: false, ...input }, dfs: { isConfigured: () => true }, log: { info() {}, error() {} } });

function llmResponse(text, urls = [], cost = 0.02) {
  return { status_code: 20000, status_message: 'Ok.', cost, tasks: [{ status_code: 20000, cost, result: [{ model_name: 'm', items: [{ type: 'message', sections: [{ type: 'text', text, annotations: urls.map((u) => ({ url: u })) }] }] }] }] };
}

// ---------- G212 ----------
test('brand hub: profile defaults, Claude bio from homepage text only (needs-key first), experts and releases CRUD', async () => {
  const s = await seed();
  const empty = await getTool('pr/emails').handler(ctx(s, { tab: 'brand' }));
  assert.equal(empty.extra.profile.name, 'Acme Roofing');
  assert.equal(empty.extra.profile.website, 'acmeroofing.example');
  assert.equal(empty.tabs.length, 3);
  assert.deepEqual(await pr.draftBio(s.project, s.workspace.id), { needs: { what: 'Claude API key', envVar: 'ANTHROPIC_API_KEY', how: 'Add ANTHROPIC_API_KEY to the environment (or .env) and restart. Drafts are never faked while the key is missing.' } });
  await pr.saveBrandProfile(s.project, s.workspace.id, { industry: 'roofing contractor', scope: 'Richmond KY' });
  config.anthropicKey = 'k';
  let fetched; let prompt;
  pr.deps.fetchPage = async (url) => { fetched = url; return { html: '<html><head><title>Acme Roofing</title></head><body><main><h1>Roof repair in Richmond KY</h1><p>Acme Roofing fixes leaks, replaces shingle roofs and repairs flat roofs for homeowners in Richmond and Lexington, Kentucky. Free inspections.</p></main></body></html>', finalUrl: url, bytes: 100 }; };
  pr.deps.claude = async (a) => { prompt = a; return { text: 'Acme Roofing fixes leaks and replaces shingle and flat roofs for homeowners in Richmond and Lexington, Kentucky.', usage: { input: 1, output: 1 }, model: 'm' }; };
  const r = await pr.draftBio(s.project, s.workspace.id);
  assert.equal(fetched, 'https://acmeroofing.example/');
  assert.match(prompt.user, /Free inspections/);
  assert.match(prompt.system, /only facts stated in the homepage text/);
  assert.match(r.bio, /Richmond and Lexington/);
  const prof = await one('SELECT * FROM pr_brand_profiles');
  assert.equal(prof.bio_source, 'claude');
  assert.equal(prof.industry, 'roofing contractor', 'bio draft keeps the other fields');
  await pr.saveBrandProfile(s.project, s.workspace.id, { bio: 'Edited bio.' });
  assert.equal((await one('SELECT bio_source FROM pr_brand_profiles')).bio_source, 'edited');
  assert.equal((await pr.addExpert(s.project, { name: '' })).error, 'An expert needs a name.');
  const ex = await pr.addExpert(s.project, { name: 'Sam Owner', role: 'Owner', topics: 'storm damage' });
  const rel = await pr.saveRelease(s.project, { title: 'Acme Roofing opens Lexington office', release_date: '2026-09-01', url: 'https://acmeroofing.example/news', body: 'Text.' });
  await pr.saveRelease(s.project, { id: rel.id, title: 'Acme Roofing opens a Lexington office', release_date: 'bad', url: 'javascript:x' });
  const upd = await one('SELECT * FROM pr_press_releases');
  assert.equal(upd.title, 'Acme Roofing opens a Lexington office');
  assert.equal(upd.release_date, null);
  assert.equal(upd.url, null);
  const vm = await getTool('pr/emails').handler(ctx(s, { tab: 'brand' }));
  assert.equal(vm.kpis[1].value, 1);
  assert.equal(vm.kpis[2].value, 1);
  await pr.deleteExpert(s.project, ex.id);
  await pr.deleteRelease(s.project, rel.id);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pr_expert_voices')).n), 0);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pr_press_releases')).n), 0);
});

// ---------- G211 ----------
test('pitch drafter: needs-key card, real facts only (profile + facts.json), saved as a draft, never sent', async () => {
  const s = await seed();
  const page = await getTool('pr/emails').handler(ctx(s, { tab: 'pitch' }));
  assert.equal(page.state, 'needs');
  assert.equal(page.needs.envVar, 'ANTHROPIC_API_KEY');
  assert.ok((await pr.draftPitch({ project: s.project, workspace: s.workspace, outlet: 'X', angle: 'a b c d e' })).needs);
  const tmp = path.join(os.tmpdir(), `facts-${process.pid}.json`);
  fs.writeFileSync(tmp, JSON.stringify({ phones: ['859-555-0100'], licences: ['999999'] }));
  pr.deps.factsFile = () => tmp;
  config.anthropicKey = 'k';
  await pr.saveBrandProfile(s.project, s.workspace.id, { industry: 'roofing contractor', bio: 'Acme Roofing repairs roofs in Richmond KY.' });
  const ex = await pr.addExpert(s.project, { name: 'Sam Owner', role: 'Owner' });
  const list = await q('INSERT INTO media_lists (workspace_id, project_id, name) VALUES (?, ?, "L")', [s.workspace.id, s.project.id]);
  const item = await q('INSERT INTO media_list_items (list_id, outlet, domain, topic) VALUES (?, "Richmond Register", "richmondregister.com", "home repair")', [list.insertId]);
  assert.match((await pr.draftPitch({ project: s.project, workspace: s.workspace, listItemId: item.insertId, angle: 'short' })).error, /at least 5 words/);
  let args;
  pr.deps.claude = async (a) => { args = a; return { text: 'Subject: Storm season roof checks in Richmond\n\nHello, ...\n\nSam Owner', usage: { input: 10, output: 20 }, model: 'm' }; };
  const r = await pr.draftPitch({ project: s.project, workspace: s.workspace, listItemId: item.insertId, angle: 'After last week storms we can explain how homeowners spot hail damage safely.', expertId: ex.id });
  assert.ok(r.id);
  assert.match(args.user, /Outlet: Richmond Register \(richmondregister\.com\)/);
  assert.match(args.user, /Outlet topic tag: home repair/);
  assert.match(args.user, /Public phone \(data\/facts\.json\): 859-555-0100/);
  assert.doesNotMatch(args.user, /999999/, 'licence only for a real estate brand');
  assert.match(args.user, /Expert: Sam Owner, Owner/);
  assert.match(args.system, /Use ONLY the facts listed/);
  assert.match(args.system, /never add a statistic/);
  const doc = await one('SELECT kind, meta FROM content_docs WHERE id = ?', [r.id]);
  assert.equal(doc.kind, 'pitch');
  assert.equal((typeof doc.meta === 'string' ? JSON.parse(doc.meta) : doc.meta).draft_only, true);
  const vm = await getTool('pr/emails').handler(ctx(s, { tab: 'pitch' }, { doc: String(r.id) }));
  assert.equal(vm.state, 'ok');
  assert.match(vm.extra.doc.body, /Storm season/);
  assert.equal(vm.kpis[3].value, 'never from RankHub');
  fs.unlinkSync(tmp);
});

// ---------- G208 + G210 ----------
test('topic search: priced first, job runs prompts x engines, rolls up cited outlets, suggested list tagged with the topic', async () => {
  const s = await seed();
  const quote = pr.quoteTopicSearch(['chatgpt', 'perplexity']);
  assert.equal(quote.runs, 10);
  assert.equal(quote.total, 0.2);
  const before = await getTool('pr/ai-cited-media').handler(ctx(s, { tab: 'topic' }));
  assert.equal(before.state, 'empty');
  assert.equal(before.extra.quote.rows.length, 4);
  const calls = [];
  aiJob.deps.http = async (endpoint, tasks) => {
    calls.push(endpoint);
    return endpoint.includes('chat_gpt')
      ? llmResponse('See the Herald-Leader https://www.kentucky.com/news and HousingWire.', ['https://www.kentucky.com/x', 'https://www.housingwire.com/y'])
      : llmResponse('Try https://www.kentucky.com/a and https://acmeroofing.example/', ['https://www.kentucky.com/a']);
  };
  const st = await pr.startTopicSearch({ project: s.project, workspace: s.workspace, topic: 'roofing in Kentucky', engines: ['chatgpt', 'perplexity'] });
  assert.ok(st.id && st.jobId);
  for (let i = 0; i < 10 && (await one('SELECT state FROM jobs WHERE id = ?', [st.jobId])).state !== 'done'; i++) await tick({ budgetMs: 60000 });
  assert.equal((await one('SELECT state FROM jobs WHERE id = ?', [st.jobId])).state, 'done');
  assert.equal(calls.length, 10);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pr_topic_runs WHERE error IS NULL')).n), 10);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM ai_runs')).n), 0, 'topic runs never pollute prompt-tracking stats');
  const vm = await getTool('pr/ai-cited-media').handler(ctx(s, { tab: 'topic' }));
  assert.equal(vm.state, 'ok');
  const rows = vm.tables[0].rows;
  const k = rows.find((r) => r.domain === 'kentucky.com');
  assert.equal(k.citations, 10);
  assert.equal(k.authority, 'High');
  assert.equal(rows.find((r) => r.domain === 'housingwire.com').authority, 'High', 'in 5 of 10 answers');
  assert.equal(rows.find((r) => r.domain === 'acmeroofing.example').ours, 'yes');
  assert.match(k.addHref, /topic=roofing%20in%20Kentucky/);
  assert.equal(vm.extra.suggested.map((r) => r.domain).sort().join(','), 'housingwire.com,kentucky.com');
  const added = await pr.addSuggestedList({ workspace: s.workspace, project: s.project, searchId: st.id });
  assert.equal(added.added, 2);
  assert.equal((await pr.addSuggestedList({ workspace: s.workspace, project: s.project, searchId: st.id })).added, 0, 'no duplicates');
  const items = await q('SELECT outlet, topic FROM media_list_items ORDER BY outlet');
  assert.deepEqual(items.map((i) => i.topic), ['roofing in Kentucky', 'roofing in Kentucky']);
  const auth = { workspace:s.workspace, user:{role:'owner'} };
  const lists = await getTool('pr/media-lists').handler({ workspace: s.workspace, project: s.project, req: { auth, method:'GET', query: {} } });
  assert.equal(lists.tables[0].rows[0].topic, 'roofing in Kentucky');
  // Manual add with a topic tag.
  await getTool('pr/media-lists').handler({ workspace: s.workspace, project: s.project, req: { auth, method:'POST', query: { action: 'add', outlet: 'WKYT', domain: 'wkyt.com', topic: 'storms' } } });
  assert.equal((await one('SELECT topic FROM media_list_items WHERE domain = "wkyt.com"')).topic, 'storms');
});

// ---------- G214 ----------
test('competitor terms ride the news_watch job; mentions split own vs competitor; digest stays own-only', async () => {
  const s = await seed();
  assert.match((await pr.addCompetitorTerm(s.project, 'acmeroofing.example')).error, /own brand/);
  await pr.addCompetitorTerm(s.project, '"Acme Roofing"');
  assert.deepEqual(await news.watchedTerms(s.project), ['"Acme Roofing"', 'acmeroofing.example', '"Acme Roofing"']);
  await q('INSERT INTO alert_settings (project_id, email, frequency, include_mentions) VALUES (?, "m@example.com", "daily", 1)', [s.project.id]);
  const terms = [];
  news.deps.http = async (endpoint, tasks) => {
    terms.push(tasks[0].keyword);
    const url = tasks[0].keyword.includes('Acme') ? 'https://www.wkyt.com/acme' : 'https://www.richmondregister.com/crr';
    return { status_code: 20000, cost: 0.003, tasks: [{ status_code: 20000, cost: 0.003, result: [{ items: [{ type: 'news_search', domain: new URL(url).hostname, title: `Story ${tasks[0].keyword}`, url, timestamp: '2026-09-20 10:00:00 +00:00' }] }] }] };
  };
  const sent = [];
  news.deps.mail = { isConfigured: () => true, sendMail: async (m) => { sent.push(m); return { sent: true }; } };
  await news.scheduleFor(s.project.id, s.workspace.id);
  await tick();
  assert.equal(terms.length, 3);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /1 new mention$/);
  assert.doesNotMatch(sent[0].text, /acme/);
  const vm = await getTool('pr/media-monitoring').handler(ctx(s));
  assert.equal(vm.view, 'pr-media-monitoring');
  assert.equal(vm.tables[0].title, 'Your mentions');
  assert.equal(vm.tables[0].rows.length, 1);
  const comp = vm.tables.find((t) => t.title === 'Competitor mentions');
  assert.equal(comp.rows.length, 1);
  assert.equal(comp.rows[0].term, '"Acme Roofing"');
  assert.equal(vm.extra.perDay, 0.009);
  const share = vm.tables.find((t) => t.title === 'Share of mentions by term');
  assert.equal(share.rows.find((r) => r.whose === 'competitor').mentions, 1);
  const c = await one('SELECT id FROM pr_competitor_terms');
  await pr.removeCompetitorTerm(s.project, c.id);
  assert.deepEqual(await news.watchedTerms(s.project), ['"Acme Roofing"', 'acmeroofing.example']);
});

// ---------- routes + pages through the app ----------
test('lane 3 PR routes: authed, project-scoped, redirect back; pages render 200 with honest states', async () => {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'p@example.com', password: 'longenough123', name: 'P', workspace: 'P Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const project = await one('SELECT id FROM projects');
  const anon = await browserRequest(app, { method: 'POST', url: '/x/gaps3/pr/brand', payload: { project: String(project.id), name: 'X' } });
  assert.equal(anon.statusCode, 302);
  assert.match(anon.headers.location, /^\/login/);
  const r1 = await browserRequest(app, { method: 'POST', url: '/x/gaps3/pr/brand', headers: { cookie }, payload: { project: String(project.id), name: 'CRR', website: 'acmeroofing.example', industry: 'roofing', scope: 'KY', bio: '' } });
  assert.equal(r1.statusCode, 302);
  assert.match(r1.headers.location, /tab=brand/);
  const r2 = await browserRequest(app, { method: 'POST', url: '/x/gaps3/pr/brand-bio', headers: { cookie }, payload: { project: String(project.id) } });
  assert.match(decodeURIComponent(r2.headers.location), /needs ANTHROPIC_API_KEY/);
  await browserRequest(app, { method: 'POST', url: '/x/gaps3/pr/expert', headers: { cookie }, payload: { project: String(project.id), name: 'Sam', role: 'Owner' } });
  await browserRequest(app, { method: 'POST', url: '/x/gaps3/pr/release', headers: { cookie }, payload: { project: String(project.id), title: 'Opening', release_date: '2026-09-01', body: 'x' } });
  const nope = await browserRequest(app, { method: 'POST', url: '/x/gaps3/pr/topic-search', headers: { cookie }, payload: { project: String(project.id), topic: 'roofing' } });
  assert.match(decodeURIComponent(nope.headers.location), /price confirmation/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM pr_topic_searches')).n), 0, 'no search without the price confirmation');
  await browserRequest(app, { method: 'POST', url: '/x/gaps3/pr/competitor-terms', headers: { cookie }, payload: { project: String(project.id), term: 'Acme Roofing' } });
  assert.equal((await one('SELECT term FROM pr_competitor_terms')).term, 'Acme Roofing');
  const foreign = await browserRequest(app, { method: 'POST', url: '/x/gaps3/pr/competitor-terms', headers: { cookie }, payload: { project: String(project.id + 999), term: 'Z' } });
  assert.equal(foreign.statusCode, 404);
  const preview = await app.inject({ method:'GET', url:'/pr/media-lists?action=add&outlet=Preview', headers:{cookie} });
  assert.match(preview.body, /method="post" action="\/pr\/media-lists"/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM media_list_items')).n),0);
  const save = {method:'POST', url:'/pr/media-lists', headers:{cookie},
    payload:{project:String(project.id),action:'add',outlet:'Town Journal',contact:'Taylor',email:'editor@example.com',notes:'Private memo'}};
  assert.equal((await app.inject(save)).statusCode,403);
  const added=await browserRequest(app,save);
  assert.equal(added.statusCode,302);
  assert.doesNotMatch(added.headers.location,/Taylor|editor|memo/);
  const results = await app.inject({ method:'GET', url:'/pr/contact-search?keyword=taylor&email=saved', headers:{cookie} });
  assert.equal(results.statusCode,200);
  assert.match(results.body,/Town Journal/);
  assert.doesNotMatch(results.body,/editor@example.com|Private memo/);
  for (const [url, re] of [['/pr/emails?tab=brand', /Sam/], ['/pr/emails?tab=pitch', /ANTHROPIC_API_KEY/], ['/pr/emails', /GoHighLevel/], ['/pr/ai-cited-media?tab=topic', /I accept this price/], ['/pr/ai-cited-media', /Prompt Tracking/], ['/pr/media-monitoring', /Acme Roofing/], ['/pr/media-lists?topic=storms', /Topic/], ['/seo/writing-assistant', /Smart Writer/], ['/content/brief-generator', /Start from a page/]]) {
    const r = await app.inject({ method: 'GET', url, headers: { cookie } });
    assert.equal(r.statusCode, 200, `${url} -> ${r.statusCode}`);
    assert.match(r.body, re, url);
  }
});
