// test/concierge.pricing.test.js — Concierge Plan A: catalog repairs price into one proposal per request (spec Flow 4),
// priced only from catalog items (the proposal-AI rule, src/field/proposal-ai.js:6-7). Every name is a fake fixture.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const catalog = await import('../src/field/catalog.js');
const templates = await import('../src/field/templates.js');
const requests = await import('../src/concierge/requests.js');
const items = await import('../src/concierge/items.js');
const pricing = await import('../src/concierge/pricing.js');
const { world, acceptedRequest } = await import('./concierge.fixtures.js');

before(() => assert.ok(ok, 'test database must be available'));
after(closePool);
beforeEach(resetTables);

// Drywall patch: cost $40.00 each; template Good option: markup 50%. Two patches cost $80.00 and price $120.00.
async function priced(w) {
  const x = await acceptedRequest(w);
  const patch = await catalog.upsertCatalogItem(w.provider, { name: 'Drywall patch', type: 'labor', measure_key: 'each', unit: 'each', cost: '40.00' });
  const tpl = await templates.upsertProposalTemplate(w.provider, { name: 'Concierge repairs', roof_kind: 'repair' });
  await templates.setTemplateOption(w.provider, { template_id: tpl.id, revision: tpl.revision, option: 'good', pricing: 'markup', rate_pct: '50' });
  await items.setItem(w.provider, { item_id: x.itemIds[0], catalog_id: patch.id, qty: '2', trade: 'drywall' });
  return { ...x, patch, tpl };
}
const optionsOf = (row) => (typeof row.options === 'string' ? JSON.parse(row.options) : row.options);

test('catalog repairs price into one proposal on the move\'s job; a repair without a catalog item stays off it; the log has no money', async () => {
  const w = await world();
  const x = await priced(w);
  const p = await pricing.priceRequest(w.provider, { request_id: x.requestId, template_id: x.tpl.id });
  assert.equal(p.repriced, false);
  const row = await one('SELECT * FROM field_proposals WHERE id=?', [p.proposal_id]);
  const options = optionsOf(row);
  assert.equal(options.length, 1);
  assert.equal(options[0].key, 'good');
  assert.deepEqual(options[0].lines.map((l) => [l.name, l.qty, l.line_total_cents]), [['Drywall patch', 2, 12000]]);
  assert.equal(options[0].total_cents, 12000, '2 x $40.00 cost, markup 50%, no sales tax');
  assert.equal(p.option.total_cents, 12000);
  const m = await one('SELECT job_id FROM concierge_moves WHERE id=?', [x.moveId]);
  assert.equal(Number(row.job_id), Number(m.job_id));
  assert.equal(Number((await one('SELECT proposal_id FROM concierge_requests WHERE id=?', [x.requestId])).proposal_id), p.proposal_id);
  const doc = await one('SELECT kind, title, field_job_id FROM crm_documents WHERE id=?', [row.document_id]);
  assert.equal(doc.kind, 'proposal');
  assert.match(doc.title, /^Concierge: Before closing - /);
  assert.equal(Number(doc.field_job_id), Number(m.job_id));
  assert.ok(!(await q('SELECT text FROM concierge_move_log WHERE move_id=?', [x.moveId])).some((l) => /\$|120|12000/.test(l.text)), 'the log never carries money');
});

test('pricing again updates the same draft; a sent proposal is frozen (409); nothing to price is 400; an unaccepted request is 409', async () => {
  const w = await world();
  const x = await priced(w);
  const first = await pricing.priceRequest(w.provider, { request_id: x.requestId, template_id: x.tpl.id });
  await items.setItem(w.provider, { item_id: x.itemIds[1], catalog_id: x.patch.id, qty: '1' });
  const again = await pricing.priceRequest(w.provider, { request_id: x.requestId, template_id: x.tpl.id });
  assert.equal(again.proposal_id, first.proposal_id);
  assert.equal(again.repriced, true);
  assert.equal(again.option.total_cents, 18000, '3 x $40.00 cost, markup 50%');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_proposals')).n), 1, 'one proposal per request');
  await q("UPDATE field_proposals SET status='sent' WHERE id=?", [first.proposal_id]);
  await assert.rejects(pricing.priceRequest(w.provider, { request_id: x.requestId, template_id: x.tpl.id }), (e) => e.statusCode === 409 && /frozen/.test(e.message));
  const r2 = await requests.fileRequest(w.referrer, { move_id: x.moveId, kind: 'single', title: 'Fix the gate latch' });
  const i2 = await one('SELECT id FROM concierge_request_items WHERE request_id=?', [r2.id]);
  await assert.rejects(pricing.priceRequest(w.provider, { request_id: r2.id, template_id: x.tpl.id }), (e) => e.statusCode === 400 && /nothing to price/.test(e.message));
  await items.setItem(w.provider, { item_id: i2.id, catalog_id: x.patch.id, qty: '1' });
  await assert.rejects(pricing.priceRequest(w.provider, { request_id: r2.id, template_id: x.tpl.id }), (e) => e.statusCode === 409 && /Accept the request first/.test(e.message));
  await assert.rejects(pricing.priceRequest(w.referrer, { request_id: x.requestId, template_id: x.tpl.id }), (e) => e.statusCode === 404);
});
