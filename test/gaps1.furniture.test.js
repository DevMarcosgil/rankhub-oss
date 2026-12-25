import { browserRequest } from './helpers.js';
// Lane 1: shared page furniture — compare bar, automatic row links, column/range scripts, ?d= switch.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { dbAvailable, resetTables, cookieFrom } from './helpers.js';

delete process.env.DATAFORSEO_LOGIN;
delete process.env.DATAFORSEO_PASSWORD;

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { getTool, registerTool } = await import('../src/tools/registry.js');
const { TOOLKITS } = await import('../src/ia.js');

let app;
before(async () => { if (!ok) throw new Error('test DB unavailable'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { await resetTables(); });

async function signup(email = 'l1@example.com', withMgr = true) {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'L1', workspace: 'L1 Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'Acme Roofing', location_code: '2840' } });
  // Free plan caps projects at 1, so the second project goes in directly.
  if (withMgr) await q('INSERT INTO projects (workspace_id, name, domain, location_code) SELECT workspace_id, ?, ?, 2840 FROM users WHERE email = ?', ['MGR', 'acmeproperty.example', email]);
  return { cookie };
}

// Swap a tool handler for the duration of fn, then put the real one back.
async function withHandler(key, handler, fn) {
  const real = getTool(key);
  registerTool(key, handler, real?.meta);
  try { return await fn(); } finally { if (real) registerTool(key, real.handler, real.meta); }
}

const iaTools = TOOLKITS.flatMap((tk) => tk.sections.flatMap((s) => s.tools.map((t) => ({ key: `${tk.key}/${t.slug}`, t }))));

test('compare bar: four competitor boxes on tools that declare competitors, none elsewhere; repeated values reach the handler', async () => {
  const { cookie } = await signup();
  let seen = null;
  await withHandler('seo/keyword-gap', async ({ input }) => { seen = input.competitors; return { state: 'empty', message: 'stub' }; }, async () => {
    const res = await app.inject({ method: 'GET', url: '/seo/keyword-gap?competitors=a.com&competitors=b.com&competitors=', headers: { cookie } });
    assert.equal(res.statusCode, 200);
    assert.equal((res.body.match(/name="competitors"/g) || []).length, 4);
    assert.match(res.body, /aria-label="Competitor 4"/);
    assert.match(res.body, /class="compare-bar"/);
    assert.match(res.body, /value="a\.com"/);
    assert.deepEqual(seen, ['a.com', 'b.com']);
    // A pasted comma list still splits.
    await app.inject({ method: 'GET', url: '/seo/keyword-gap?competitors=x.com,%20y.com', headers: { cookie } });
    assert.deepEqual(seen, ['x.com', 'y.com']);
  });
  await withHandler('seo/organic-rankings', async () => ({ state: 'empty', message: 'stub' }), async () => {
    const res = await app.inject({ method: 'GET', url: '/seo/organic-rankings', headers: { cookie } });
    assert.doesNotMatch(res.body, /name="competitors"/);
  });
});

test('compare bar is only declared where the handler really reads input.competitors', () => {
  const src = fs.readdirSync('src/tools').filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(`src/tools/${f}`, 'utf8')).join('\n');
  const declared = iaTools.filter(({ t }) => t.inputs.includes('competitors')).map(({ key }) => key);
  assert.ok(declared.length >= 5);
  for (const key of declared) {
    // Every registration body of this key (up to the next registerTool) must touch input.competitors.
    const bodies = src.split("registerTool('").filter((b) => b.startsWith(`${key}'`));
    assert.ok(bodies.length, `${key} has a handler`);
    assert.ok(bodies.some((b) => /input\??\.competitors|input \|\| \{\}\)\.competitors|\(input\.competitors/.test(b)), `${key} reads input.competitors`);
  }
});

const stubTable = async () => ({
  state: 'ok',
  tables: [{
    title: 'Pages',
    columns: [{ key: 'url', label: 'URL' }, { key: 'keyword', label: 'Top keyword' }, { key: 'etv', label: 'Traffic', align: 'right', kind: 'int' }, { key: 'prompt', label: 'Keyword / prompt' }],
    rows: [
      { url: 'https://acmeroofing.example/roof-repair/', keyword: 'roof repair richmond ky', etv: 120, prompt: 'who fixes roofs' },
      { url: '/gutters/', keyword: '', etv: 4, prompt: null },
      { url: 'not a url', keyword: 'metal roof', etv: 1, prompt: null },
    ],
  }],
});

test('row links: keyword cells open Keyword Overview, URL cells get open + Brief (by keyword, else by url); absent from CSV and print', async () => {
  const { cookie } = await signup();
  await withHandler('seo/top-pages', stubTable, async () => {
    const res = await app.inject({ method: 'GET', url: '/seo/top-pages', headers: { cookie } });
    assert.equal(res.statusCode, 200);
    const b = res.body;
    assert.match(b, /href="\/seo\/keyword-overview\?keyword=roof%20repair%20richmond%20ky"/);
    assert.match(b, /href="https:\/\/acmeroofing.example\/roof-repair\/" target="_blank"/);
    assert.match(b, /href="\/content\/brief-generator\?keyword=roof%20repair%20richmond%20ky"/);
    // A path resolves against the domain; the row has no keyword, so its brief link goes by url.
    assert.match(b, /href="https:\/\/acmeroofing.example\/gutters\/" target="_blank"/);
    assert.equal((b.match(/brief-generator\?keyword=/g) || []).length, 1);
    assert.match(b, /href="\/content\/brief-generator\?url=https%3A%2F%2Fcentralroofrepair\.com%2Fgutters%2F"/);
    // A non-URL value gets no "open" link; a prompt column is not treated as a keyword.
    assert.doesNotMatch(b, /href="not a url"/);
    assert.doesNotMatch(b, /keyword-overview\?keyword=who/);
    // Columns menu + per-table key for remembered choices.
    assert.match(b, /data-table-key="0"/);
    assert.match(b, /data-col-toggle="3"/);

    const csv = await app.inject({ method: 'GET', url: '/seo/top-pages?format=csv&table=0', headers: { cookie } });
    assert.equal(csv.statusCode, 200);
    assert.doesNotMatch(csv.body, /open|Brief|keyword-overview/);
    assert.match(csv.body, /roof repair richmond ky/);

    const pr = await app.inject({ method: 'GET', url: '/seo/top-pages?format=print', headers: { cookie } });
    assert.equal(pr.statusCode, 200);
    assert.doesNotMatch(pr.body, /class="row-links"|data-col-toggle/);
  });
});

test('row links honour rowActions: false', async () => {
  const { cookie } = await signup();
  await withHandler('seo/top-pages', async () => { const vm = await stubTable(); vm.tables[0].rowActions = false; return vm; }, async () => {
    const res = await app.inject({ method: 'GET', url: '/seo/top-pages', headers: { cookie } });
    assert.doesNotMatch(res.body, /class="row-links"|keyword-overview\?keyword=/);
  });
});

test('?d=domain switches the project on a tool page and through GET /projects/select; other workspaces are out of reach', async () => {
  const { cookie } = await signup();
  const mgr = await one('SELECT id FROM projects WHERE domain = ?', ['acmeproperty.example']);
  await withHandler('seo/top-pages', async ({ project }) => ({ state: 'empty', message: `on ${project.domain}` }), async () => {
    const res = await app.inject({ method: 'GET', url: '/seo/top-pages?d=https://www.acmeproperty.example/', headers: { cookie } });
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /on acmeproperty.example/);
    assert.match(String(res.headers['set-cookie']), new RegExp(`rh_project=${mgr.id}`));
  });

  const sel = await app.inject({ method: 'GET', url: '/projects/select?d=acmeproperty.example&back=/settings/plan', headers: { cookie } });
  assert.equal(sel.statusCode, 302);
  assert.equal(sel.headers.location, '/settings/plan');
  assert.match(String(sel.headers['set-cookie']), new RegExp(`rh_project=${mgr.id}`));

  const byId = await app.inject({ method: 'GET', url: `/projects/select?project=${mgr.id}`, headers: { cookie } });
  assert.equal(byId.headers.location, '/seo/dashboard');

  // Open redirects are refused.
  for (const back of ['//evil.com', '/\\evil.com', 'https://evil.com']) {
    const r = await app.inject({ method: 'GET', url: `/projects/select?d=acmeproperty.example&back=${encodeURIComponent(back)}`, headers: { cookie } });
    assert.equal(r.headers.location, '/seo/dashboard');
  }

  // A second workspace cannot select the first one's project, by domain or id.
  const other = await signup('other@example.com', false);
  const r1 = await app.inject({ method: 'GET', url: '/projects/select?d=acmeproperty.example', headers: { cookie: other.cookie } });
  assert.doesNotMatch(String(r1.headers['set-cookie'] || ''), /rh_project/);
  const r2 = await app.inject({ method: 'GET', url: `/projects/select?project=${mgr.id}`, headers: { cookie: other.cookie } });
  assert.doesNotMatch(String(r2.headers['set-cookie'] || ''), /rh_project/);

  const anon = await app.inject({ method: 'GET', url: '/projects/select?d=acmeproperty.example' });
  assert.equal(anon.statusCode, 302);
  assert.match(anon.headers.location, /^\/login/);
});

