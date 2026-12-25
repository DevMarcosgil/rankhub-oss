// UX reskin step 3 (docs/ux/UX-DESIGN-GUIDE.md section 3): tool page header. Breadcrumb, H1 "Tool: target"
// (20px/600), How to use + Export to PDF at top right with the API button kept, control chips, then sub-tabs.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { load } from 'cheerio';
import { dbAvailable, resetTables, cookieFrom, browserRequest } from './helpers.js';

delete process.env.DATAFORSEO_LOGIN;
delete process.env.DATAFORSEO_PASSWORD;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q } = await import('../src/db.js');
const { getTool, registerTool } = await import('../src/tools/registry.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(resetTables);

async function signup() {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'hd@example.com', password: 'longenough123', name: 'H', workspace: 'Hd Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '2840' } });
  return { cookie };
}
async function withHandler(key, handler, fn) {
  const real = getTool(key);
  registerTool(key, handler, real?.meta);
  try { return await fn(); } finally { if (real) registerTool(key, real.handler, real.meta); }
}
const h1 = (b) => b.match(/<h1>([\s\S]*?)<\/h1>/)[1];

test('header: "Tool: target" H1, How to use, Export to PDF and the API button; controls before sub-tabs', async () => {
  const { cookie } = await signup();
  const stub = async () => ({ state: 'ok', tabs: [{ key: 'overview', label: 'Overview' }, { key: 'growth', label: 'Growth report' }], tables: [{ title: 'T', columns: [{ key: 'a', label: 'A' }], rows: [{ a: 1 }] }] });
  await withHandler('seo/domain-overview', stub, async () => {
    const b = (await app.inject({ method: 'GET', url: '/seo/domain-overview?domain=acmeproperty.example', headers: { cookie } })).body;
    assert.equal(h1(b), 'Domain Overview: <span class="h1-target">acmeproperty.example</span>');
    const $ = load(b);
    const menu = $('.page-head .classic-page-options');
    assert.equal(menu.find('a[href$="#seo-roadmap"]').text().trim(), 'How to use');
    const project = $('form.controls input[name=project]').val();
    assert.match(project, /^\d+$/);
    assert.equal(menu.find('a[href$="#seo-roadmap"]').attr('href'), `/seo/dashboard?project=${project}#seo-roadmap`);
    const pdf = menu.find('a[href*="format=pdf"]');
    assert.equal(pdf.text().trim(), 'Export to PDF');
    const exportUrl = new URL(pdf.attr('href'), 'https://rankhub.example');
    assert.equal(exportUrl.pathname, '/seo/domain-overview');
    assert.deepEqual(Object.fromEntries(exportUrl.searchParams), { domain: 'acmeproperty.example', project, format: 'pdf' });
    assert.equal(menu.find('.api-call').length, 1, 'the API button stays in the header');
    assert.doesNotMatch(b, />CSV<\/a>/, 'CSV stays on the table');
    assert.equal($('form.inputs.controls').nextAll('nav.subtabs').length, 1, 'controls, then sub-tabs');
    const active = $('nav.subtabs a.active[aria-current=page]');
    assert.equal(active.text(), 'Overview');
    assert.equal(new URL(active.attr('href'), 'https://rankhub.example').searchParams.get('tab'), 'overview');
    // The project now lives in the switcher, not in the header.
    assert.doesNotMatch(b, /<p class="project-tag">/);
  });
});

test('header: the target falls back to the project for project tools, and is left off when there is none', async () => {
  const { cookie } = await signup();
  const site = (await app.inject({ method: 'GET', url: '/seo/site-audit', headers: { cookie } })).body;
  assert.equal(h1(site).split(' <span class="chip')[0], 'Site Audit: <span class="h1-target">acmeroofing.example</span>');
  await withHandler('seo/keyword-overview', async () => ({ state: 'empty', message: 'Enter a keyword' }), async () => {
    const kw = (await app.inject({ method: 'GET', url: '/seo/keyword-overview', headers: { cookie } })).body;
    assert.equal(h1(kw), 'Keyword Overview');
    const kw2 = (await app.inject({ method: 'GET', url: '/seo/keyword-overview?keyword=%3Cscript%3Ex', headers: { cookie } })).body;
    assert.equal(h1(kw2), 'Keyword Overview: <span class="h1-target">&lt;script&gt;x</span>', 'the target is escaped');
  });
});

test('header: SEO guide stays available to internal workspaces; print keeps the project and drops the buttons', async () => {
  const { cookie } = await signup();
  await q('UPDATE workspaces SET plan = "internal"');
  const b = (await app.inject({ method: 'GET', url: '/seo/top-pages', headers: { cookie } })).body;
  assert.match(load(b)('.page-head .classic-page-options a[href$="#seo-roadmap"]').attr('href'), /^\/seo\/dashboard\?project=\d+#seo-roadmap$/);
  const pr = (await app.inject({ method: 'GET', url: '/seo/top-pages?format=print', headers: { cookie } })).body;
  assert.match(pr, /<p class="project-tag">Project: <strong>CRR<\/strong>/);
  assert.doesNotMatch(pr, /Export to PDF|head-links|class="api-call/);
});

test('header css: H1 20px/600, chip-height controls, underlined sub-tabs', () => {
  const css = fs.readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');
  assert.match(css, /\.page-head h1 \{ font-size: 20px; font-weight: 600;/);
  assert.match(css, /\.inputs\.controls select \{ height: 26px;/);
  assert.match(css, /\.subtabs a\.active \{ color: var\(--ink\); border-bottom-color: var\(--accent\); font-weight: 600; \}/);
});
