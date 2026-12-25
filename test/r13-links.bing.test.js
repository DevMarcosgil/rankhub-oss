// r13 track 2, item 1 (Bing half): Bing Webmaster Tools GetLinkCounts / GetUrlLinks adapter behind
// BING_WEBMASTER_API_KEY. Absent key: a "not configured" card and zero requests. With a key: only on the POST action,
// only to the fixed host ssl.bing.com, rows stored with source 'bing' and merged (deduped) beside Search Console.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.BING_WEBMASTER_API_KEY;
const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const bing = await import('../src/backlinks/bing-wmt.js');

const realFetch = globalThis.fetch;
const outside = [];
let app;
before(async () => {
  if (!ok) throw new Error('test DB unavailable');
  app = await buildApp({ logger: false });
  globalThis.fetch = async (u, opts) => {
    const url = String(u?.url || u);
    if (/^https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(url)) { outside.push(url); throw new Error(`network call: ${url}`); }
    return realFetch(u, opts);
  };
});
after(async () => { globalThis.fetch = realFetch; bing.bingDeps.http = null; delete process.env.BING_WEBMASTER_API_KEY; await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { outside.length = 0; bing.bingDeps.http = null; delete process.env.BING_WEBMASTER_API_KEY; await resetTables(); });

async function tenant(email) {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'T', workspace: `${email} Co` } });
  const cookie = cookieFrom(res);
  await q('UPDATE workspaces SET plan = "internal"');
  await q('UPDATE users SET ui_mode = "advanced"');
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain: 'acmeroofing.example', name: 'CRR', location_code: '1017874' } });
  return { b: createBrowser(app, { cookie }), p: await one('SELECT id, workspace_id FROM projects ORDER BY id DESC LIMIT 1') };
}

function fakeBing(calls) {
  return async (url) => {
    calls.push(url);
    const u = new URL(url);
    const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });
    if (u.pathname.endsWith('/GetLinkCounts')) return json({ d: { Links: [{ Url: 'https://acmeroofing.example/', Count: 3 }, { Url: 'https://acmeroofing.example/roof-repair', Count: 1 }, { Url: 'https://evil.example/', Count: 99 }], TotalPages: 1 } });
    if (u.pathname.endsWith('/GetUrlLinks')) {
      const link = u.searchParams.get('link');
      if (link === 'https://acmeroofing.example/') return json({ d: { Details: [{ Url: 'https://www.kyroofers.org/members', AnchorText: 'Acme Roofing' }, { Url: 'https://richmondchamber.com/directory', AnchorText: 'roofing' }, { Url: 'https://acmeroofing.example/blog', AnchorText: 'self' }], TotalPages: 1 } });
      return json({ d: { Details: [{ Url: 'https://lexblog.net/roofs', AnchorText: 'roof repair in Lexington' }], TotalPages: 1 } });
    }
    return json({ Message: 'unknown' }, 400);
  };
}

test('no key: the audit shows "not configured", the import action refuses, and nothing is requested', async () => {
  const { b, p } = await tenant('bing1@example.com');
  const calls = [];
  bing.bingDeps.http = async (u) => { calls.push(u); throw new Error('must not be called'); };
  const html = (await b.get(`/seo/backlink-audit?project=${p.id}&domain=acmeroofing.example`)).body;
  assert.match(html, /data-r13-bing="not-configured"/);
  assert.match(html, /BING_WEBMASTER_API_KEY/);
  assert.match(html, /PENDING-MARCOS/);
  const post = await b.post(`/seo/backlink-audit?project=${p.id}&domain=acmeroofing.example`, { action: 'bing_import' });
  assert.match(post.body, /Bing Webmaster Tools is not configured/);
  assert.deepEqual(calls, [], 'zero requests to Bing');
  assert.deepEqual(outside, [], 'zero outside requests');
  await assert.rejects(bing.bingLinks('acmeroofing.example', { env: {}, http: async () => { calls.push('x'); } }), (e) => e.code === 'needs_credentials');
  assert.deepEqual(calls, []);
});

