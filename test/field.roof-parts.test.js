// test/field.roof-parts.test.js - roof parts against the database (Marcos 2026-10-31): "Load all roof parts" on the Catalog, the
// Roof parts picker on a proposal and a template, a line with no price or quantity staying on the estimate, a price typed on the
// line writing the catalog cost and repricing the draft, "$X so far, N items need a price", the send block, the money.view /
// money.edit gates, tenant scoping, and a sent proposal that does not move. Prices below are TEST values.
// Needs TEST_DATABASE_URL (CI has MySQL).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-roof-parts-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const team = await import('../src/field/team.js');
const proposals = await import('../src/field/proposals.js');
const catalog = await import('../src/field/catalog.js');
const { ROOF_PARTS } = await import('../src/field/roof-parts.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const idOf = async (t, name) => Number((await one('SELECT id FROM field_catalog WHERE workspace_id=? AND project_id=? AND name=?', [t.workspaceId, t.projectId, name])).id);
const count = async (t) => Number((await one('SELECT COUNT(*) AS n FROM field_catalog WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId])).n);
const goodIds = async (t, proposalId) => (await proposals.readProposal(t.scope, proposalId)).options.find(o => o.key === 'good').lines.map(l => l.catalog_id);
// A draft with Good / Better / Best all priced (the fixture's one unpriced item, Ridge vent, gets a TEST price).
async function draftOf(t) {
  const f = await seedRoofr(t);
  await q('UPDATE field_catalog SET cost_cents=2000 WHERE id=? AND cost_cents IS NULL', [f.catalog['Ridge vent']]);
  await t.must('catalog', { action: 'load-parts' });
  const made = await proposals.createProposal(t.scope, { job_id: f.job.id, template_id: f.template_id, measure_id: f.measure_id });
  return { f, made };
}
// Tick these catalog names on the Good option (on top of what it already has).
async function tick(t, made, names, option = 'good', more = []) {
  const p = await proposals.readProposal(t.scope, made.id);
  const have = p.options.find(o => o.key === option).lines.map(l => l.catalog_id);
  const add = []; for (const n of names) add.push(await idOf(t, n));
  return t.must('proposal', { action: 'set-parts', id: made.id, revision: p.revision, option, pick: [...have, ...add, ...more] });
}

test('Load all roof parts: adds every part with no price, twice is the same as once, and an item that exists is never touched', async () => {
  const t = await H.tenant();
  await t.must('catalog', { action: 'create', name: 'Valley metal', unit: 'lf', measure_keys: 'valley_ft', coverage: '10', cost: '12.34', supplier: 'My yard', category: 'Mine' });
  await t.must('catalog', { action: 'create', name: 'Dumpster', unit: 'each' });
  await catalog.archiveCatalogItem(t.scope, { id: await idOf(t, 'Dumpster') });
  const r = await t.must('catalog', { action: 'load-parts' });
  assert.equal(r.created, ROOF_PARTS.length - 2); assert.equal(r.skipped, 2);
  assert.equal(await count(t), ROOF_PARTS.length);
  const mine = await one('SELECT cost_cents, coverage, supplier, category, active FROM field_catalog WHERE id=?', [await idOf(t, 'Valley metal')]);
  assert.deepEqual([Number(mine.cost_cents), Number(mine.coverage), mine.supplier, mine.category], [1234, 10, 'My yard', 'Mine'], 'cost, coverage, supplier and category are the owner\'s');
  assert.equal(Number((await one('SELECT active FROM field_catalog WHERE id=?', [await idOf(t, 'Dumpster')])).active), 0, 'an archived item stays archived');
  const priced = await q('SELECT name FROM field_catalog WHERE workspace_id=? AND project_id=? AND cost_cents IS NOT NULL', [t.workspaceId, t.projectId]);
  assert.deepEqual(priced.map(x => x.name), ['Valley metal'], 'every other part has no price');
  const again = await t.must('catalog', { action: 'load-parts' });
  assert.equal(again.created, 0); assert.equal(await count(t), ROOF_PARTS.length);
  const row = await one("SELECT category, unit, coverage, measure_keys, sku, notes FROM field_catalog WHERE name='GAF Pro-Start Starter Shingles' AND project_id=?", [t.projectId]);
  assert.equal(row.category, 'Starter'); assert.equal(row.unit, 'bundle'); assert.equal(Number(row.coverage), 120.33); assert.equal(row.sku, '04GAPST');
  assert.deepEqual(typeof row.measure_keys === 'string' ? JSON.parse(row.measure_keys) : row.measure_keys, ['eave_ft', 'rake_ft']); assert.match(row.notes, /^Brand: GAF\./);
  const logged = await one("SELECT COUNT(*) AS n FROM field_catalog_log WHERE project_id=? AND field_name='created'", [t.projectId]);
  assert.equal(Number(logged.n), ROOF_PARTS.length - 2 + 2, 'every new item is logged as created');
  // the Jumpstart list is its own action and its own count
  const seed = await t.must('catalog', { action: 'seed' });
  assert.equal(seed.created, catalog.JUMPSTART.length, 'Jumpstart still adds its 29 (none of its names are roof parts)');
  assert.equal(catalog.JUMPSTART.length, 29);
});

test('the Catalog page shows the button and a flash with the counts', async () => {
  const t = await H.tenant();
  assert.match(await t.html(`/field/catalog?project=${t.projectId}`), /Load all roof parts/);
  const r = await t.act('catalog', { action: 'load-parts' });
  assert.equal(r.statusCode, 200); assert.match(r.json().flash, /Roof parts loaded/); assert.equal(r.json().result.created, ROOF_PARTS.length);
});

test('an unpriced part can be ticked: it shows on the estimate with a blank cost, a partial total, a price box, and the option has no customer total', async () => {
  const t = await H.tenant(); const { f, made } = await draftOf(t);
  const before = (await proposals.readProposal(t.scope, made.id)).options.find(o => o.key === 'good');
  assert.equal(before.ready, true);
  const r = await tick(t, made, ['Starter strip - rakes', 'Dumpster', 'Curb flashing']);
  const good = r.options.find(o => o.key === 'good');
  assert.equal(good.ready, false); assert.equal(good.total_cents, null); assert.equal(good.subtotal_cents, null);
  assert.equal(good.unpriced_count, 2, 'Starter strip and Dumpster; Curb flashing is 0 measured on this roof and does not block');
  assert.equal(good.partial_cost_cents, before.cost_cents, 'the priced lines are the old option');
  assert.equal(good.partial_price_cents, before.subtotal_cents, 'at the option\'s own markup');
  const p = await proposals.readProposal(t.scope, made.id);
  const o = p.options.find(x => x.key === 'good');
  const starter = o.lines.find(l => l.name === 'Starter strip - rakes');
  assert.ok(starter, 'the unpriced line is on the estimate'); assert.equal(starter.unit_cost_cents, null); assert.equal(starter.cost_cents, null); assert.equal(starter.qty, 80);
  assert.equal(o.lines.find(l => l.name === 'Dumpster').qty, 1, 'a typed part starts at 1');
  assert.deepEqual(o.unquantified.map(u => [u.name, u.zero]), [['Curb flashing', true]], 'a part ticked by hand stays visible at 0 measured');
  assert.ok(!o.incomplete.some(i => /Curb flashing/.test(i)), 'and does not block the option');
  assert.equal(o.line_total_cents ?? null, null);
  // the other options are untouched and still ready
  assert.deepEqual(p.options.filter(x => x.key !== 'good').map(x => x.ready), [true, true]);
  // the page: partial total, a price box on the unpriced line, a quantity box on the typed line and the unmeasured one
  const html = await t.html(`/field/proposal?project=${t.projectId}&id=${made.id}`);
  assert.match(html, /so far, 2 items need a price/); assert.match(html, /0 measured/);
  assert.match(html, new RegExp(`name="catalog_id" value="${starter.catalog_id}"`));
  assert.match(html, /name="cost" inputmode="decimal"/); assert.match(html, /name="qty" inputmode="decimal"/);
  assert.match(html, /Roof parts/); assert.match(html, /Save roof parts/);
  assert.match(html, /Starter strip - rakes<\/span>/); assert.match(html, /no price yet/);
  assert.ok((html.match(/name="pick"/g) || []).length >= ROOF_PARTS.length, 'every catalog item is in the picker');
  const kpi = (await t.read('proposal', `&id=${made.id}`)).kpis.find(k => k.label === 'Good');
  assert.equal(kpi.value, 'incomplete'); assert.match(kpi.sub, /so far/);
  // sending stays blocked, exactly as before
  await assert.rejects(() => proposals.sendProposal(t.scope, { id: made.id, revision: p.revision }), /Cannot send until every option is priced/);
  const blocked = await t.act('proposal', { action: 'send-proposal', id: made.id, revision: p.revision });
  assert.equal(blocked.statusCode, 400);
  assert.equal((await one('SELECT status FROM field_proposals WHERE id=?', [made.id])).status, 'draft');
  assert.equal(f.job.id > 0, true);
});

test('adding a price later: it writes the catalog cost (logged), reprices the draft, and the option completes when nothing is missing', async () => {
  const t = await H.tenant(); const { made } = await draftOf(t);
  await tick(t, made, ['Starter strip - rakes', 'Dumpster', 'Curb flashing']);
  const at = async () => proposals.readProposal(t.scope, made.id);
  let p = await at();
  const starterId = await idOf(t, 'Starter strip - rakes'); const dumpId = await idOf(t, 'Dumpster'); const curbId = await idOf(t, 'Curb flashing');
  const goodOf = (x) => x.options.find(o => o.key === 'good');
  let r = await t.must('proposal', { action: 'price-part', id: made.id, revision: p.revision, option: 'good', catalog_id: starterId, cost: '2.50' });
  assert.equal(r.cost_cents, 250); assert.equal(r.changed, true);
  p = await at();
  const line = goodOf(p).lines.find(l => l.catalog_id === starterId);
  assert.deepEqual([line.unit_cost_cents, line.cost_cents], [250, 80 * 250]);
  const again = await t.act('proposal', { action: 'price-part', id: made.id, revision: p.revision, option: 'good', catalog_id: starterId, cost: '9.99' });
  assert.equal(again.statusCode, 409, 'a price already typed is not overwritten from a proposal line');
  p = await at();
  assert.equal(goodOf(p).unpriced_count, 1);
  const log = await one("SELECT field_name, old_value, new_value, changed_by FROM field_catalog_log WHERE item_id=? AND field_name='cost_cents' ORDER BY id DESC LIMIT 1", [starterId]);
  assert.deepEqual([log.old_value, log.new_value, Number(log.changed_by)], [null, '250', t.userId], 'logged like any catalog change');
  assert.equal(Number((await one('SELECT cost_cents FROM field_catalog WHERE id=?', [starterId])).cost_cents), 250);
  await t.must('proposal', { action: 'price-part', id: made.id, revision: p.revision, option: 'good', catalog_id: dumpId, cost: '400' });
  p = await at();
  assert.equal(goodOf(p).lines.find(l => l.catalog_id === dumpId).cost_cents, 40000);
  assert.equal(goodOf(p).ready, true, 'Curb flashing is 0 measured here and does not block');
  assert.equal(goodOf(p).subtotal_cents, Math.round(goodOf(p).cost_cents * 1.25), 'Good is priced at a 25% markup');
  // type a quantity for the 0-measured part: it joins the estimate unpriced and the option waits for its price
  assert.equal((await t.act('proposal', { action: 'qty-part', id: made.id, revision: p.revision, option: 'good', catalog_id: curbId, qty: '0' })).statusCode, 400);
  await t.must('proposal', { action: 'qty-part', id: made.id, revision: p.revision, option: 'good', catalog_id: curbId, qty: '30' });
  p = await at();
  assert.deepEqual(goodOf(p).unquantified, []);
  assert.equal(goodOf(p).lines.find(l => l.catalog_id === curbId).qty, 30);
  assert.equal(goodOf(p).ready, false); assert.equal(goodOf(p).unpriced_count, 1);
  await t.must('proposal', { action: 'price-part', id: made.id, revision: p.revision, option: 'good', catalog_id: curbId, cost: '3.00' });
  p = await at();
  const good = goodOf(p);
  assert.equal(good.ready, true); assert.equal(good.unpriced_count, undefined);
  const priced = 40000 + 20000 + 30 * 300; // dumpster + starter + curb, each at its own cost, before the option's markup
  const rest = good.lines.filter(l => ![starterId, dumpId, curbId].includes(l.catalog_id)).reduce((a, l) => a + l.cost_cents, 0);
  assert.equal(good.cost_cents, priced + rest);
  assert.equal(good.subtotal_cents, Math.round(good.cost_cents * 1.25));
  assert.equal(p.options.every(o => o.ready), true);
  // a blank price is refused and changes nothing
  assert.equal((await t.act('proposal', { action: 'price-part', id: made.id, revision: p.revision, option: 'good', catalog_id: starterId, cost: '' })).statusCode, 400);
  assert.equal(Number((await one('SELECT cost_cents FROM field_catalog WHERE id=?', [starterId])).cost_cents), 250);
  // and now it can be sent
  const sent = await proposals.sendProposal(t.scope, { id: made.id, revision: p.revision });
  assert.match(sent.number, /^P-/);
});

test('a part with nothing measured (typed measurements without it) stays on the estimate with a quantity box; the quantity then the price complete it', async () => {
  const t = await H.tenant(); const { f, made } = await draftOf(t);
  await tick(t, made, ['Curb flashing']);
  let p = await proposals.readProposal(t.scope, made.id);
  await t.must('proposal', { action: 'update-proposal', id: made.id, revision: p.revision, mt_squares: '24.6', mt_eave_ft: '120', mt_rake_ft: '80', mt_ridge_ft: '40', confirm_replace: '1' });
  p = await proposals.readProposal(t.scope, made.id);
  const curbId = await idOf(t, 'Curb flashing');
  const good = () => p.options.find(o => o.key === 'good');
  assert.deepEqual(good().unquantified.map(u => [u.name, u.zero]), [['Curb flashing', false]]);
  assert.ok(good().incomplete.some(i => /Curb flashing \(no curb_ft measured\)/.test(i)));
  assert.equal(good().ready, false); assert.equal(good().unpriced_count, 1);
  assert.match(await t.html(`/field/proposal?project=${t.projectId}&id=${made.id}`), /not measured/);
  await assert.rejects(() => proposals.sendProposal(t.scope, { id: made.id, revision: p.revision }), /Cannot send until every option is priced/);
  await t.must('proposal', { action: 'qty-part', id: made.id, revision: p.revision, option: 'good', catalog_id: curbId, qty: '12.5' });
  p = await proposals.readProposal(t.scope, made.id);
  assert.deepEqual(good().unquantified, []); assert.equal(good().lines.find(l => l.catalog_id === curbId).qty, 12.5);
  assert.equal(good().lines.find(l => l.catalog_id === curbId).cost_cents, null);
  await t.must('proposal', { action: 'price-part', id: made.id, revision: p.revision, option: 'good', catalog_id: curbId, cost: '3' });
  p = await proposals.readProposal(t.scope, made.id);
  assert.equal(good().ready, true); assert.equal(good().lines.find(l => l.catalog_id === curbId).cost_cents, 12.5 * 300);
  assert.ok(f.job.id);
});

test('unticking removes the line; ticking is per option; the template is not changed by a proposal', async () => {
  const t = await H.tenant(); const { f, made } = await draftOf(t);
  await tick(t, made, ['Gable vents'], 'better');
  let p = await proposals.readProposal(t.scope, made.id);
  const gable = await idOf(t, 'Gable vents');
  assert.ok(p.options.find(o => o.key === 'better').lines.some(l => l.catalog_id === gable));
  assert.ok(!p.options.find(o => o.key === 'good').lines.some(l => l.catalog_id === gable), 'Good does not have it');
  // untick a template part (Dump fee) and the new one
  const dump = f.catalog['Dump fee'];
  const keep = p.options.find(o => o.key === 'better').lines.map(l => l.catalog_id).filter(i => i !== dump && i !== gable);
  await t.must('proposal', { action: 'set-parts', id: made.id, revision: p.revision, option: 'better', pick: keep });
  p = await proposals.readProposal(t.scope, made.id);
  const better = p.options.find(o => o.key === 'better');
  assert.ok(!better.lines.some(l => [dump, gable].includes(l.catalog_id)));
  assert.equal(better.ready, true);
  assert.deepEqual(p.option_edits.options.better.parts, { add: [], remove: [dump], qty: {} });
  const tplItems = await q('SELECT catalog_id FROM field_template_items WHERE template_id=?', [f.template_id]);
  assert.ok(tplItems.some(i => Number(i.catalog_id) === dump), 'the template still lists it');
  // put it back: the edit disappears
  await t.must('proposal', { action: 'set-parts', id: made.id, revision: p.revision, option: 'better', pick: [...keep, dump] });
  p = await proposals.readProposal(t.scope, made.id);
  assert.equal(p.option_edits.options.better, undefined);
});

test('money.view and money.edit gates: no pages, no numbers, no writes for a role without them', async () => {
  const t = await H.tenant(); const { made } = await draftOf(t);
  const p0 = await proposals.readProposal(t.scope, made.id);
  const crew = await H.withRole(t, 'crew@example.com', ['jobs.view', 'documents.view'], 'Crew Lead');
  for (const tool of [`proposal&id=${made.id}`, 'catalog', 'templates']) {
    const r = await crew.b.get(`/field/${tool.split('&')[0]}?format=json&project=${t.projectId}${tool.includes('&') ? '&' + tool.split('&')[1] : ''}`);
    assert.equal(r.statusCode, 403, tool);
    assert.doesNotMatch(r.body, /so far|no price yet|Starter strip/, `${tool}: no cost or partial total`);
  }
  const viewOnly = await H.withRole(t, 'view@example.com', ['jobs.view', 'money.view'], 'Viewer');
  const page = await viewOnly.html(`/field/proposal?project=${t.projectId}&id=${made.id}`);
  assert.match(page, /Roof parts/); assert.doesNotMatch(page, /Save roof parts/, 'no save button without money.edit'); assert.match(page, /name="pick"[^>]*disabled/);
  const starter = await idOf(t, 'Starter strip - rakes');
  for (const payload of [
    { action: 'set-parts', id: made.id, revision: p0.revision, option: 'good', pick: [starter] },
    { action: 'price-part', id: made.id, revision: p0.revision, option: 'good', catalog_id: starter, cost: '1' },
    { action: 'qty-part', id: made.id, revision: p0.revision, option: 'good', catalog_id: starter, qty: '5' },
  ]) { const r = await viewOnly.act('proposal', payload); assert.equal(r.statusCode, 403, payload.action); assert.match(r.json().error, /money\.edit/); }
  assert.equal((await viewOnly.act('catalog', { action: 'load-parts' })).statusCode, 403);
  assert.equal((await viewOnly.act('templates', { action: 'parts', template_id: 1, revision: 1, option: 'good', pick: [starter] })).statusCode, 403);
  assert.equal((await proposals.readProposal(t.scope, made.id)).revision, p0.revision, 'nothing changed');
  assert.equal((await one('SELECT cost_cents FROM field_catalog WHERE id=?', [starter])).cost_cents, null);
});

test('tenant scoping: another workspace\'s catalog, proposal and template cannot be reached or changed', async () => {
  const a = await H.tenant('owner-a@example.com'); const { f, made } = await draftOf(a);
  const b = await H.tenant('owner-b@example.com');
  await b.must('catalog', { action: 'load-parts' });
  assert.equal(await count(b), ROOF_PARTS.length); assert.equal(await count(a), ROOF_PARTS.length + 7, 'A: its own seven fixture items plus the parts');
  const bStarter = await idOf(b, 'Starter strip - rakes'); const aStarter = await idOf(a, 'Starter strip - rakes');
  const pa = await proposals.readProposal(a.scope, made.id);
  // A ticks B's item: not found, nothing written
  const r1 = await a.act('proposal', { action: 'set-parts', id: made.id, revision: pa.revision, option: 'good', pick: [...pa.options[0].lines.map(l => l.catalog_id), bStarter] });
  assert.equal(r1.statusCode, 404); assert.match(r1.json().error, /Catalog item not found/);
  const r2 = await a.act('proposal', { action: 'price-part', id: made.id, revision: pa.revision, option: 'good', catalog_id: bStarter, cost: '9' });
  assert.equal(r2.statusCode, 404);
  assert.equal((await one('SELECT cost_cents FROM field_catalog WHERE id=?', [bStarter])).cost_cents, null, 'B\'s price did not move');
  const r3 = await a.act('templates', { action: 'parts', template_id: f.template_id, revision: 1, option: 'good', pick: [bStarter] });
  assert.equal(r3.statusCode, 404);
  // B acts on A's proposal and template
  for (const payload of [{ action: 'set-parts', id: made.id, revision: pa.revision, option: 'good', pick: [bStarter] }, { action: 'price-part', id: made.id, revision: pa.revision, option: 'good', catalog_id: bStarter, cost: '9' }, { action: 'qty-part', id: made.id, revision: pa.revision, option: 'good', catalog_id: bStarter, qty: '3' }]) {
    assert.equal((await b.act('proposal', payload)).statusCode, 404, payload.action);
  }
  assert.equal((await b.act('templates', { action: 'parts', template_id: f.template_id, revision: 1, option: 'good', pick: [bStarter] })).statusCode, 404);
  // a tampered edit naming B's item prices as "not in the catalog", never as B's row
  await q('UPDATE field_proposals SET option_edits=? WHERE id=?', [JSON.stringify({ options: { good: { parts: { add: [bStarter], remove: [], qty: {} } } } }), made.id]);
  await q('UPDATE field_catalog SET cost_cents=777 WHERE id=?', [bStarter]);
  await proposals.updateProposal(a.scope, { id: made.id, revision: pa.revision });
  const forged = (await proposals.readProposal(a.scope, made.id)).options.find(o => o.key === 'good');
  assert.equal(forged.ready, false); assert.ok(forged.incomplete.some(i => /not in the catalog/.test(i)));
  assert.ok(!forged.lines.some(l => l.catalog_id === bStarter && l.unit_cost_cents === 777));
  assert.ok(aStarter !== bStarter);
});

test('a sent proposal does not change: no picks, no prices, and later catalog changes do not move it', async () => {
  const t = await H.tenant(); const { made } = await draftOf(t);
  await tick(t, made, ['Starter strip - rakes']);
  let p = await proposals.readProposal(t.scope, made.id);
  const starter = await idOf(t, 'Starter strip - rakes');
  await t.must('proposal', { action: 'price-part', id: made.id, revision: p.revision, option: 'good', catalog_id: starter, cost: '2.50' });
  p = await proposals.readProposal(t.scope, made.id);
  assert.equal(p.options.every(o => o.ready), true);
  const sent = await proposals.sendProposal(t.scope, { id: made.id, revision: p.revision });
  const frozen = await one('SELECT options, option_edits, revision FROM field_proposals WHERE id=?', [made.id]);
  for (const payload of [
    { action: 'set-parts', id: made.id, revision: frozen.revision, option: 'good', pick: [starter] },
    { action: 'price-part', id: made.id, revision: frozen.revision, option: 'good', catalog_id: starter, cost: '9.99' },
    { action: 'qty-part', id: made.id, revision: frozen.revision, option: 'good', catalog_id: starter, qty: '5' },
  ]) { const r = await t.act('proposal', payload); assert.equal(r.statusCode, 409, `${payload.action}: ${r.body}`); }
  assert.equal(Number((await one('SELECT cost_cents FROM field_catalog WHERE id=?', [starter])).cost_cents), 250, 'the refused price was not written');
  // a later change of the catalog price reprices drafts only
  const row = await catalog.readCatalogItem(t.scope, starter);
  await catalog.upsertCatalogItem(t.scope, { id: starter, revision: row.revision, cost: '5.00' });
  const after = await one('SELECT options, option_edits, revision FROM field_proposals WHERE id=?', [made.id]);
  assert.deepEqual([after.options, after.option_edits, after.revision], [frozen.options, frozen.option_edits, frozen.revision]);
  assert.ok(sent.public_path);
  // the customer page and its JSON carry no partial figures, cost or parts
  const customer = (await (await import('./helpers.js')).createBrowser(app).get(`${sent.public_path}?format=json`)).body;
  assert.doesNotMatch(customer, /partial_|unpriced_count|unquantified|cost_cents|parts/);
});

test('template picker: ticks add and remove lines on one option, only live items change, and the revision is checked', async () => {
  const t = await H.tenant(); const { f } = await draftOf(t);
  const gable = await idOf(t, 'Gable vents'); const dump = f.catalog['Dump fee'];
  const items = async (opt) => (await q('SELECT catalog_id FROM field_template_items WHERE template_id=? AND `option`=? ORDER BY sort, id', [f.template_id, opt])).map(r => Number(r.catalog_id));
  const goodBefore = await items('good');
  const rev = async () => Number((await one('SELECT revision FROM field_templates WHERE id=?', [f.template_id])).revision);
  const r = await t.must('templates', { action: 'parts', template_id: f.template_id, revision: await rev(), option: 'good', pick: [...goodBefore.filter(i => i !== dump), gable] });
  assert.deepEqual([r.added, r.removed], [1, 1]);
  assert.deepEqual(await items('good'), [...goodBefore.filter(i => i !== dump), gable]);
  assert.deepEqual((await items('better')).includes(dump), true, 'other options are untouched');
  // a stale revision is a 409
  const stale = await t.act('templates', { action: 'parts', template_id: f.template_id, revision: 1, option: 'good', pick: [gable] });
  assert.equal(stale.statusCode, 409);
  // an archived item already on the option stays
  await catalog.archiveCatalogItem(t.scope, { id: gable });
  await t.must('templates', { action: 'parts', template_id: f.template_id, revision: await rev(), option: 'good', pick: goodBefore.filter(i => i !== dump) });
  assert.ok((await items('good')).includes(gable), 'archived items are not touched by the picker');
  assert.equal((await t.act('templates', { action: 'parts', template_id: f.template_id, revision: await rev(), option: 'good', pick: [gable] })).statusCode, 404, 'an archived item cannot be ticked');
  assert.equal((await t.act('templates', { action: 'parts', template_id: f.template_id, revision: await rev(), option: 'nope', pick: [] })).statusCode, 400);
  const page = await t.html(`/field/templates?project=${t.projectId}&template=${f.template_id}&parts_option=better`);
  assert.match(page, /Roof parts/); assert.match(page, /Better \(\d+\)/); assert.ok((page.match(/name="pick"/g) || []).length >= ROOF_PARTS.length);
  // the template's own preview is unchanged: an unpriced part makes its option incomplete with no total
  const tplPage = await t.read('templates', `&template=${f.template_id}&squares=24.6&eave_ft=120&rake_ft=80&ridge_ft=40&pitch=6`);
  assert.ok(tplPage.extra.preview.good.incomplete.length >= 1 || tplPage.extra.preview.good.price_cents == null);
});
