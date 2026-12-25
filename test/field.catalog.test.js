// test/field.catalog.test.js — the material/labor catalog (migration 092, Roofr stage B) through src/field/catalog.js
// and the /field/catalog tool page. Same harness as test/field.checklists.test.js.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/field/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}

test('migration 092 creates the catalog, its log, and the three template tables; migration 490 adds the batch tables; migration 504 the per-user favourites', async () => {
  const tables = (await q("SELECT table_name AS t FROM information_schema.tables WHERE table_schema=DATABASE() AND (table_name LIKE 'field_catalog%' OR table_name LIKE 'field_template%')")).map(r => r.t || r.TABLE_NAME).sort();
  assert.deepEqual(tables, ['field_catalog', 'field_catalog_batch_items', 'field_catalog_batches', 'field_catalog_favourites', 'field_catalog_log', 'field_catalog_prices', 'field_template_items', 'field_template_options', 'field_templates']);
  const colsOf = async (t) => Object.fromEntries((await q('SELECT column_name AS c, is_nullable AS n, column_type AS ty, column_default AS d FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name=?', [t])).map(r => [r.c, r]));
  const cat = await colsOf('field_catalog');
  for (const c of ['id', 'workspace_id', 'project_id', 'name', 'type', 'measure_key', 'coverage', 'unit', 'cost_cents', 'waste_pct', 'tax_pct', 'supplier', 'sku', 'pitch_band', 'active', 'notes', 'revision', 'created_at', 'updated_at']) assert.ok(cat[c], `field_catalog.${c}`);
  assert.equal(cat.cost_cents.n, 'YES', 'cost_cents NULL means no cost yet');
  assert.ok(cat.cost_cents.d === null || cat.cost_cents.d === 'NULL', 'no default cost (MySQL reports null, MariaDB the string NULL)');
  assert.match(cat.coverage.ty, /decimal\(12,4\)/i);
  assert.match(cat.type.ty, /^enum\('material','labor','other'\)$/i);
  assert.match(cat.pitch_band.ty, /^enum\('any','low','medium','steep'\)$/i);
  assert.match(cat.workspace_id.ty, /^int/i);
  const log = await colsOf('field_catalog_log');
  for (const c of ['item_id', 'field_name', 'old_value', 'new_value', 'changed_by', 'changed_at']) assert.ok(log[c], `field_catalog_log.${c}`);
  const tpl = await colsOf('field_templates');
  for (const c of ['name', 'roof_kind', 'intro', 'terms', 'warranty', 'cover_photo_id', 'show_qty', 'show_unit_price', 'min_margin_bp', 'active', 'revision']) assert.ok(tpl[c], `field_templates.${c}`);
  assert.match(tpl.roof_kind.ty, /^enum\('shingle','flat','metal','repair'\)$/i);
  assert.equal(tpl.min_margin_bp.n, 'YES');
  const items = await colsOf('field_template_items');
  assert.match(items.option.ty, /^enum\('good','better','best'\)$/i);
  assert.match(items.qty_override.ty, /decimal\(12,3\)/i);
  const opts = await colsOf('field_template_options');
  assert.match(opts.pricing.ty, /^enum\('margin','markup'\)$/i);
  assert.equal(opts.rate_bp.n, 'YES', 'a new option has no rate until Marcos sets one');
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name LIKE '092_field_catalog_templates%'"));
  const fav = await colsOf('field_catalog_favourites');
  for (const c of ['id', 'workspace_id', 'project_id', 'user_id', 'catalog_id', 'created_at']) assert.ok(fav[c], `field_catalog_favourites.${c}`);
  assert.equal(fav.user_id.n, 'NO', 'a favourite belongs to one user');
  const uniq = await q("SELECT non_unique AS u, column_name AS c FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name='field_catalog_favourites' AND index_name='uq_field_catalog_favourites' ORDER BY seq_in_index");
  assert.deepEqual(uniq.map(r => [Number(r.u), r.c]), [[0, 'project_id'], [0, 'user_id'], [0, 'catalog_id']]);
  assert.ok(await one("SELECT name FROM schema_migrations WHERE name LIKE '504_catalog_favourites%'"));
});

const catalog = await import('../src/field/catalog.js');

