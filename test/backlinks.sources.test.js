// Free sources: Bing WMT (fake HTTP), GSC + Semrush CSV parsers, Common Crawl helpers (no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bingInbound, parseGscPagesCsv, parseSemrushCsv } from '../src/backlinks/sources.js';
import { revHost, fwdHost, partFor, lookupHosts } from '../src/backlinks/commoncrawl.js';
import { loadSecrets } from '../scripts/lib/secrets.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

test('bingInbound pages through GetUrlLinks and reports NotAuthorized', async () => {
  const calls = [];
  const http = async (url) => {
    calls.push(url);
    const page = Number(new URL(url).searchParams.get('page'));
    return { ok: true, status: 200, json: async () => ({ d: { TotalPages: 2, Details: [{ Url: `https://x${page}.org/a`, AnchorText: 'CRR' }] } }) };
  };
  const rows = await bingInbound('acmeroofing.example', { http, env: { BING_WEBMASTER_API_KEY: 'k' } });
  assert.deepEqual(rows.map((r) => r.sourceUrl), ['https://x0.org/a', 'https://x1.org/a']);
  assert.equal(rows[0].origin, 'bing_wmt');
  const bad = async () => ({ ok: false, status: 400, json: async () => ({ Message: 'ERROR!!! NotAuthorized' }) });
  await assert.rejects(bingInbound('a.com', { http: bad, env: { BING_WEBMASTER_API_KEY: 'k' } }), /NotAuthorized/);
  await assert.rejects(bingInbound('a.com', { http: bad, env: {} }), /BING_WEBMASTER_API_KEY/);
});

test('GSC CSV: linking pages are candidates, linking sites are domain seeds', () => {
  const pages = parseGscPagesCsv('Linking page,Target page\nhttps://kyrealtors.com/members,https://acmeproperty.example/\n');
  assert.deepEqual(pages.rows, [{ sourceUrl: 'https://kyrealtors.com/members', origin: 'gsc_csv' }]);
  const sites = parseGscPagesCsv('Site,Linking pages,Target pages\nwww.growthzoneapp.com,16,1\n');
  assert.equal(sites.rows[0].sourceUrl, 'domain:growthzoneapp.com');
  assert.match(parseGscPagesCsv('a,b\n1,2').error, /column/);
});

test('Semrush CSV: backlinks export and referring-domains export', () => {
  const bl = parseSemrushCsv('Page ascore,Source title,Source url,Target url,Anchor,Nofollow\n10,T,https://a.org/p,https://crr.com/,"Central, Roof",true\n');
  assert.equal(bl.kind, 'backlinks');
  assert.deepEqual(bl.rows[0], { sourceUrl: 'https://a.org/p', anchor: 'Central, Roof', rel: 'nofollow', origin: 'semrush_csv' });
  const rd = parseSemrushCsv('Domain ascore\tDomain\tBacklinks\n40\tgrowthzoneapp.com\t16\n');
  assert.equal(rd.kind, 'refdomains');
  assert.equal(rd.rows[0].sourceUrl, 'domain:growthzoneapp.com');
});

test('Common Crawl: reversed hosts and part selection', () => {
  assert.equal(revHost('www.acmeroofing.example'), 'com.Acme Roofing');
  assert.equal(fwdHost('com.Acme Roofing.www'), 'www.acmeroofing.example');
  const heads = [{ path: 'p0', firstRev: 'aaa', firstId: 0 }, { path: 'p1', firstRev: 'com.b', firstId: 100 }, { path: 'p2', firstRev: 'com.m', firstId: 200 }];
  assert.equal(partFor(heads, 'com.Acme Roofing').path, 'p1');
  assert.equal(partFor(heads, 'org.x').path, 'p2');
});

test('Common Crawl lookupHosts streams one part and finds host + www', async () => {
  const part = zlib.gzipSync('1\tcom.alpha\n2\tcom.Acme Roofing\n3\tcom.Acme Roofing.www\n4\tcom.zeta\n');
  const heads = [{ path: 'v/p0.gz', firstRev: 'com.a', firstId: 1 }];
  const http = async () => ({ ok: true, body: new Blob([part]).stream() });
  const r = await lookupHosts(['acmeroofing.example'], { release: 'test', http, heads });
  assert.deepEqual(r.found['acmeroofing.example'].map((v) => v.id), [2, 3]);
});

test('loadSecrets: last wins, RANKHUB_X overrides X, no override of set env', () => {
  const f = path.join(os.tmpdir(), `rh-secrets-${process.pid}.env`);
  fs.writeFileSync(f, 'BL_TEST_A=one\nBL_TEST_A=two\nRANKHUB_BL_TEST_B=ours\nBL_TEST_B=theirs\nexport BL_TEST_C="has space"\n');
  delete process.env.BL_TEST_A; delete process.env.BL_TEST_B; delete process.env.BL_TEST_C;
  loadSecrets({ file: f, names: ['BL_TEST_A', 'BL_TEST_B', 'BL_TEST_C'] });
  assert.equal(process.env.BL_TEST_A, 'two');
  assert.equal(process.env.BL_TEST_B, 'ours');
  assert.equal(process.env.BL_TEST_C, 'has space');
  fs.unlinkSync(f);
});