test('with a key: the POST imports from the fixed Bing host only, rows merge beside Search Console with a source filter', async () => {
  process.env.BING_WEBMASTER_API_KEY = 'bing-test-key-123';
  const { b, p } = await tenant('bing2@example.com');
  const calls = [];
  bing.bingDeps.http = fakeBing(calls);
  // a GET never calls Bing
  await b.get(`/seo/backlink-audit?project=${p.id}&domain=acmeroofing.example&action=bing_import`);
  assert.equal(calls.length, 0, 'GET makes no Bing call');
  const res = await b.post(`/seo/backlink-audit?project=${p.id}&domain=acmeroofing.example`, { action: 'bing_import' });
  assert.match(res.body, /Imported 3 linking page\(s\) from Bing Webmaster Tools/);
  assert.ok(!res.body.includes('bing-test-key-123'), 'the key is never printed');
  assert.ok(calls.length >= 3 && calls.every((u) => new URL(u).hostname === 'ssl.bing.com' && new URL(u).pathname.startsWith('/webmaster/api.svc/json/')), 'fixed host only');
  assert.ok(calls.every((u) => new URL(u).searchParams.get('siteUrl') === 'https://acmeroofing.example/'), 'our own site only');
  assert.ok(!calls.some((u) => /evil\.example/.test(new URL(u).searchParams.get('link') || '')), 'a target off our domain is never asked about');
  const rows = await q('SELECT * FROM backlink_imports WHERE source = "bing" ORDER BY linking_domain');
  assert.deepEqual(rows.map((r) => r.linking_domain), ['kyroofers.org', 'lexblog.net', 'richmondchamber.com']);
  assert.equal(rows.find((r) => r.linking_domain === 'lexblog.net').target_url, 'https://acmeroofing.example/roof-repair');
  // the same page also in a Search Console import -> one row, two sources
  await b.post(`/seo/backlink-audit?project=${p.id}&domain=acmeroofing.example`, { action: 'gsc_import', gsc_text: 'Linking page,Last crawled\nhttps://kyroofers.org/members/,2026-09-20\nhttps://other.org/x,2026-09-21\n' });
  const vm = (await b.get(`/seo/backlink-audit?project=${p.id}&domain=acmeroofing.example&format=json`)).json();
  const allT = vm.tables.find((t) => /^All scored links/.test(t.title));
  assert.equal(allT.rows.length, 4);
  assert.equal(allT.rows.find((r) => r.domain === 'kyroofers.org' || r.domain === 'www.kyroofers.org').source, 'Search Console, Bing Webmaster');
  const onlyBing = (await b.get(`/seo/backlink-audit?project=${p.id}&domain=acmeroofing.example&src=bing&format=json`)).json();
  assert.equal(onlyBing.tables.find((t) => /^All scored links/.test(t.title)).rows.length, 3);
  assert.equal(vm.extra.firstParty.bing.configured, true);
  assert.equal(vm.extra.firstParty.bing.stats.links, 3);
  const rd = (await b.get(`/seo/referring-domains?project=${p.id}&domain=acmeroofing.example&format=json`)).json();
  assert.ok(rd.tables[0].rows.find((r) => r.domain === 'kyroofers.org').sources.includes('Bing Webmaster'));
  assert.deepEqual(outside, [], 'only the injected Bing transport was used');
});

test('SSRF guard: only the two read methods, only ssl.bing.com, a Bing error is reported and nothing stored', async () => {
  assert.throws(() => bing.buildUrl('SubmitUrl', {}, 'k'), /not allowed/);
  assert.throws(() => bing.buildUrl('//evil.example/x', {}, 'k'), /not allowed/);
  const u = bing.buildUrl('GetUrlLinks', { siteUrl: 'https://a.com/', link: 'https://a.com/' }, 'k');
  assert.equal(u.hostname, 'ssl.bing.com');
  process.env.BING_WEBMASTER_API_KEY = 'k';
  const { b, p } = await tenant('bing3@example.com');
  bing.bingDeps.http = async () => ({ ok: false, status: 400, json: async () => ({ ErrorCode: 'NotAuthorized' }) });
  const res = await b.post(`/seo/backlink-audit?project=${p.id}&domain=acmeroofing.example`, { action: 'bing_import' });
  assert.match(res.body, /Bing import failed: Bing Webmaster 400: NotAuthorized/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM backlink_imports')).n), 0);
});
