// r13 track 2, item 1: Search Console Links export import (CSV or the export ZIP) for OUR project domains, merged into
// Backlink Audit, Backlinks and Referring Domains with a Source column + filter. The audit saw 6 links where Google
// knows ~295: this fixture is 295 real-shaped "Latest links" rows and the audit must list every one with source gsc,
// with no outside fetch and no DataForSEO call. Malformed / oversize uploads are refused with a reason; another
// workspace never reads the rows.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATAFORSEO_LOGIN = 'test';
process.env.DATAFORSEO_PASSWORD = 'test';
delete process.env.BING_WEBMASTER_API_KEY;
const { dbAvailable, resetTables, cookieFrom, browserRequest, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one } = await import('../src/db.js');
const { zipBuffer } = await import('../src/util/zip.js');
const gsc = await import('../src/backlinks/gsc-import.js');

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
after(async () => { globalThis.fetch = realFetch; await app?.close(); const { closePool } = await import('../src/db.js'); await closePool(); });
beforeEach(async () => { outside.length = 0; await resetTables(); });

async function tenant(email, domain = 'acmeroofing.example') {
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email, password: 'longenough123', name: 'T', workspace: `${email} Co` } });
  const cookie = cookieFrom(res);
  const ws = await one('SELECT w.id FROM workspaces w JOIN users u ON u.workspace_id = w.id WHERE u.email = ?', [email]);
  await q('UPDATE workspaces SET plan = "internal" WHERE id = ?', [ws.id]);
  await q('UPDATE users SET ui_mode = "advanced" WHERE workspace_id = ?', [ws.id]);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain, name: 'CRR', location_code: '1017874' } });
  const p = await one('SELECT id, workspace_id FROM projects WHERE workspace_id = ? ORDER BY id DESC LIMIT 1', [ws.id]);
  return { b: createBrowser(app, { cookie }), p, ws };
}

// 295 "Latest links" rows across 118 linking domains, the way Search Console writes the file (BOM, quoted header).
const TLDS = ['com', 'org', 'net', 'us', 'info', 'biz'];
export function latestLinksCsv(n = 295) {
  const lines = ['﻿"Linking page","Last crawled"'];
  for (let i = 0; i < n; i++) {
    const d = i % 118;
    const host = `${d % 3 === 0 ? 'www.' : ''}site${d}.${TLDS[d % TLDS.length]}`;
    const day = String(1 + (i % 28)).padStart(2, '0');
    lines.push(`https://${host}/page-${i}/,2026-09-${day}`);
  }
  return lines.join('\r\n') + '\r\n';
}
const topSitesCsv = () => ['"Site","Linking pages","Target pages"', 'site1.org,3,1', 'site2.net,2,1', 'only-in-sites.com,7,2', 'acmeroofing.example,1,1'].join('\n');
const all = (vm) => vm.tables.find((t) => /^All scored links/.test(t.title));

test('GSC "Latest links" CSV: 295 links land in Backlink Audit with source gsc, no outside fetch, no DataForSEO call', async () => {
  const { b, p } = await tenant('gsc1@example.com');
  const path = `/seo/backlink-audit?project=${p.id}&domain=acmeroofing.example`;
  const res = await b.post(path, { action: 'gsc_import', gsc_text: latestLinksCsv(), gsc_filename: 'Latest links.csv' });
  assert.equal(res.statusCode, 200);
  assert.match(res.body, /Imported 295 Search Console link row/);
  assert.ok(!res.body.includes('page-17/,2026'), 'the uploaded text is not echoed back into page links');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM backlink_imports WHERE workspace_id = ? AND project_id = ? AND source = "gsc"', [p.workspace_id, p.id])).n), 295);
  const vm = (await b.get(`${path}&format=json`)).json();
  assert.equal(vm.state, 'ok', JSON.stringify(vm).slice(0, 300));
  const t = all(vm);
  assert.equal(t.rows.length, 295, 'every imported link is listed');
  assert.ok(t.rows.every((r) => r.source === 'Search Console'));
  assert.ok(t.columns.some((c) => c.key === 'source'), 'Source column');
  assert.ok(t.rows.some((r) => r.urlFrom === 'https://www.site0.com/page-0/'));
  assert.equal(vm.extra.firstParty.gsc.links, 295);
  assert.equal(vm.extra.firstParty.gsc.domains, 118);
  // Source filter
  assert.equal(all((await b.get(`${path}&src=dataforseo&format=json`)).json()).rows.length, 0);
  assert.equal(all((await b.get(`${path}&src=gsc&format=json`)).json()).rows.length, 295);
  // re-import updates instead of doubling
  await b.post(path, { action: 'gsc_import', gsc_text: latestLinksCsv() });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM backlink_imports')).n), 295);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM backlink_import_batches')).n), 2);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM usage_ledger')).n), 0, 'nothing bought');
  assert.deepEqual(outside, [], 'no outside fetch');
});