test('public/app.js: date-like labels are detected, ranges count back from the last point, storage failures are swallowed', () => {
  const win = {};
  const ctx = {
    window: win,
    document: { addEventListener() {}, querySelectorAll: () => [], querySelector: () => null },
    location: { pathname: '/seo/domain-overview' },
  };
  Object.defineProperty(win, 'localStorage', { get() { throw new Error('blocked'); } });
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/app.js', 'utf8'), ctx);
  const RH = win.RH;
  assert.ok(RH && RH.trendRange && RH.manageColumns);
  assert.equal(RH.labelTime('2026-09-29'), Date.UTC(2026, 8, 29));
  assert.equal(RH.labelTime('2026-09'), Date.UTC(2026, 8, 1));
  assert.equal(RH.labelTime('Sep 2026'), Date.UTC(2026, 8, 1));
  assert.equal(RH.labelTime('2024'), Date.UTC(2024, 0, 1));
  assert.equal(RH.labelTime('Top 3'), null);
  assert.equal(RH.labelTime('12'), null);
  // 25 monthly points ending Sep 2026.
  const times = Array.from({ length: 25 }, (_, i) => Date.UTC(2024, 8 + i, 1));
  assert.equal(RH.keepIndices(times, 1).length, 2);
  assert.equal(RH.keepIndices(times, 6).length, 7);
  assert.equal(RH.keepIndices(times, 12).length, 13);
  assert.equal(RH.keepIndices(times, 24).length, 25);
  assert.equal(RH.keepIndices(times, 0).length, 25);
  // A range shorter than the gap between points still keeps the latest point.
  assert.deepEqual(RH.keepIndices([Date.UTC(2020, 0, 1), Date.UTC(2026, 0, 1)], 1), [1]);
  assert.equal(RH.load('x'), null);
  assert.doesNotThrow(() => RH.save('x', { a: 1 }));
});

