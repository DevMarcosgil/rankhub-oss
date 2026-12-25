// r11 Track E, BUG-031: the starter-keyword seeder never tracks other companies' brand/retail terms, and a city
// term lands only on that city's location (or is dropped when the city is outside the service area).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one } = await import('../src/db.js');
const { runSeedKeywords } = await import('../src/bootstrap.js');
const { filterStarterKeywords, brandTermHit } = await import('../src/engines/keywords.js');

before(() => { if (!ok) throw new Error('test DB unavailable'); });
beforeEach(resetTables);
after(async () => { const { closePool } = await import('../src/db.js'); await closePool(); });

const BLOCK = ['abc roofing supply', 'beacon', 'lowes', 'menards', 'erie', 'atlas', 'roof maxx', 'baker roofing', 'malarkey'];
const kw = (keyword, vol = 100) => ({ keyword, keyword_info: { search_volume: vol, cpc: 3 }, keyword_properties: { keyword_difficulty: 20 } });
const LABS_ROWS = [
  kw('abc roofing supply'), kw('beacon roofing supply richmond'), kw('lowes metal roofing'), kw('menards metal roofing'), kw('erie metal roofs'),
  kw('atlas pinnacle pristine shingles'), kw('roof maxx near me'), kw('baker roofing'), kw('malarkey shingles'),
  kw('roof repair richmond ky'), kw('roofers near me'), kw('roof replacement cost'), kw('metal roof repair'),
  kw('roofing contractor lexington ky'), kw('roof repair lexington'), kw('roof repair berea ky'), kw('roof repair bowling green'),
  kw('flat roof repair'), kw('roof leak repair'), kw('shingle repair'),
];

test('brandTermHit catches the blocklist and spares the project\'s own name', () => {
  for (const b of BLOCK) assert.ok(brandTermHit(`${b} prices`), `${b} blocked`);
  assert.equal(brandTermHit('roof repair richmond ky'), null);
  assert.equal(brandTermHit('periodic roof inspection'), null, 'word boundary, not substring (erie in periodic)');
  assert.equal(brandTermHit('beacon roofing', { own: 'Beacon Roofing beaconroofing.com' }), null, 'own brand is not a rival');
});

test('seeding a roofing project on Richmond yields no brand term and city terms only on their city', async () => {
  const ws = await q('INSERT INTO workspaces (name, slug, plan) VALUES ("T", "t", "internal")');
  const pr = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, "Acme Roofing", "acmeroofing.example", 1017874, "Richmond, Kentucky, United States")', [ws.insertId]);
  let asked;
  const callFn = async (endpoint, task) => { asked = { endpoint, task }; return { result: [{ items: LABS_ROWS }], cost: 0.01, cached: false }; };
  const out = await runSeedKeywords({ payload: { projectId: pr.insertId, domain: 'acmeroofing.example', locationCode: 1017874 }, workspace_id: ws.insertId }, { callFn });
  assert.equal(asked.endpoint, 'dataforseo_labs/google/keywords_for_site/live');
  assert.ok(asked.task.limit >= 30, 'asks for enough rows to keep 15 after filtering');
  const rows = await q('SELECT keyword, location_code FROM keywords WHERE project_id = ? ORDER BY id', [pr.insertId]);
  assert.ok(rows.length > 0 && rows.length <= 15, `seeded ${rows.length}`);
  assert.equal(out.result.inserted, rows.length);
  for (const r of rows) for (const b of BLOCK) assert.ok(!r.keyword.includes(b), `brand term seeded: ${r.keyword}`);
  for (const r of rows) {
    if (/lexington/.test(r.keyword)) assert.equal(Number(r.location_code), 1017818, `${r.keyword} goes on Lexington`);
    else assert.equal(Number(r.location_code), 1017874, `${r.keyword} stays on Richmond`);
  }
  assert.ok(rows.some((r) => r.keyword === 'roof repair berea ky'), 'a service-area town stays on the project location');
  assert.ok(!rows.some((r) => /bowling green/.test(r.keyword)), 'a town outside the service area is dropped');
  assert.ok(out.result.dropped >= BLOCK.length);
  const p = await one('SELECT id FROM projects WHERE id = ?', [pr.insertId]);
  assert.ok(p);
});

test('filterStarterKeywords caps at the limit', () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ keyword: `roof repair ${i}` }));
  const { kept } = filterStarterKeywords(many, { name: 'X', domain: 'x.com', location_code: 1017874, location_name: 'Richmond KY' }, { limit: 15 });
  assert.equal(kept.length, 15);
});
