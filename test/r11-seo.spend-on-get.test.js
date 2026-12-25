// r11 Track E acceptance: no page this track touched spends DataForSEO or Claude money (or queues paid work) on a GET,
// even with run=1 / action=... / confirm=1 in the URL. Every outgoing fetch is trapped: a call to the DataForSEO or
// Anthropic hosts fails the test, and so does any new spend row, usage row or queued job.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'sk-test-not-real';
const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');

const realFetch = globalThis.fetch;
const paid = [];
let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (u, opts) => {
    const url = String(u?.url || u);
    if (/dataforseo\.com|anthropic\.com/i.test(url)) { paid.push(url); throw new Error(`paid call on GET: ${url}`); }
    if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(url)) { paid.push(`network: ${url}`); throw new Error(`network call on GET: ${url}`); }
    return realFetch(u, opts);
  };
});
after(async () => { globalThis.fetch = realFetch; await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); });

async function counts() {
  const tables = (await q("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND (table_name LIKE 'spend%' OR table_name IN ('usage_ledger', 'jobs', 'api_cache'))")).map((r) => r.t || r.TABLE_NAME);
  const out = {};
  for (const t of tables) out[t] = Number((await one(`SELECT COUNT(*) AS n FROM \`${t}\``)).n);
  return out;
}

test('GET never spends on any page this track touched, whatever the query string says', async () => {
  await resetTables();
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'r11spend@example.com', password: 'longenough123', name: 'S', workspace: 'Spend Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "internal"');
  await q('UPDATE users SET ui_mode = "advanced"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const b = createBrowser(app, { cookie });
  const p = (await one('SELECT id FROM projects LIMIT 1')).id;
  await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "roof repair richmond ky", 1017874, "desktop")', [p]);
  const before = await counts();
  const R = `project=${p}&run=1`;
  const pages = [
    `/seo/dashboard?${R}&action=setup`,
    `/seo/domain-overview?${R}&domain=acmeroofing.example`,
    `/seo/compare-domains?${R}&domain=acmeroofing.example&competitors=rival.com`,
    `/seo/backlinks?${R}&domain=acmeroofing.example&broken=1`,
    `/seo/referring-domains?${R}&domain=acmeroofing.example`,
    `/seo/backlink-audit?${R}&domain=acmeroofing.example&action=disavow&host=bad.example`,
    `/seo/backlink-engine?${R}&confirm=1&domain=acmeroofing.example`,
    `/seo/backlink-engine?${R}&verify=1&domain=acmeroofing.example`,
    `/seo/keyword-strategy?${R}&keyword=roof%20repair&save=1`,
    `/seo/topic-research?${R}&keyword=roof%20repair&headlines=1`,
    `/seo/writing-assistant?${R}&keyword=roof%20repair&wa_action=score`,
    `/content/optimizer?${R}&keyword=roof%20repair&url=https%3A%2F%2Facmeroofing.example%2F&rewrite=1`,
    `/content/my-content?${R}`,
    `/seo/position-tracking?${R}&action=check`,
    `/seo/site-audit?${R}&action=start`,
    `/seo/site-audit?${R}&action=tick&tab=links`,
    `/seo/broken-links?${R}&action=run`,
    `/seo/authority-score?${R}`,
    `/seo/traffic-insights?${R}`,
    `/pr/alerts?${R}`,
    `/reports/portfolio-audit?${R}&action=run_all`,
    `/reports/portfolio-audit?project=${p}&format=csv`,
  ];
  for (const url of pages) {
    const r = await b.get(url);
    assert.ok(r.statusCode < 500, `${url} -> ${r.statusCode} ${String(r.body).slice(0, 200)}`);
  }
  await q('UPDATE users SET ui_mode = "simple"');
  for (const url of [`/seo?project=${p}`, `/simple/setup?step=3&project=${p}`]) {
    const r = await b.get(url);
    assert.ok(r.statusCode < 500, `${url} -> ${r.statusCode}`);
  }
  assert.deepEqual(paid, [], 'no paid or outside call on GET');
  const after = await counts();
  for (const [t, n] of Object.entries(after)) assert.equal(n, before[t], `${t} changed on GET (${before[t]} -> ${n})`);
});
