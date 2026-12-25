// test/crm.spec-pick.test.js - Roofr walk lane L4 (RC-I): the invoice and estimate editor lists the chosen spec sheets plus a
// capped search, not the whole library (the page used to render 400 options). Needs the test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const tpl = await import('../src/crm/estimate-templates.js');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

const rows = Array.from({ length: 120 }, (_, i) => ({ sku_key: `acme-shingle-${i}`, name: `Acme shingle ${i}`, manufacturer: 'Acme', category: 'shingle', spec_line: `Spec ${i}` }));

test('no search lists only the chosen sheets; a search is capped; chosen sheets always stay in the list', async () => {
  await tpl.loadSpecLibrary({ rows });
  const scope = { workspaceId: 1, projectId: 1, userId: 1 };
  assert.equal((await q('SELECT COUNT(*) AS n FROM crm_spec_sheets'))[0].n > 100, true);
  assert.deepEqual(await tpl.specPickFor(scope, {}), []);
  const chosen = await tpl.specPickFor(scope, { chosen: ['acme-shingle-5', 'acme-shingle-99'] });
  assert.deepEqual(chosen.map(r => r.sku_key).sort(), ['acme-shingle-5', 'acme-shingle-99']);
  const found = await tpl.specPickFor(scope, { search: 'Acme' });
  assert.equal(found.length, tpl.SPEC_PICK_LIMIT);
  const withChosen = await tpl.specPickFor(scope, { search: 'Acme', chosen: ['acme-shingle-119'] });
  assert.ok(withChosen.some(r => r.sku_key === 'acme-shingle-119'));
  assert.ok(withChosen.length <= tpl.SPEC_PICK_LIMIT + 1);
});