test('catalog measure keys match the measure contract (and src/field/measure.js once it exists)', async () => {
  assert.deepEqual(catalog.MEASURE_KEYS, ['area_sqft', 'squares', 'eave_ft', 'rake_ft', 'ridge_ft', 'hip_ft', 'valley_ft', 'step_ft', 'wall_ft', 'transition_ft', 'parapet_ft', 'curb_ft', 'area_pitched_sqft', 'area_flat_sqft', 'squares_pitched', 'squares_flat']); // RF-01 (2026-10-30): the eleven older keys first, then curb flashing and the pitched / flat area pair in both units
  assert.deepEqual(catalog.ITEM_KEYS, [...catalog.MEASURE_KEYS, 'each']);
  for (const k of catalog.ITEM_KEYS) assert.ok(catalog.MEASURE_LABELS[k], `label for ${k}`);
  let measure = null;
  try { measure = await import('../src/field/measure.js'); } catch (e) { if (e.code !== 'ERR_MODULE_NOT_FOUND') throw e; }
  if (measure) assert.deepEqual(catalog.MEASURE_KEYS, measure.MEASURE_KEYS, 'one list, two modules');
});

test('bandOf: low 0-4, medium 5-8, steep 9 and up; unknown pitch is null', () => {
  assert.equal(catalog.bandOf(0), 'low');
  assert.equal(catalog.bandOf(4), 'low');
  assert.equal(catalog.bandOf('5/12'), 'medium');
  assert.equal(catalog.bandOf('8/12'), 'medium');
  assert.equal(catalog.bandOf(9), 'steep');
  assert.equal(catalog.bandOf('12/12'), 'steep');
  assert.equal(catalog.bandOf(null), null);
  assert.equal(catalog.bandOf(''), null);
  assert.equal(catalog.bandOf('flat'), null);
});

test('qtyFor: ceil(measure x (1 + waste/100) / coverage); float noise never adds a unit (fixture that must fail without the rounding)', () => {
  const shingles = { measure_key: 'squares', coverage: 0.3333, waste_pct: 10 };
  assert.equal(catalog.qtyFor(shingles, { squares: 24.6 }), 82, '3 bundles per square, 24.6 squares, 10% waste');
  assert.equal(Math.ceil(50 * (1 + 10 / 100) / 1), 56, 'the naive formula over-orders here');
  assert.equal(catalog.qtyFor({ measure_key: 'squares', coverage: 1, waste_pct: 10 }, { squares: 50 }), 55);
  assert.equal(catalog.qtyFor({ measure_key: 'eave_ft', coverage: 1, waste_pct: 0 }, { eave_ft: 0 }), 0);
  assert.equal(catalog.qtyFor({ measure_key: 'each', coverage: 1, waste_pct: 0 }, {}), 1);
  assert.equal(catalog.qtyFor({ measure_key: 'each', coverage: 1, waste_pct: 0 }, {}, 4), 4);
  assert.equal(catalog.qtyFor({ measure_key: 'valley_ft', coverage: 1, waste_pct: 0 }, { squares: 20 }), null, 'not measured is null, never 0');
  assert.equal(catalog.qtyFor(shingles, { squares: 24.6 }, 90), 90, 'an override wins');
});