test('Backlinks tab and Referring Domains merge the imports, deduped, with a source filter; verdicts cover imported domains', async () => {
  const { b, p } = await tenant('gsc2@example.com');
  const csv = `Source URL,Target URL,Anchor\nhttps://spam-links.xyz/p1,https://acmeroofing.example/,cheap casino slots\nhttps://www.site5.org/a,https://acmeroofing.example/roof-repair,roof repair\nhttps://site5.org/a/,https://acmeroofing.example/roof-repair,dup of the row above\n`;
  const r = await b.post(`/seo/backlinks?project=${p.id}&domain=acmeroofing.example&tab=backlinks`, { action: 'gsc_import', gsc_text: csv });
  assert.match(r.body, /Imported 2 Search Console link row/, 'www./trailing slash spellings of one page are one row');
  const bl = (await b.get(`/seo/backlinks?project=${p.id}&domain=acmeroofing.example&tab=backlinks&format=json`)).json();
  assert.equal(bl.state, 'ok');
  assert.equal(bl.tables[0].rows.length, 2);
  assert.ok(bl.tables[0].columns.some((c) => c.key === 'source'));
  assert.equal(bl.tables[0].rows.find((x) => /spam-links/.test(x.urlFrom)).source, 'Search Console');
  assert.equal((await b.get(`/seo/backlinks?project=${p.id}&domain=acmeroofing.example&tab=backlinks&src=bing&format=json`)).json().tables[0].rows.length, 0);
  const rd = (await b.get(`/seo/referring-domains?project=${p.id}&domain=acmeroofing.example&format=json`)).json();
  assert.equal(rd.state, 'ok', JSON.stringify(rd).slice(0, 300));
  const doms = rd.tables[0].rows.map((x) => x.domain).sort();
  assert.deepEqual(doms, ['site5.org', 'spam-links.xyz']);
  assert.ok(rd.tables[0].rows.every((x) => x.sources.includes('Search Console')));
  assert.match(rd.kpis[0].value, /Search Console/);
  // one verdict per domain for imported rows too: .xyz TLD + spam anchor = suspect on both pages
  assert.equal(rd.tables[0].rows.find((x) => x.domain === 'spam-links.xyz').level, 'suspect');
  const audit = (await b.get(`/seo/backlink-audit?project=${p.id}&domain=acmeroofing.example&format=json`)).json();
  const flagged = audit.tables[0].rows;
  assert.equal(flagged.length, 1);
  assert.equal(flagged[0].domain, 'spam-links.xyz');
  assert.equal(flagged[0].level, 'suspect');
  assert.equal(flagged[0].source, 'Search Console');
  assert.deepEqual(outside, []);
});

test('the export ZIP: Latest links + Top linking sites are read, sites already listed by a page are not doubled, text reports skipped', async () => {
  const { b, p } = await tenant('gsc3@example.com');
  const zip = zipBuffer([{ name: 'Latest links.csv', data: latestLinksCsv(20) }, { name: 'Top linking sites.csv', data: topSitesCsv() }, { name: 'Top linking text.csv', data: 'Linking text,Linking sites\nroof,3\n' }, { name: 'README.txt', data: 'x' }]);
  const res = await b.post(`/seo/backlink-audit?project=${p.id}&domain=acmeroofing.example`, { action: 'gsc_import', gsc_b64: zip.toString('base64'), gsc_filename: 'acmeroofing.example-links.zip' });
  assert.match(res.body, /Imported 23 Search Console link row/, '20 pages + 3 sites (our own site dropped)');
  const vm = (await b.get(`/seo/backlink-audit?project=${p.id}&domain=acmeroofing.example&format=json`)).json();
  const rows = all(vm).rows;
  assert.equal(rows.length, 21, '20 linking pages + only-in-sites.com (site1.org and site2.net already have a page)');
  assert.ok(rows.some((r) => r.urlFrom === 'only-in-sites.com (site only)'));
  const batch = await one('SELECT * FROM backlink_import_batches');
  assert.match(batch.files, /Latest links\.csv/);
});

