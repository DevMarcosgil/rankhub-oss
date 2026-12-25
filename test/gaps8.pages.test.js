import { browserRequest } from './helpers.js';
// Lane 8: every new or changed page renders 200 through the app for an authed owner (EJS smoke), and the POST
// forms on the tool pages (local prompt set, weekly tasks) work through the real router. No paid call: DataForSEO
// data comes from pre-seeded api_cache rows, which the client reads without credentials.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

delete process.env.DATAFORSEO_LOGIN;
delete process.env.DATAFORSEO_PASSWORD;
delete process.env.ANTHROPIC_API_KEY;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { cacheKey } = await import('../src/data/dataforseo.js');
const { rankedTask } = await import('../src/tools/seo-domain.js');
const { ideasTask } = await import('../src/tools/content.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function cacheRow(endpoint, task, items) {
  const raw = { tasks: [{ status_code: 20000, result: [{ total_count: items.length, metrics: { organic: { count: items.length, etv: 10 } }, items }] }] };
  await q('INSERT INTO api_cache (cache_key, endpoint, params, response, cost_usd, fetched_at, ttl_days) VALUES (?, ?, ?, ?, 0.02, NOW(), 7)', [cacheKey(endpoint + (config.dataforseo.sandbox ? '#sandbox' : ''), task), endpoint, JSON.stringify(task), JSON.stringify(raw)]);
}
const kw = (keyword, vol, kd = 20, intent = 'commercial') => ({ keyword, keyword_info: { search_volume: vol }, keyword_properties: { keyword_difficulty: kd }, search_intent_info: { main_intent: intent } });
const ranked = (keyword, vol, pos, url) => ({ keyword_data: kw(keyword, vol), ranked_serp_element: { serp_item: { type: 'organic', rank_group: pos, rank_absolute: pos, url, etv: 1 } } });

test('lane 8 pages render for an authed owner; tool-page POST forms write and re-render', async () => {
  const saved = { login: config.dataforseo.login, pass: config.dataforseo.password, key: config.anthropicKey };
  config.dataforseo.login = ''; config.dataforseo.password = ''; config.anthropicKey = '';
  try {
    let res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'l8@example.com', password: 'longenough123', name: 'Marcos', workspace: 'L8 Co' } });
    const cookie = cookieFrom(res);
    await q('UPDATE workspaces SET plan = "internal"'); // This suite exercises the private Discoveries page.
    await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeproperty.example', name: 'Acme Property Group', location_code: '2840' } });
    const project = await one('SELECT * FROM projects');
    const get = (url) => app.inject({ method: 'GET', url, headers: { cookie } });
    const post = (url, payload) => browserRequest(app, { method: 'POST', url, headers: { cookie }, payload });
    const items = [ranked('land for sale beattyville ky', 320, 6, 'https://acmeproperty.example/beattyville/'), ranked('beattyville homes', 140, 12, 'https://acmeproperty.example/beattyville/'), ranked('campton land', 90, 30, 'https://acmeproperty.example/campton/')];
    await cacheRow('dataforseo_labs/google/ranked_keywords/live', rankedTask('acmeproperty.example', 2840), items);
    await cacheRow('dataforseo_labs/google/keyword_ideas/live', ideasTask('land for sale'), [kw('land for sale beattyville', 250, 10, 'transactional'), kw('land for sale beattyville ky', 40, 20), kw('land for sale owner financing', 900, 45)]);

    // 1. AI Brand Performance: suggestion, save the local set by POST, side-by-side panel
    res = await get(`/ai/brand-performance?project=${project.id}`);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Local prompt set/);
    assert.match(res.body, /Generic prompts vs local prompts/);
    assert.match(res.body, /ANTHROPIC_API_KEY/);
    res = await post(`/ai/brand-performance?project=${project.id}`, { action: 'save-local', local_prompts: 'best real estate agent in Beattyville KY\nwho sells land in Lee County Kentucky' });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Saved 2 local prompt/);
    assert.equal((await one('SELECT COUNT(*) AS n FROM ai_prompts WHERE prompt_set = "local"')).n, 2);
    const lp = await one('SELECT id FROM ai_prompts WHERE prompt_set = "local" LIMIT 1');
    await q('INSERT INTO ai_runs (project_id, prompt_id, engine, prompt, answer, mentions_brand, cited_domains) VALUES (?, ?, "chatgpt", "best real estate agent in Beattyville KY", "1. **Acme Property Group** - local and reliable.", 1, ?)', [project.id, lp.id, JSON.stringify(['acmeproperty.example'])]);
    res = await get(`/ai/brand-performance?project=${project.id}`);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Share of voice by brand: local prompts/);
    assert.match(res.body, /Acme Property Group/);
    res = await get(`/ai/brand-performance?project=${project.id}&format=print`);
    assert.equal(res.statusCode, 200);

    // 2. Discoveries > Opportunities + weekly task list (POST through the tool page)
    res = await get(`/reports/discoveries?tab=opportunities&project=${project.id}`);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Weekly task list/);
    assert.match(res.body, /land for sale beattyville ky/);
    assert.match(res.body, /add to weekly tasks/);
    res = await post(`/reports/discoveries?tab=opportunities&project=${project.id}`, { action: 'add-task', keyword: 'land for sale beattyville ky', page: 'https://acmeproperty.example/beattyville/', change: 'Tighten title', effect: 'top 3' });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Added to this week/);
    assert.equal((await one('SELECT owner FROM weekly_tasks')).owner, 'Marcos');
    res = await get('/reports/discoveries');
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Opportunities/);

    // 3. Organic Rankings striking distance (cached response, no credentials needed)
    res = await get(`/seo/organic-rankings?domain=acmeproperty.example&location=2840&tab=positions&filter=pos4-20&project=${project.id}`);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Striking distance by URL/);
    assert.match(res.body, /on-page-checker\?url=https%3A%2F%2Facmeproperty.example%2Fbeattyville%2F/);
    res = await get(`/seo/organic-rankings?domain=acmeproperty.example&location=2840&project=${project.id}`);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Striking distance \(positions 4-20/);

    // 4. Topic Finder labels and template titles
    res = await post(`/content/topic-finder?keyword=land%20for%20sale&run=1&project=${project.id}`, {}); // SaaS: Run is a POST
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /low-hanging fruit/);
    assert.match(res.body, /Title ideas \(template/);

    // 5. Content Optimizer page (empty state mentions the up-to-5 targets)
    res = await get(`/content/optimizer?project=${project.id}`);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /up to 5, comma-separated/);
  } finally { config.dataforseo.login = saved.login; config.dataforseo.password = saved.pass; config.anthropicKey = saved.key; }
});