test('upsertCatalogItem creates with a blank cost as NULL, validates every field, and refuses a duplicate name (fixtures that must fail)', async () => {
  const t = await tenant('cat1@example.com');
  const item = await catalog.upsertCatalogItem(t.scope, { name: 'Architectural shingles', type: 'material', measure_key: 'squares', coverage: '0.3333', unit: 'bundle', cost: '', waste_pct: '10' });
  assert.equal(item.cost_cents, null);
  assert.equal(item.coverage, 0.3333);
  assert.equal(item.waste_pct, 10);
  assert.equal(item.revision, 1);
  assert.equal(item.pitch_band, 'any');
  const bad = (input, status, re) => assert.rejects(() => catalog.upsertCatalogItem(t.scope, input), (e) => { assert.equal(e.statusCode, status); assert.match(e.message, re); return true; });
  await bad({ name: 'X', measure_key: 'gutters_ft', unit: 'lf' }, 400, /Measure/);
  await bad({ name: 'X', measure_key: 'eave_ft', unit: 'lf', coverage: '0' }, 400, /Coverage/);
  await bad({ name: 'X', measure_key: 'eave_ft', unit: 'lf', coverage: '-2' }, 400, /Coverage/);
  await bad({ name: 'X', measure_key: 'eave_ft', unit: 'furlong' }, 400, /Unit/);
  await bad({ name: 'X', measure_key: 'eave_ft', unit: 'lf', pitch_band: 'vertical' }, 400, /Pitch band/);
  await bad({ name: 'X', measure_key: 'eave_ft', unit: 'lf', cost: '12.345' }, 400, /Cost/);
  await bad({ name: 'X', measure_key: 'eave_ft', unit: 'lf', waste_pct: '80' }, 400, /Waste/);
  await bad({ name: '', measure_key: 'eave_ft', unit: 'lf' }, 400, /Name/);
  await bad({ name: 'architectural SHINGLES', measure_key: 'squares', unit: 'bundle' }, 409, /already in the catalog/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_catalog')).n), 1, 'nothing else stored');
});

test('updating an item needs the current revision (409 when stale) and logs every changed field', async () => {
  const t = await tenant('cat2@example.com');
  const item = await catalog.upsertCatalogItem(t.scope, { name: 'Drip edge - eaves', type: 'material', measure_key: 'eave_ft', unit: 'lf' });
  const v2 = await catalog.upsertCatalogItem(t.scope, { id: item.id, revision: item.revision, cost: '9.50', waste_pct: '5' });
  assert.equal(v2.cost_cents, 950);
  assert.equal(v2.revision, 2);
  await assert.rejects(() => catalog.upsertCatalogItem(t.scope, { id: item.id, revision: 1, cost: '10' }), (e) => e.statusCode === 409);
  const same = await catalog.upsertCatalogItem(t.scope, { id: item.id, revision: 2, cost: '9.50' });
  assert.equal(same.revision, 2, 'no change, no new revision');
  const v3 = await catalog.upsertCatalogItem(t.scope, { id: item.id, revision: 2, cost: '' });
  assert.equal(v3.cost_cents, null, 'clearing the cost on the form sets it back to no cost');
  const log = await catalog.listCatalogLog(t.scope, item.id);
  assert.deepEqual(log.map(l => [l.field_name, l.old_value, l.new_value]), [
    ['created', null, 'Drip edge - eaves'], ['cost_cents', null, '950'], ['waste_pct', '0', '5'], ['cost_cents', '950', null],
  ]);
  assert.equal(Number(log[1].changed_by), t.userId);
});

test('archive hides an item from the live list; filters by type and search; another tenant sees nothing and cannot edit', async () => {
  const a = await tenant('cat3a@example.com');
  const b = await tenant('cat3b@example.com');
  const s1 = await catalog.upsertCatalogItem(a.scope, { name: 'Synthetic underlayment', type: 'material', measure_key: 'squares', unit: 'sq', supplier: 'ABC Supply', sku: 'UND-1' });
  await catalog.upsertCatalogItem(a.scope, { name: 'Install labor', type: 'labor', measure_key: 'squares', unit: 'sq', pitch_band: 'medium' });
  assert.deepEqual((await catalog.listCatalog(a.scope, { type: 'labor' })).map(i => i.name), ['Install labor']);
  assert.deepEqual((await catalog.listCatalog(a.scope, { search: 'und-1' })).map(i => i.name), ['Synthetic underlayment']);
  await catalog.archiveCatalogItem(a.scope, { id: s1.id });
  assert.deepEqual((await catalog.listCatalog(a.scope, {})).map(i => i.name), ['Install labor']);
  assert.deepEqual((await catalog.listCatalog(a.scope, { active: '0' })).map(i => i.name), ['Synthetic underlayment']);
  await catalog.archiveCatalogItem(a.scope, { item_id: s1.id, restore: true });
  assert.equal((await catalog.listCatalog(a.scope, {})).length, 2);
  assert.equal((await catalog.listCatalog(b.scope, { active: 'all' })).length, 0);
  await assert.rejects(() => catalog.upsertCatalogItem(b.scope, { id: s1.id, revision: 99, cost: '1' }), (e) => e.statusCode === 404);
  await assert.rejects(() => catalog.archiveCatalogItem(b.scope, { id: s1.id }), (e) => e.statusCode === 404);
  await assert.rejects(() => catalog.readCatalogItem(b.scope, s1.id), (e) => e.statusCode === 404);
  assert.equal((await catalog.catalogById(b.scope, [s1.id])).size, 0);
  assert.equal((await catalog.catalogById(a.scope, [s1.id])).get(s1.id).name, 'Synthetic underlayment');
});
test('Jumpstart seeds the asphalt and flat lists with every cost empty; pressing it twice adds nothing', async () => {
  const t = await tenant('seed1@example.com');
  const first = await catalog.seedJumpstart(t.scope);
  assert.equal(first.created, catalog.JUMPSTART.length);
  assert.equal(first.skipped, 0);
  const items = await catalog.listCatalog(t.scope, {});
  assert.equal(items.length, catalog.JUMPSTART.length);
  assert.ok(items.every(i => i.cost_cents === null), 'no invented prices');
  for (const name of ['Architectural shingles', 'Starter strip', 'Hip and ridge cap - ridges', 'Synthetic underlayment', 'Ice and water shield - valleys',
    'Drip edge - eaves', 'Step flashing', 'Pipe boots', 'Ridge vent', 'Roofing nails', 'Roof sealant', 'Dump fee', 'Permit',
    'TPO membrane', 'PVC membrane', 'EPDM membrane', 'Insulation board', 'Membrane adhesive', 'Termination bar', 'Fasteners and plates', 'Flat roof install labor']) {
    assert.ok(items.some(i => i.name === name), name);
  }
  assert.deepEqual(items.filter(i => /^Tear-off labor/.test(i.name)).map(i => i.pitch_band).sort(), ['low', 'medium', 'steep']);
  assert.deepEqual(items.filter(i => /^Install labor/.test(i.name)).map(i => i.pitch_band).sort(), ['low', 'medium', 'steep']);
  for (const i of items) {
    assert.ok(catalog.ITEM_KEYS.includes(i.measure_key), i.name);
    assert.ok(catalog.UNITS.includes(i.unit), i.name);
    assert.doesNotMatch(`${i.name} ${i.notes || ''}`, /\$/, 'seeded text carries no prices');
  }
  const dump = items.find(i => i.name === 'Dump fee');
  await catalog.archiveCatalogItem(t.scope, { id: dump.id });
  const again = await catalog.seedJumpstart(t.scope);
  assert.deepEqual([again.created, again.skipped], [0, catalog.JUMPSTART.length], 'archived names count as present');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_catalog')).n), catalog.JUMPSTART.length);
});

test('CSV import: preview saves nothing and explains every row; apply writes; a blank cost never erases a typed one (fixtures that must fail)', async () => {
  const t = await tenant('csv1@example.com');
  await catalog.upsertCatalogItem(t.scope, { name: 'Starter strip', type: 'material', measure_key: 'eave_ft', unit: 'lf', cost: '0.25' });
  const csv = [
    'name,type,measure_key,coverage,unit,cost,waste_pct,tax_pct,supplier,sku,pitch_band',
    'Architectural shingles,material,squares,0.3333,bundle,38.50,10,6,ABC Supply,SH-1,any',
    'Starter strip,material,eave_ft,1,lf,,0,0,ABC Supply,ST-1,any',
    'Gutter guard,material,gutter_ft,1,lf,4.00,0,0,,,any',
    'Bad cost,material,squares,0,sq,12.345,0,0,,,any',
    'Tear-off labor - steep pitch,labor,squares,1,sq,,0,0,,,steep',
    'architectural shingles,material,squares,0.3333,bundle,40,10,6,ABC Supply,SH-1,any',
  ].join('\n');
  const preview = await catalog.importCatalogCsv(t.scope, { text: csv, apply: false });
  assert.equal(preview.applied, false);
  assert.deepEqual(preview.counts, { new: 2, update: 1, same: 0, reject: 3 });
  const row = n => preview.rows.find(r => r.line === n);
  assert.equal(row(2).disposition, 'new');
  assert.match(row(2).changes[0], /cost \$38\.50/);
  assert.equal(row(3).disposition, 'update');
  assert.ok(row(3).changes.some(c => /Supplier: \(blank\) → ABC Supply/.test(c)));
  assert.ok(!row(3).changes.some(c => /^Cost/.test(c)), 'blank cost is not a change');
  assert.equal(row(4).disposition, 'reject');
  assert.match(row(4).reasons.join(' '), /Measure must be one of/);
  assert.equal(row(5).reasons.length, 2, 'every bad field is reported, not just the first');
  assert.match(row(5).reasons.join(' '), /Coverage/);
  assert.match(row(5).reasons.join(' '), /Cost/);
  assert.equal(row(6).disposition, 'new');
  assert.match(row(6).changes[0], /no cost yet/);
  assert.deepEqual(row(7).reasons, ['Duplicate name in this file (line 2)']);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_catalog')).n), 1, 'preview saves nothing');

  const applied = await catalog.importCatalogCsv(t.scope, { text: csv, apply: true });
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.counts, { new: 2, update: 1, same: 0, reject: 3 });
  const items = await catalog.listCatalog(t.scope, {});
  const by = Object.fromEntries(items.map(i => [i.name, i]));
  assert.deepEqual(Object.keys(by).sort(), ['Architectural shingles', 'Starter strip', 'Tear-off labor - steep pitch']);
  assert.equal(by['Architectural shingles'].cost_cents, 3850);
  assert.equal(by['Architectural shingles'].coverage, 0.3333);
  assert.equal(by['Architectural shingles'].tax_pct, 6);
  assert.equal(by['Starter strip'].cost_cents, 25, 'the typed cost survives a blank cell');
  assert.equal(by['Starter strip'].supplier, 'ABC Supply');
  assert.equal(by['Tear-off labor - steep pitch'].cost_cents, null);
  assert.deepEqual((await catalog.listCatalogLog(t.scope, by['Starter strip'].id)).map(l => l.field_name), ['created', 'supplier', 'sku']);
  const again = await catalog.importCatalogCsv(t.scope, { text: csv, apply: false });
  assert.deepEqual(again.counts, { new: 0, update: 0, same: 3, reject: 3 }, 'a second import of the same file changes nothing');

  const refuse = (text, re) => assert.rejects(() => catalog.importCatalogCsv(t.scope, { text, apply: false }), (e) => { assert.equal(e.statusCode, 400); assert.match(e.message, re); return true; });
  await refuse('name,price\nX,1', /Unknown column: price/);
  await refuse('sku,cost\nA,1', /name column/);
  await refuse('', /header/);
  await refuse('name\n"unclosed', /./);
});