test('public/app.js: the range control filters a time-series chart, remembers the choice per page, and skips category charts', () => {
  // Minimal DOM stand-in: enough for createElement / attributes / click handlers.
  const el = (tag) => ({ tag, attrs: {}, kids: [], on: {}, textContent: '', setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; }, appendChild(c) { this.kids.push(c); return c; }, addEventListener(t, f) { this.on[t] = f; } });
  const store = {};
  const win = { localStorage: { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } } };
  const ctx = { window: win, location: { pathname: '/seo/domain-overview' }, document: { addEventListener() {}, querySelectorAll: () => [], querySelector: () => null, createElement: el } };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync('public/app.js', 'utf8'), ctx);
  const RH = win.RH;
  const labels = Array.from({ length: 13 }, (_, i) => `2025-${String(i + 1).padStart(2, '0')}`.replace('2025-13', '2026-01'));
  const mk = (lab) => { const parent = el('figure'); parent.insertBefore = (n) => { parent.kids.unshift(n); }; const chart = { data: { labels: lab.slice(), datasets: [{ data: lab.map((_, i) => i) }] }, updates: 0, update() { this.updates++; } }; return { canvas: { parentNode: parent }, chart, parent }; };

  const a = mk(labels);
  RH.trendRange(a.canvas, a.chart, { labels });
  assert.equal(a.parent.kids.length, 1, 'control inserted');
  assert.equal(a.chart.data.labels.length, 13, 'defaults to All with no stored choice and no server range');
  const seg = a.parent.kids[0].kids[1];
  const btn6 = seg.kids.find((b) => b.attrs['data-range'] === '6m');
  btn6.on.click();
  assert.deepEqual(a.chart.data.labels, labels.slice(6));
  assert.deepEqual(a.chart.data.datasets[0].data, [6, 7, 8, 9, 10, 11, 12]);
  assert.equal(btn6.attrs['aria-pressed'], 'true');
  assert.equal(store['rh.range:/seo/domain-overview'], '"6m"');
  seg.kids.find((b) => b.attrs['data-range'] === 'all').on.click();
  assert.equal(a.chart.data.labels.length, 13, 'All restores the original series');

  // Category labels: no control, data untouched.
  const cats = ['1-3', '4-10', '11-20', '21-50'];
  const b = mk(cats);
  RH.trendRange(b.canvas, b.chart, { labels: cats });
  assert.equal(b.parent.kids.length, 0);
  assert.equal(b.chart.updates, 0);
});
