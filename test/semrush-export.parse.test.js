// Semrush backlink export parser and CLI dry run. No database needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UI_REFDOMAINS, API_BACKLINKS } from './semrush-export.fixture.js';

const sx = await import('../src/data/semrush-export.js');

test('parses a Semrush UI referring-domains export: folds subdomains to root, sums backlinks, keeps max ascore and date range', () => {
  const p = sx.parseSemrushExport(UI_REFDOMAINS);
  assert.equal(p.kind, 'refdomains');
  assert.equal(p.read, 5);
  assert.equal(p.skipped, 1);
  const by = Object.fromEntries(p.rows.map((r) => [r.domain, r]));
  assert.deepEqual(Object.keys(by).sort(), ['kyrealtors.com', 'polva.shop', 'superpages.com']);
  assert.equal(by['kyrealtors.com'].backlinks, 5);
  assert.equal(by['kyrealtors.com'].firstSeen, '2023-02-02');
  assert.equal(by['kyrealtors.com'].lastSeen, '2026-09-20');
  assert.equal(by['superpages.com'].authority, 47);
  assert.equal(by['polva.shop'].tld, 'shop');
});

test('parses Semrush API semicolon backlinks text: one row per linking domain, unix dates, link count', () => {
  const p = sx.parseSemrushExport(API_BACKLINKS);
  assert.equal(p.kind, 'backlinks');
  const bbb = p.rows.find((r) => r.domain === 'bbb.org');
  assert.equal(bbb.backlinks, 2);
  assert.equal(bbb.authority, 30);
  assert.equal(bbb.anchor, 'Acme Roofing');
  assert.equal(bbb.firstSeen, '2023-09-01');
  assert.equal(p.rows.length, 2);
});

test('classified CSV verdict column maps spam -> 100, real -> 0; errors are reported, not swallowed', () => {
  const p = sx.parseSemrushExport('Domain,Backlinks,Class,Reason\npolva.shop,492,spam,.shop link farm\nbbb.org,2,real,business directory\nodd.net,1,unknown,\n');
  const by = Object.fromEntries(p.rows.map((r) => [r.domain, r.spam]));
  assert.deepEqual(by, { 'polva.shop': 100, 'bbb.org': 0, 'odd.net': null });
  assert.match(sx.parseSemrushExport('foo,bar\n1,2\n').error, /No "Domain"/);
  assert.match(sx.parseSemrushExport('ERROR 50 :: NOTHING FOUND\n').error, /Semrush returned/);
  assert.match(sx.parseSemrushExport('Domain\n').error, /no data rows/);
});

test('CLI dry run parses and prints counts without the database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sx-'));
  const f = join(dir, 'x.csv');
  writeFileSync(f, 'Domain,Backlinks,Class\npolva.shop,492,spam\nbbb.org,2,real\n');
  const out = JSON.parse(execFileSync(process.execPath, ['scripts/import-semrush-backlinks.mjs', '--domain', 'acmeroofing.example', '--file', f, '--dry-run'], { encoding: 'utf8' }));
  assert.equal(out.linkingDomains, 2);
  assert.equal(out.markedSpam, 1);
  assert.equal(out.kind, 'refdomains');
});

test('pseudo-TLD hosts (CentralNic .co.com, .br.com, .uk.net) stay separate registrants, not folded into co.com', () => {
  const p = sx.parseSemrushExport('Domain,Backlinks,Class\ndaechul.co.com,1,spam\nggmap.co.com,1,unknown\ndomraider.br.com,1,spam\ndomraider.uk.net,1,spam\n');
  assert.deepEqual(p.rows.map((r) => r.domain).sort(), ['daechul.co.com', 'domraider.br.com', 'domraider.uk.net', 'ggmap.co.com']);
  assert.equal(p.rows.find((r) => r.domain === 'ggmap.co.com').spam, null);
});

test('classified CSV with DataForSEO link columns: Domain stays the key, Anchor is kept, blank ascore is null', () => {
  const csv = 'Domain,Backlinks,Domain ascore,First seen,Last seen,Country,IP,Class,Reason,Source,Link URL,Link title,Anchor,Dofollow,Link lost\n'
    + 'kyrealtors.com,2,23,2026-08-12,2026-10-01,us,,real,state association,semrush+dataforseo,https://members.kyrealtors.com/directory/FindStartsWith?term=G,Directory,Visit Website,yes,no\n'
    + 'vacation-trips.shop,1,,2026-09-25,2026-09-25,,,spam,".shop spam, nofollow",dataforseo,https://vacation-trips.shop/x/,"Title, with comma",acmefacilities.example continues,no,no\n';
  const p = sx.parseSemrushExport(csv);
  assert.equal(p.kind, 'refdomains');
  assert.equal(p.skipped, 0);
  const by = Object.fromEntries(p.rows.map((r) => [r.domain, r]));
  assert.deepEqual(Object.keys(by).sort(), ['kyrealtors.com', 'vacation-trips.shop']);
  assert.equal(by['kyrealtors.com'].anchor, 'Visit Website');
  assert.equal(by['kyrealtors.com'].spam, 0);
  assert.equal(by['vacation-trips.shop'].authority, null);
  assert.equal(by['vacation-trips.shop'].backlinks, 1);
  assert.equal(by['vacation-trips.shop'].spam, 100);
});