test('Catalog page: honest empty state, Jumpstart, create/update/archive by form, stale revision 409, CSV export', async () => {
  const a = await tenant('page1@example.com');
  const N = catalog.JUMPSTART.length;
  let page = await a.read('catalog');
  assert.equal(page.state, 'empty');
  assert.equal(page.message, 'Press Jumpstart to load the standard list — every cost starts empty.');
  const html = await a.b.get(`/field/catalog?project=${a.projectId}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /Jumpstart/);
  const seeded = await a.must('catalog', { action: 'seed' });
  assert.equal(seeded.created, N);
  page = await a.read('catalog');
  assert.equal(page.state, 'ok');
  assert.deepEqual(page.kpis.map(k => [k.label, k.value]), [['Items', N], ['Items without cost', N], ['Templates', 0]]);
  assert.equal(page.tables[0].title, 'Catalog');
  assert.equal(page.tables[0].rows.length, N);
  assert.ok(page.tables[0].rows.every(r => r.cost === 'no cost yet'));
  assert.ok(page.source.name && page.source.fetchedAt);

  const made = await a.must('catalog', { action: 'create', name: 'Gutter apron', type: 'material', measure_key: 'eave_ft', coverage: '1', unit: 'lf', cost: '', supplier: 'ABC Supply' });
  assert.equal(made.cost_cents, null);
  const upd = await a.must('catalog', { action: 'update', item_id: made.id, revision: made.revision, cost: '2.15' });
  assert.equal(upd.cost_cents, 215);
  assert.equal((await a.act('catalog', { action: 'update', item_id: made.id, revision: made.revision, cost: '3' })).statusCode, 409);
  assert.equal((await a.act('catalog', { action: 'update', item_id: '', revision: 1, cost: '3' })).statusCode, 400, 'an update never turns into a create');
  assert.equal((await a.act('catalog', { action: 'create', name: 'Bad', measure_key: 'eave_ft', unit: 'lf', coverage: '0' })).statusCode, 400);
  const ed = (await a.read('catalog', `&item=${made.id}`)).extra;
  assert.equal(ed.editing.name, 'Gutter apron');
  assert.deepEqual(ed.history.map(h => h.field_name), ['created', 'cost_cents']);
  assert.equal((await a.read('catalog', '&show=labor')).tables[0].rows.every(r => r.type === 'labor'), true);

  await a.must('catalog', { action: 'archive', item_id: made.id });
  assert.ok(!(await a.read('catalog')).tables[0].rows.some(r => r.name === 'Gutter apron'));
  assert.ok((await a.read('catalog', '&archived=1')).tables[0].rows.some(r => r.name === 'Gutter apron'));
  await a.must('catalog', { action: 'restore', item_id: made.id });

  const csv = await a.b.get(`/field/catalog?format=csv&project=${a.projectId}&table=0`);
  assert.equal(csv.statusCode, 200);
  assert.match(csv.body, /^Item,/);
  assert.match(csv.body, /no cost yet/);
  assert.match(csv.body, /\$2\.15/);

  const b = await tenant('page1b@example.com');
  assert.equal((await b.read('catalog')).state, 'empty', 'another tenant sees an empty catalog');
  assert.equal((await b.act('catalog', { action: 'update', item_id: made.id, revision: 3, cost: '1' })).statusCode, 404);
  const other = await b.b.get(`/field/catalog?format=json&project=${b.projectId}&item=${made.id}`);
  assert.equal(other.statusCode, 404);
});

test('Catalog import over HTTP: preview saves nothing and keeps the pasted text; apply writes', async () => {
  const a = await tenant('page2@example.com');
  const csv = 'name,type,measure_key,coverage,unit,cost\nRidge cap,material,ridge_ft,1,lf,3.10\nOops,material,nope,1,lf,\n';
  const res = await a.act('catalog', { action: 'import-preview', csv });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.deepEqual(body.result.counts, { new: 1, update: 0, same: 0, reject: 1 });
  assert.equal(body.extra.csv, csv);
  assert.deepEqual(body.extra.report.counts, body.result.counts);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_catalog')).n), 0);
  const applied = await a.must('catalog', { action: 'import-apply', csv });
  assert.equal(applied.applied, true);
  const page = await a.read('catalog');
  assert.deepEqual(page.tables[0].rows.map(r => [r.name, r.cost]), [['Ridge cap', '$3.10']]);
  assert.equal((await a.act('catalog', { action: 'import-preview', csv: 'price\n1' })).statusCode, 400);
});

test('ia.js lists Catalog and Templates in the field toolkit, and the playbook covers both', async () => {
  const { allTools, TOOLKITS } = await import('../src/ia.js');
  const TOOLKITS_FIELD = () => TOOLKITS.find((t) => t.key === 'field');
  const field = allTools().filter(t => t.toolkit === 'field').map(t => t.slug);
  assert.ok(field.includes('catalog') && field.includes('templates'));
  // BQ-14 (r11): the Jobs menu is grouped; Catalog sits under Resources and Templates under Sales.
  const sec = (slug) => TOOLKITS_FIELD().sections.find((x) => x.tools.some((t) => t.slug === slug))?.title;
  assert.equal(sec('catalog'), 'Resources');
  assert.equal(sec('templates'), 'Sales');
  const pb = JSON.parse(fs.readFileSync(new URL('../data/playbook.json', import.meta.url), 'utf8'));
  for (const k of ['field/catalog', 'field/templates']) {
    assert.ok(pb.tools[k], k);
    assert.equal(pb.tools[k].handler_file, 'src/tools/field-roofr.js');
    assert.doesNotMatch(JSON.stringify(pb.tools[k]), /TODO/);
  }
});

test('catalog page: a Crew role (no money.view / money.edit) gets 403 on GET and on POST; the owner is unaffected (fixture that must fail)', async () => {
  const a = await tenant('crew-catalog@example.com');
  const { hashPassword } = await import('../src/auth.js');
  const team = await import('../src/field/team.js');
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [a.workspaceId, 'crew-catalog-m@example.com', hashPassword('longenough123'), 'Pat Pine', 'member']);
  const roles = await team.seedDefaultRoles(a.scope);
  const crewRole = (await team.listRoles(a.scope)).find(r => r.name === 'Crew');
  await team.setUserRole(a.scope, { user_id: u.insertId, role_id: crewRole.id });
  const crew = createBrowser(app, { cookie: `rh_session=${session(u.insertId, a.workspaceId)}` });
  const url = `/field/catalog?format=json&project=${a.projectId}`;
  const read = await crew.get(url);
  assert.equal(read.statusCode, 403, read.body);
  assert.match(read.json().message, /money\.view/);
  assert.doesNotMatch(read.body, /cost_cents/);
  const html = await crew.get(`/field/catalog?project=${a.projectId}`);
  assert.equal(html.statusCode, 403);
  for (const payload of [{ action: 'update', item_id: 1, template_id: 1, revision: 1, name: 'x', cost: '1' }, { action: 'seed' }]) {
    const w = await crew.post(url, payload);
    assert.equal(w.statusCode, 403, w.body);
  }
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_catalog')).n), 0, 'a refused write changes nothing');
  assert.equal((await a.read('catalog')).state, 'empty', 'the owner still reads the page');
});