test('malformed, oversize, foreign-domain and broken-ZIP uploads are refused with a reason and store nothing', async () => {
  const { b, p } = await tenant('gsc4@example.com');
  const path = `/seo/backlink-audit?project=${p.id}&domain=acmeroofing.example`;
  const bad = await b.post(path, { action: 'gsc_import', gsc_text: 'hello,world\n1,2\n' });
  assert.match(bad.body, /Import refused: No &#34;Linking page&#34; or &#34;Site&#34; column found/);
  const empty = await b.post(path, { action: 'gsc_import', gsc_text: '' });
  assert.match(empty.body, /Import refused: Nothing was uploaded/);
  const big = await b.post(path, { action: 'gsc_import', gsc_text: `Linking page,Last crawled\n${'https://a.com/x,2026-01-01\n'.repeat(40000)}` });
  assert.match(big.body, /Import refused: The upload is 1\.\d+ MB; the limit is 1 MB/);
  const quote = await b.post(path, { action: 'gsc_import', gsc_text: 'Linking page\n"https://a.com/x\n' });
  assert.match(quote.body, /unclosed quoted field/);
  const brokenZip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40, 7)]);
  const z = await b.post(path, { action: 'gsc_import', gsc_b64: brokenZip.toString('base64') });
  assert.match(z.body, /Import refused: Not a ZIP file/);
  const enc = await b.post(path, { action: 'gsc_import', gsc_b64: '%%%not base64%%%' });
  assert.match(enc.body, /bad encoding/);
  const foreign = await b.post(`/seo/backlink-audit?project=${p.id}&domain=rival.com`, { action: 'gsc_import', gsc_text: latestLinksCsv(3) });
  assert.match(foreign.body, /Imports are for your own project domains only/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM backlink_imports')).n), 0);
  // the parser's own guards
  assert.equal(gsc.parseUpload({ text: 'x'.repeat(1_000_001) }).ok, false);
  const bomb = zipBuffer([{ name: 'a.csv', data: 'Linking page\n' + 'https://a.com/\n'.repeat(400000) }]);
  assert.ok(bomb.length < gsc.MAX_UPLOAD_BYTES, 'small on the wire');
  assert.match(gsc.parseUpload({ buffer: bomb }).error, /unpacks to more than 5 MB/);
});

test('another workspace cannot read the imports, even for the same domain', async () => {
  const a = await tenant('gsc5a@example.com');
  await a.b.post(`/seo/backlink-audit?project=${a.p.id}&domain=acmeroofing.example`, { action: 'gsc_import', gsc_text: latestLinksCsv(10) });
  const other = await tenant('gsc5b@example.com');
  const vm = (await other.b.get(`/seo/backlink-audit?project=${other.p.id}&domain=acmeroofing.example&format=json`)).json();
  assert.notEqual(vm.state, 'ok');
  assert.ok(!JSON.stringify(vm).includes('site1.org'), 'no row of workspace A is visible');
  assert.equal(vm.extra?.firstParty?.gsc ?? null, null);
  const bl = (await other.b.get(`/seo/backlinks?project=${other.p.id}&domain=acmeroofing.example&tab=backlinks&format=json`)).json();
  assert.ok(!JSON.stringify(bl).includes('site1.org'));
  // naming workspace A's project id does not help either
  const cross = (await other.b.get(`/seo/backlink-audit?project=${a.p.id}&domain=acmeroofing.example&format=json`)).json();
  assert.ok(!JSON.stringify(cross).includes('site1.org'));
  // and B's clear action cannot delete A's rows
  await other.b.post(`/seo/backlink-audit?project=${a.p.id}&domain=acmeroofing.example`, { action: 'gsc_clear' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM backlink_imports WHERE workspace_id = ?', [a.p.workspace_id])).n), 10);
});

test('pure parser: dates, sites, own-domain rows and the Latest links shape', () => {
  const p = gsc.parseGscCsv('Linking page,Last crawled\nhttps://x.org/a,"Sep 3, 2026"\nhttps://acmeroofing.example/self,2026-09-01\nnot a url,2026-09-01\n', { own: 'acmeroofing.example' });
  assert.equal(p.kind, 'links');
  assert.equal(p.rows.length, 1);
  assert.equal(p.rows[0].lastCrawled, '2026-09-03');
  assert.equal(p.skipped, 2);
  const s = gsc.parseGscCsv('Site,Linking pages\nwww.blog.example.co.uk,12\n');
  assert.equal(s.rows[0].rootDomain, 'example.co.uk');
  assert.equal(s.rows[0].links, 12);
});
