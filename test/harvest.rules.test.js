// Rule-pack loader: every pack loads, validates, and keeps the counts the source skill files contain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadPack, loadAll, validatePack, PACKS, summary, clearCache } from '../src/harvest/rules.js';

test('every pack loads and validates', () => {
  const all = loadAll({ fresh: true });
  assert.deepEqual(Object.keys(all), PACKS);
  for (const p of Object.values(all)) {
    assert.ok(p.rules.length > 0);
    assert.deepEqual(validatePack(p), []);
  }
});

test('the SEO checklist holds every check that exists in the source files', () => {
  const p = loadPack('seo-checklist-276');
  assert.equal(p.counts.site, 88);
  assert.equal(p.counts['crawl-index'], 112);
  assert.equal(p.counts.ranking, 106);
  assert.equal(p.counts.page, 38); // 34 graded + 4 hard stops
  assert.equal(p.rules.length, 88 + 112 + 106 + 38);
  assert.equal(new Set(p.rules.map((r) => r.id)).size, p.rules.length, 'ids are unique');
  assert.deepEqual(p.declared, { site: 78, 'crawl-index': 102, ranking: 96, page: 34, total_276: 276 });
  assert.match(p.note, /header/i);
  for (const id of ['S-A1', 'S-C0b', 'CI-A14', 'CI-J6', 'R-D20', 'R-I10', 'PG-HS4', 'PG-34']) assert.ok(p.byId.get(id), id);
});

test('paige pack: nine blocks, 100 points, all rows of the file', () => {
  const p = loadPack('paige-gbp-60');
  assert.equal(p.blocks.length, 9);
  assert.equal(p.rules.reduce((n, r) => n + r.points, 0), 100);
  assert.deepEqual(p.blocks.map((b) => b.points), [15, 15, 12, 10, 20, 8, 10, 6, 4]);
  assert.equal(p.declared.checks, 60);
  assert.equal(p.rules.length, 39);
});

test('gbp bible B1-B8 has eight sections and cites its source', () => {
  const p = loadPack('gbp-bible-B1-B8');
  assert.equal(p.blocks.length, 8);
  assert.ok(p.rules.every((r) => /WANDA-DIGEST/.test(r.source)));
  assert.ok(p.byId.get('BIBLE:B1.1').text.toLowerCase().includes('phone number'));
});

test('search essentials: 3 technical requirements, 16 spam policies', () => {
  const p = loadPack('search-essentials');
  assert.equal(p.counts['SE-T'], 3);
  assert.equal(p.counts.SP, 16);
  assert.equal(p.counts.SD, 4);
});

test('every rule names a source doc and how it can be automated', () => {
  for (const p of Object.values(loadAll())) {
    for (const r of p.rules) {
      assert.ok(r.source && r.source.length > 5, `${p.pack}/${r.id} source`);
      assert.ok(['yes', 'no'].includes(r.automatable.automatable));
      assert.ok(r.automatable.mode && r.automatable.ref, `${p.pack}/${r.id} automation ref`);
    }
  }
  const s = summary();
  assert.equal(s.length, 6);
});

test('validatePack rejects broken packs', () => {
  assert.ok(validatePack({ pack: 'x', rules: [] }).length);
  const bad = validatePack({ pack: 'x', rules: [{ id: 'a', text: 't', source: 's', severity: 'nope', automatable: { automatable: 'yes', mode: 'crawler', ref: 'r' } }, { id: 'a', text: 't', source: 's', severity: 'info', automatable: { automatable: 'no', mode: 'manual', ref: 'r' } }] });
  assert.ok(bad.some((m) => /bad severity/.test(m)));
  assert.ok(bad.some((m) => /without a check/.test(m)));
  assert.ok(bad.some((m) => /duplicate/.test(m)));
});

test('a pack loaded from another directory is validated and cached per directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-'));
  fs.writeFileSync(path.join(dir, 'pre-publish-qa.json'), JSON.stringify({ pack: 'pre-publish-qa', rules: [{ id: 'Z', text: 't', source: 's', severity: 'info', automatable: { automatable: 'no', mode: 'manual', ref: 'r' } }] }));
  clearCache();
  const p = loadPack('pre-publish-qa', { dir });
  assert.equal(p.rules.length, 1);
  clearCache();
  assert.ok(loadPack('pre-publish-qa').rules.length > 1);
  fs.writeFileSync(path.join(dir, 'pre-publish-qa.json'), '{"pack":"x","rules":[{"id":"Q"}]}');
  assert.throws(() => loadPack('pre-publish-qa', { dir, fresh: true }), /invalid/);
});
