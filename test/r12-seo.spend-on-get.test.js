// r12 track 6 acceptance: no page this track added or changed spends DataForSEO or Claude money, calls out, or queues
// work on a GET, whatever the query string says (run=1, confirm=1, action fields). Same probe as r11-seo.spend-on-get.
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
    if (/dataforseo\.com|anthropic\.com|x\.ai/i.test(url)) { paid.push(url); throw new Error(`paid call on GET: ${url}`); }
    if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(url)) { paid.push(`network: ${url}`); throw new Error(`network call on GET: ${url}`); }
    return realFetch(u, opts);
  };
});
after(async () => { globalThis.fetch = realFetch; await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); });

async function counts() {
  const tables = (await q("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE() AND (table_name LIKE 'spend%' OR table_name IN ('usage_ledger', 'jobs', 'api_cache', 'serp_snapshots', 'outreach_prospects', 'outreach_drafts', 'backlink_snapshots', 'link_alerts', 'bot_log_imports', 'bot_hits', 'ai_runs', 'ai_locations'))")).map((r) => r.t || r.TABLE_NAME);
  const out = {};
  for (const t of tables) out[t] = Number((await one(`SELECT COUNT(*) AS n FROM \`${t}\``)).n);
  return out;
}

test('GET never spends, calls out, writes or queues on any page this track touched', async () => {
  await resetTables();
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'r12spend@example.com', password: 'longenough123', name: 'S', workspace: 'Spend Co' } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "internal"');
  await q('UPDATE users SET ui_mode = "advanced"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  const b = createBrowser(app, { cookie });
  const p = (await one('SELECT id FROM projects LIMIT 1')).id;
  await q('INSERT INTO keywords (project_id, keyword, location_code, device) VALUES (?, "roof repair richmond ky", 1017874, "desktop")', [p]);
  const before = await counts();
  const R = `project=${p}&run=1&confirm=1`;
  const pages = [
    `/seo/opportunities?${R}`,
    `/seo/opportunities?${R}&tab=backlink`,
    `/reports/discoveries?${R}&tab=opportunities&action=add-task&keyword=x`,
    `/seo/competitor-backlinks?${R}&view=outreach&o_action=add&o_domain=kyroofers.org`,
    `/seo/competitor-backlinks?${R}&view=outreach&o_action=draft&o_id=1`,
    `/pr/alerts?${R}`,
    `/seo/domain-overview?${R}&domain=acmeroofing.example&links=all`,
    `/seo/domain-overview?${R}&domain=acmeroofing.example&links=live`,
    `/seo/keyword-overview?${R}&keyword=roof%20repair`,
    `/seo/serp-checker?${R}&keyword=roof%20repair&location=1017874`,
    `/seo/keyword-strategy?${R}&tab=pages`,
    `/seo/keyword-gap?${R}&domain=acmeroofing.example&competitors=rival.com`,
    `/seo/agent-readiness?${R}&tab=bots&bot_action=import&log=x`,
    `/ai/visibility?${R}`,
    `/ai/prompt-tracking?${R}&action=run`,
    `/ai/brand-performance?${R}`,
  ];
  for (const url of pages) {
    const r = await b.get(url);
    assert.ok(r.statusCode < 500, `${url} -> ${r.statusCode} ${String(r.body).slice(0, 200)}`);
  }
  assert.deepEqual(paid, [], 'no paid or outside call on GET');
  const after = await counts();
  for (const [t, n] of Object.entries(after)) assert.equal(n, before[t], `${t} changed on GET (${before[t]} -> ${n})`);
});
