// test/mobile.r10-phone.test.js — r10 phone track (2026-10-05): BUG-005 and the 24 phone-layout issues from the E2E run
// (MOB-001..024, D:\My Drive\Claude\rankhub\E2E-TEST-RUN-2026-10-05.md). Three layers, like test/mobile.layout.test.js:
//   1. the CSS and markup the fixes rely on (no database);
//   2. server render: the phone header on custom-head tools, the table scroll boxes, the Agenda default, the
//      read-only job overview and the crew back link;
//   3. a real 390x844 render in headless Chrome (skipped without Chrome): every page the report named fills the screen,
//      never scrolls sideways, shows a heading and has no control under 24 px (WCAG 2.5.8; links inside a line of text are
//      exempt), with 44 px job tabs and Sign / Clear; then the same pages at 1280 px keep the desktop layout.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { hashToken } from '../src/util/token-hash.js';
const PHONE_SHARE = 'r10phonesharetoken01'.padEnd(48, 'x'); // report share links are 48 characters (migration 253)

process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-r10-phone-'));
process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const field = await import('../src/field/store.js');
const crm = await import('../src/crm/store.js');
const photos = await import('../src/field/photos.js');
const proposals = await import('../src/field/proposals.js');
const { seedRoofr } = await import('./field.roofr3.fixture.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const { TARGETS } = await import('./mobile.r10-targets.js');

const root = path.resolve(import.meta.dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
// The phone media block that starts at `marker` (its body up to the matching close brace).
function mediaBlock(css, marker) {
  const at = css.indexOf(marker); if (at < 0) return '';
  const open = css.indexOf('{', css.indexOf('@media (max-width: 768px)', at));
  let depth = 0;
  for (let i = open; i < css.length; i++) { if (css[i] === '{') depth++; else if (css[i] === '}' && --depth === 0) return css.slice(open + 1, i); }
  return '';
}

// ---------- 1. CSS and markup (no database) ----------
test('BUG-005 / MOB-001: the CRM skin gives the content the full width on a phone (its sidebar column outranked app.css)', () => {
  const crmCss = read('public/skin-crm.css');
  const phone = crmCss.slice(crmCss.lastIndexOf('@media (max-width: 768px)'));
  assert.match(phone, /\[data-app="crm"\] \.shell, \[data-app="crm"\] body\.rail-collapsed \.shell \{ grid-template-columns: minmax\(0, 1fr\); \}/);
  // Desktop rule untouched: the 232 px sidebar column still applies above 768 px.
  assert.match(crmCss.slice(0, crmCss.lastIndexOf('@media (max-width: 768px)')), /\[data-app="crm"\] \.shell \{ grid-template-columns: var\(--nav-w\) minmax\(0, 1fr\);/);
});

test('r10 phone CSS lives inside one max-width 768px block (desktop untouched) and covers each fix', () => {
  const css = read('public/app.css');
  const marker = '/* ---- r10 phone fixes (2026-10-05';
  const at = css.indexOf(marker);
  assert.ok(at > 0, 'r10 block present');
  const tail = css.slice(at);
  const afterComment = tail.slice(tail.indexOf('*/') + 2).trimStart();
  assert.ok(afterComment.startsWith('@media (max-width: 768px) {'), 'the block is a phone media query');
  const block = mediaBlock(css, marker);
  for (const rule of [
    '.ph-head > *, .ph-bar > *, .feed-head > * { min-width: 0; max-width: 100%; }', // MOB-002/003
    '.ph-bar[hidden] { display: none; }',
    '.table-tools { flex-wrap: wrap; max-width: 100%; }', // MOB-008..010
    '.field-tabs a, .list-chips a { flex: 0 0 auto; display: inline-flex; align-items: center; min-height: 44px;', // MOB-013/023
    '.content .expand { width: 44px; height: 44px; }', // MOB-015/024
    '.content th a { display: inline-flex; align-items: center; min-height: 44px; }', // MOB-018 sort links
    '.pub-main .btn, .pub-main .btn-ghost, .pub-main button { min-height: 44px; height: auto; }', // MOB-014
    '.content table.kv-ro th { text-align: left;', // MOB-022
  ]) assert.ok(block.includes(rule), `phone rule: ${rule}`);
  // Base mobile styles. Classic also contains wide tables on larger displays.
  assert.ok(mediaBlock(css, '/* ---- Phone layout (r9 mobile').includes('.table-wrap, .m-scroll { overflow-x: auto;'), 'm-scroll scrolls on a phone');
  // 24 px ticks (WCAG 2.5.8 minimum) instead of 20 px.
  // lsa-leads (#145): flex: none so a long label beside the box cannot squeeze it below 24 px.
  assert.ok(css.includes('.content input[type=checkbox], .content input[type=radio] { width: 24px; height: 24px; flex: none; }'));
});

test('MOB-021: the app viewport lets Android resize content for the keyboard (chat composer stays visible)', () => {
  assert.match(read('views/layout.ejs'), /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">/);
});

test('MOB-011: the report share / print view scrolls wide tables inside their box on a phone screen, print unchanged', () => {
  const r = read('views/report.ejs');
  const line = r.split(/\r?\n/).find((l) => l.includes('@media screen and (max-width: 768px)')) || '';
  assert.ok(line.includes('table { display:block; max-width:100%; overflow-x:auto; }'), 'phone screens scroll tables');
  assert.match(r, /@media print \{ body \{ background:#fff; \}/, 'print rules still there');
});

// ---------- 2. server render ----------
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

async function tenant(email, mode = 'advanced') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Other', `other-${email.split('@')[0]}.example`]);
  await q('UPDATE users SET ui_mode=? WHERE id=?', [mode, userId]);
  const session = signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session}; rh_project=${projectId}` });
  const must = async (tool, payload) => { const r = await b.post(`/field/${tool}?format=json&project=${projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { b, session, projectId, workspaceId, userId, scope: { workspaceId, projectId, userId }, must };
}

// Jobs with long names, photos, a draft and a sent proposal, contacts, a worker with time, a report.
async function seedPhone(t) {
  const f = await seedRoofr(t, { customer_name: 'Dana Ross-Whitfield Longname', address: '1234 Extraordinarily Long Road Name, Richmond KY 40475' });
  const draft = await proposals.createProposal(t.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  await q('UPDATE field_catalog SET cost_cents=500 WHERE cost_cents IS NULL AND project_id=?', [t.projectId]);
  const toSend = await proposals.createProposal(t.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  const sent = await proposals.sendProposal(t.scope, { id: toSend.id });
  for (const [n, st] of [['Pat Moore', 'Scheduled'], ['Sam Jordan-Fitzgerald', 'In Progress']]) await field.createJobTx(t.scope, { customer_name: n, status: st, price: '12400' });
  let photoId = null;
  for (let i = 0; i < 3; i++) { const ph = await photos.insertPhoto(t.scope, { client_uuid: `00000000-0000-4000-8000-0000000000${10 + i}`, job_id: f.job.id, stage: 'before', caption: `photo ${i}` }); photoId = photoId || ph.id; }
  for (const n of ['Avery Stone', 'Jordan Blake']) await crm.createContactTx(t.scope, { name: n, email: `${n.split(' ')[0].toLowerCase()}@example.com` });
  const wk = await field.createWorker(t.scope, { name: 'Crew Lead', hourly_rate: '30' });
  await field.addTimeEntry(t.scope, { worker_id: wk.id, job_id: f.job.id, minutes: '120' });
  await q('INSERT INTO reports (workspace_id, project_id, name, widgets, share_token_hash, share_token_hint, schedule, recipient) VALUES (?,?,?,?,?,?,?,?)', [t.workspaceId, t.projectId, 'Monthly', JSON.stringify(['seo/organic-rankings', 'field/profit']), hashToken(PHONE_SHARE), PHONE_SHARE.slice(-6), 'none', null]);
  return { jobId: f.job.id, draftId: draft.id, publicPath: sent.public_path, photoId };
}

test('MOB-012: Writing Assistant and On-Page campaigns draw their own desktop head and now carry the phone header', async () => {
  const t = await tenant('r10-head@test.local');
  for (const url of ['/seo/writing-assistant', '/seo/on-page-checker?tab=campaign']) {
    const r = await t.b.get(url);
    assert.equal(r.statusCode, 200, url);
    assert.match(r.body, /<div class="m-head">\s*<p class="m-title" role="heading" aria-level="1">/, `${url}: phone header`);
    assert.match(r.body, /class="topmenu m-dots"[\s\S]*?Export to PDF/, `${url}: page menu`);
  }
  // A Semrush-head tool page renders it once; the Job Board moved to the crm-head shape (Field look #334), which is its own phone header.
  const map = (await t.b.get('/field/map')).body;
  assert.equal(map.split('<div class="m-head">').length - 1, 1, 'one phone header on a shared-head page');
  const board = (await t.b.get('/field/board')).body;
  assert.match(board, /<header class="crm-head">[\s\S]*?<h1>Jobs<\/h1>/);
  assert.equal(board.split('<div class="m-head">').length - 1, 0, 'a crm-head page draws no m-head (same as /crm/contacts)');
});

test('MOB-004/005/006: wide tables get a scroll box; the Agenda is the phone default (BUG-042)', async () => {
  const t = await tenant('r10-tables@test.local');
  const s = await seedPhone(t);
  // Roofr lane H made cards the default list view and moved Customer to the first column; the scroll box is still checked on the table view.
  assert.match((await t.b.get('/field/proposals?view=table')).body, /<div class="m-scroll"><table class="data"><thead><tr><th><a href="[^"]*">Customer/);
  const prop = (await t.b.get(`/field/proposal?id=${s.draftId}`)).body;
  assert.match(prop, /<div class="m-scroll"><table class="data"><thead><tr><th>Item<\/th>/);
  assert.match((await t.b.get('/ai/prompt-tracking')).body, /<div class="m-scroll"><table class="data"><thead><tr><th>Engine<\/th>/);
  const cal = (await t.b.get('/field/calendar')).body;
  assert.match(cal, /matchMedia\('\(max-width: 768px\)'\)\.matches\) \{ u\.searchParams\.set\('view', 'agenda'\)/);
  assert.match(cal, /!u\.searchParams\.has\('view'\)/, 'an explicit ?view= is respected');
});

test('MOB-022: read-only job overview is a label: value table; the crew back link reads "Job board"', async () => {
  const t = await tenant('r10-crew@test.local', 'simple');
  const s = await seedPhone(t);
  const html = (await t.b.get(`/field/job?job=${s.jobId}`)).body;
  assert.match(html, /<a class="field-back" href="\/field\/board\?project=\d+">‹ Job board<\/a>/);
  // The read-only overview (a role without jobs.edit) is the kv-ro table the phone CSS lays out label: value.
  const view = read('views/tools/field-job.ejs');
  // \r?\n: a Windows checkout (core.autocrlf=true) writes the view with CRLF; git stores it LF. MOB-022 failed only there.
  assert.match(view, /<div class="panel"><table class="kv-ro"><tbody>\r?\n  <% \[\['company','Company'\]/);
  // SEO and CRM keep "Back to home" (their home is a real Simple home).
  assert.match((await t.b.get('/seo/backlinks')).body, /<a class="back-home" href="\/seo">‹ Back to home<\/a>/);
});

// ---------- 3. real phone-width render (headless Chrome) ----------
const hasChrome = fs.existsSync(DEFAULT_CHROME);
// Fake DataForSEO for the toolbar check (MOB-008..010): ranked keywords with rows, so tables render their toolbar.
const realFetch = globalThis.fetch;
function fakeDataForSeo() {
  const kw = (k, v) => ({ keyword: k, keyword_info: { search_volume: v, cpc: 1 }, keyword_properties: { keyword_difficulty: 20 }, search_intent_info: { main_intent: 'commercial' } });
  const items = Array.from({ length: 8 }, (_, i) => ({ keyword_data: kw(`roof repair keyword ${i} richmond kentucky`, 900 - i * 50), ranked_serp_element: { serp_item: { type: 'organic', rank_group: 3 + i, rank_absolute: 3 + i, url: `https://r10-chrome.example/service-area/long-page-${i}/`, etv: 1 } } }));
  globalThis.fetch = async (u, opts) => {
    const s = String(u && u.url ? u.url : u);
    if (!/dataforseo\.com/.test(s)) return realFetch(u, opts);
    const result = /ranked_keywords/.test(s) ? [{ total_count: items.length, metrics: { organic: { count: items.length, etv: 9 } }, items }] : [{ total_count: 0, items: [] }];
    return new Response(JSON.stringify({ status_code: 20000, cost: 0, tasks: [{ status_code: 20000, cost: 0, result }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

// The profit summary fits at desktop width. The editable pricing lines are
// wider and must scroll locally, with the final control still reachable.
async function checkProposalTables(phone, width) {
  const layout = await phone.evaluate(`(() => {
    const root = document.documentElement;
    const summary = document.querySelector('.roofr > .m-scroll');
    const startY = window.scrollY;
    const editors = [...document.querySelectorAll('.lb-editor .lb-lines')].map(table => {
      const box = table.parentElement;
      const remove = table.querySelector('tbody td:last-child input[type=checkbox]');
      const bounds = box.getBoundingClientRect();
      const first = table.tHead.rows[0].cells[0].getBoundingClientRect();
      box.scrollLeft = box.scrollWidth;
      remove.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
      const end = remove.getBoundingClientRect();
      const result = { overflow: getComputedStyle(box).overflowX, moved: box.scrollLeft,
        fits: bounds.left >= 0 && bounds.right <= root.clientWidth && box.scrollHeight <= box.clientHeight + 1,
        firstVisible: first.left >= bounds.left - 1 && first.right <= bounds.right + 1,
        reachable: document.elementFromPoint(end.left + end.width / 2, end.top + end.height / 2) === remove };
      box.scrollLeft = 0;
      return result;
    });
    window.scrollTo({ top: startY, behavior: 'instant' });
    return { page: root.scrollWidth, summaryFits: summary.scrollWidth <= summary.clientWidth + 1, editors };
  })()`);
  assert.equal(layout.page, width, 'proposal stays within the viewport');
  if (width === 1280) assert.ok(layout.summaryFits, 'desktop profit summary needs no scrolling');
  assert.ok(layout.editors.length, 'proposal has editable pricing lines');
  for (const editor of layout.editors) {
    assert.match(editor.overflow, /^(auto|scroll)$/);
    assert.ok(editor.moved > 0 && editor.fits && editor.firstVisible && editor.reachable, `pricing editor at ${width}px: ${JSON.stringify(editor)}`);
  }
}

test('phone render at 390x844: the reported pages fill the screen, never scroll sideways, show a heading, no control under 24 px; desktop keeps its layout', { skip: hasChrome ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
  const t = await tenant('r10-chrome@test.local');
  const s = await seedPhone(t);
  fakeDataForSeo();
  try {
    const warm = await t.b.post(`/seo/organic-rankings?project=${t.projectId}`, { domain: 'r10-chrome.example', run: '1' });
    assert.equal(warm.statusCode, 200);
  } finally { globalThis.fetch = realFetch; }
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const pages = [
    '/crm/contacts', '/crm/opportunities', '/crm/conversations', '/crm/tasks', '/crm/calendars', '/crm/url-redirects', '/crm/custom-fields?tab=tags', '/crm/workflows', '/crm/attribution', // MOB-001, 012, 015, 016, 024
    '/field/feed', '/field/photos', `/field/job?job=${s.jobId}&tab=photos`, // MOB-002, 003, 018
    '/field/proposals', `/field/proposal?id=${s.draftId}`, '/ai/prompt-tracking', '/ai/brand-performance', // MOB-004..007
    '/seo/organic-rankings?domain=r10-chrome.example', '/seo/domain-overview', '/seo/local-volume', // MOB-008..010
    `/reports/share/${PHONE_SHARE}?print=1`, '/seo/writing-assistant', // MOB-011, 012
    `/field/job?job=${s.jobId}`, s.publicPath, '/social/poster', `/field/photo?id=${s.photoId}`, // MOB-013, 014, 016, 017
    '/field/timesheets', '/field/profit', '/seo/dashboard', '/seo/position-tracking', '/field/search?q=26', '/field/map', '/field/chat', '/field/calendar', // MOB-018..023
  ];
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: t.session, rh_project: t.projectId });
    const bad = [];
    for (const url of pages) {
      const m = await phone.open(base + url, 800);
      if (url === `/field/proposal?id=${s.draftId}`) await checkProposalTables(phone, 390);
      const tg = await phone.evaluate(TARGETS(24));
      if (m.overflow) bad.push(`${url}: scrolls sideways to ${m.sw}px ${JSON.stringify(m.offenders.slice(0, 2))}`);
      if (tg.mainW < 389) bad.push(`${url}: content column ${tg.mainW}px of 390`);
      if (!tg.heading) bad.push(`${url}: no heading on screen`);
      if (tg.small.length) bad.push(`${url}: ${tg.small.length} controls under 24px ${JSON.stringify(tg.small.slice(0, 3))}`);
    }
    assert.deepEqual(bad, []);

    // MOB-013 (Field look 2026-10-31 / daily work 2026-11-20): primary job tabs plus an
    // "All job sections" disclosure. Targets stay 44 px+; the page must not scroll sideways.
    await phone.open(`${base}/field/job?job=${s.jobId}`);
    const nav = await phone.evaluate("(() => { const primary = document.querySelector('nav.field-job-primary'); const d = document.querySelector('details.field-job-sections'); if (!d) return { primaryShown: !!(primary && getComputedStyle(primary).display !== 'none'), summaryH: 0, links: 0, minH: 0, sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth }; d.open = true; const a = [...(primary ? primary.querySelectorAll('a') : []), ...d.querySelectorAll('nav a')]; const summary = d.querySelector('summary'); return { primaryShown: !!(primary && getComputedStyle(primary).display !== 'none'), summaryH: Math.round(summary.getBoundingClientRect().height), links: a.length, minH: a.length ? Math.min(...a.map((x) => Math.round(x.getBoundingClientRect().height))) : 0, sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth }; })()");
    assert.ok(nav.primaryShown && nav.summaryH >= 44 && nav.links > 0 && nav.minH >= 44 && !nav.sideways, `job section menu ${JSON.stringify(nav)}`);
    // MOB-014: Sign and Clear on the public proposal page are 44 px tall.
    await phone.open(base + s.publicPath);
    const sign = await phone.evaluate("['sign', 'clear'].map((id) => Math.round(document.getElementById(id).getBoundingClientRect().height))");
    assert.ok(sign.every((h) => h >= 44), `Sign/Clear ${sign}`);
    // MOB-023 / BUG-042: no view picked on a phone → Agenda; an explicit Month stays Month.
    await phone.open(`${base}/field/calendar`, 1200);
    assert.match(await phone.evaluate('location.search'), /view=agenda/);
    await phone.open(`${base}/field/calendar?view=month`);
    assert.match(await phone.evaluate('location.search'), /view=month/);
    // MOB-017: photo editor colour swatches are 44 px circles (they were 28 px wide ovals).
    await phone.open(`${base}/field/photo?id=${s.photoId}`);
    const sw = await phone.evaluate("(() => { const a = document.getElementById('pe-annotate'); if (a) a.hidden = false; return [...document.querySelectorAll('.pe-swatch')].map((x) => { const r = x.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)]; }); })()");
    assert.ok(sw.length > 0 && sw.every(([w, h]) => w >= 44 && h >= 44 && w === h), `swatches ${JSON.stringify(sw)}`);
    // MOB-003: the bulk bar stays hidden until Select is pressed.
    await phone.open(base + '/field/photos');
    assert.equal(await phone.evaluate("getComputedStyle(document.getElementById('ph-bar')).display"), 'none');

    // Desktop: the CRM sidebar, job tabs and the proposal tables fit the viewport.
    await phone.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
    await phone.open(base + '/crm/contacts');
    assert.match(await phone.evaluate("getComputedStyle(document.querySelector('.shell')).gridTemplateColumns"), /^248px /, 'Classic desktop CRM uses the shared 248px sidebar');
    assert.equal(await phone.evaluate("getComputedStyle(document.querySelector('.rail .iconrail')).display"), 'none');
    await phone.open(`${base}/field/job?job=${s.jobId}`);
    assert.equal(await phone.evaluate("getComputedStyle(document.querySelector('nav.field-job-primary')).display"), 'grid');
    assert.ok(await phone.evaluate("parseFloat(getComputedStyle(document.querySelector('nav.field-job-primary a')).minHeight) >= 44"), 'desktop job tabs stay at least 44px tall');
    await phone.open(`${base}/field/proposal?id=${s.draftId}`);
    await checkProposalTables(phone, 1280);
    await phone.open(`${base}/field/calendar`, 1000);
    assert.doesNotMatch(await phone.evaluate('location.search'), /view=agenda/, 'desktop keeps Month');
    assert.equal(await phone.evaluate("getComputedStyle(document.querySelector('.m-head') || document.body).display === 'none' || !document.querySelector('.m-head')"), true);
  } finally { await phone.close(); }
});
