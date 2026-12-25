// Catalog estimate prices (migration 381). Empty stays empty. A second workspace or project cannot read or write the rows.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { toRestCall } = await import('../src/api/mcp-tools.js');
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
  const read = async (extra = '') => { const r = await b.get(`/field/catalog?format=json&project=${projectId}${extra}`); assert.equal(r.statusCode, 200, r.body); return r.json(); };
  const act = (payload) => b.post(`/field/catalog?format=json&project=${projectId}`, payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, b, read, act, must };
}
const catalog = await import('../src/field/catalog.js');

test('migration 381: price columns are nullable and the child table is scoped', async () => {
  const cols = Object.fromEntries((await q("SELECT column_name AS c, is_nullable AS n, column_default AS d FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_catalog'")).map(r => [r.c, r]));
  for (const c of ['item_code', 'long_description', 'estimate_unit', 'default_action', 'grade', 'unit_materials_cents', 'unit_labor_cents', 'unit_equipment_cents', 'unit_market_cents', 'labor_hours_per_unit', 'trade', 'quantity_source', 'include_subtractions', 'apply_op', 'min_charge_group', 'min_charge_cents', 'debris_volume', 'price_list_name', 'effective_month', 'price_source_note']) {
    assert.equal(cols[c].n, 'YES', c);
    assert.ok(cols[c].d == null || cols[c].d === 'NULL', `${c} has no default`);
  }
  const prices = Object.fromEntries((await q("SELECT column_name AS c, is_nullable AS n FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name='field_catalog_prices'")).map(r => [r.c, r]));
  for (const c of ['workspace_id', 'project_id', 'catalog_id', 'action', 'grade', 'unit_materials_cents']) assert.ok(prices[c], c);
  assert.equal(prices.unit_materials_cents.n, 'YES');
});

test('an empty price stays empty through save, export and import, and a typed zero is not empty', async () => {
  const t = await tenant('price-empty@example.com');
  const made = await t.must({ action: 'create', name: 'Cap', type: 'material', measure_key: 'ridge_ft', coverage: '1', unit: 'lf', cost: '', unit_materials: '', unit_labor: '', unit_equipment: '', unit_market: '' });
  assert.equal(made.cost_cents, null);
  assert.equal(made.unit_materials_cents, null);
  assert.equal(made.unit_labor_cents, null);
  assert.equal(made.unit_price_cents, null);
  assert.equal(made.unit_price_text, 'no price yet');
  const hours = await t.must({ action: 'price-save', catalog_id: made.id, revision: made.revision, labor_hours_per_unit: '2', trade: 'Roofing' });
  assert.equal(hours.labor_hours_per_unit, 2);
  assert.equal(hours.unit_labor_cents, null, 'hours do not fill the labor price');
  assert.equal(hours.trade, 'Roofing');
  const zero = await catalog.saveCatalogPrice(t.scope, { catalog_id: made.id, revision: hours.revision, unit_materials: '0' });
  assert.equal(zero.unit_materials_cents, 0);
  assert.equal(zero.unit_price_text, '$0.00');
  assert.equal(zero.unit_labor_cents, null);
  const cleared = await catalog.saveCatalogPrice(t.scope, { catalog_id: made.id, revision: zero.revision, unit_materials: '' });
  assert.equal(cleared.unit_materials_cents, null);
  assert.equal(cleared.unit_price_text, 'no price yet');
  assert.equal(cleared.cost_cents, null, 'the purchase cost is untouched');

  const csv = [
    'name,type,measure_key,coverage,unit,cost,unit_materials,unit_labor',
    'Bare,material,each,1,each,,,',
    'Split,material,squares,1,sq,,10.00,nope',
    'Kept,material,eave_ft,1,lf,3.10,,',
  ].join('\n');
  const preview = await catalog.importCatalogCsv(t.scope, { text: csv, apply: false });
  assert.equal(preview.applied, false);
  assert.equal(preview.rows.find(r => r.name === 'Split').disposition, 'reject');
  assert.equal(preview.rows.find(r => r.name === 'Split').line, 3);
  assert.match(preview.rows.find(r => r.name === 'Split').reasons.join(' '), /Labor/);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_catalog WHERE name=?', ['Split'])).n), 0);
  const applied = await catalog.importCatalogCsv(t.scope, { text: csv, apply: true });
  assert.equal(applied.rows.find(r => r.name === 'Bare').disposition, 'new');
  assert.equal(applied.rows.find(r => r.name === 'Split').disposition, 'reject');
  const bare = (await catalog.listCatalog(t.scope, {})).find(i => i.name === 'Bare');
  const kept = (await catalog.listCatalog(t.scope, {})).find(i => i.name === 'Kept');
  assert.equal(bare.unit_materials_cents, null);
  assert.equal(bare.unit_labor_cents, null);
  assert.equal(bare.unit_price_text, 'no price yet');
  assert.equal(kept.cost_cents, 310);
  assert.equal(kept.unit_materials_cents, null);
  assert.equal((await catalog.listCatalog(t.scope, {})).some(i => i.name === 'Split'), false);
  const { catalogCsv } = await import('../src/field/settings-core.js');
  const out = catalogCsv(await catalog.listCatalog(t.scope, { active: 'all' }));
  assert.match(out, /Bare/);
  assert.doesNotMatch(out.split('\r\n').find(l => l.includes('Bare')), /0\.00/);
  const again = await catalog.importCatalogCsv(t.scope, { text: out, apply: false });
  assert.equal(again.rows.filter(r => r.disposition === 'update').length, 0);
  assert.equal(again.rows.find(r => r.name === 'Bare').disposition, 'same');
});

test('another action and grade is a child row, and the old CSV header still round-trips', async () => {
  const t = await tenant('price-child@example.com');
  const csv = [
    'name,type,measure_key,coverage,unit,default_action,grade,unit_materials,unit_labor',
    'Cap,material,ridge_ft,1,lf,replace,1,10.00,',
    'Cap,material,ridge_ft,1,lf,remove,2,,4.00',
    'Cap,material,ridge_ft,1,lf,replace,1,12.00,',
  ].join('\n');
  const applied = await catalog.importCatalogCsv(t.scope, { text: csv, apply: true });
  assert.equal(applied.rows[2].disposition, 'reject');
  assert.match(applied.rows[2].reasons.join(' '), /Duplicate name/);
  const items = await catalog.listCatalog(t.scope, {});
  assert.equal(items.length, 1);
  assert.equal(items[0].default_action, 'replace');
  assert.equal(items[0].grade, '1');
  assert.equal(items[0].unit_materials_cents, 1000);
  assert.equal(items[0].unit_labor_cents, null);
  assert.equal(items[0].unit_price_cents, 1000);
  assert.equal(items[0].prices.length, 1);
  assert.equal(items[0].prices[0].action, 'remove');
  assert.equal(items[0].prices[0].grade, '2');
  assert.equal(items[0].prices[0].unit_labor_cents, 400);
  assert.equal(items[0].prices[0].unit_materials_cents, null);
  assert.equal(items[0].prices[0].unit_price_text, '$4.00');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_estimate_items')).n), 0);
  const old = 'name,type,measure_key,coverage,unit,cost\nNail,material,squares,1,sq,1.25\n';
  const oldApply = await catalog.importCatalogCsv(t.scope, { text: old, apply: true });
  assert.equal(oldApply.counts.new, 1);
  const nail = (await catalog.listCatalog(t.scope, {})).find(i => i.name === 'Nail');
  assert.equal(nail.cost_cents, 125);
  assert.equal(nail.unit_price_text, 'no price yet');
  const second = await catalog.importCatalogCsv(t.scope, { text: old, apply: false });
  assert.equal(second.rows.find(r => r.name === 'Nail').disposition, 'same');
});

test('a viewer, a read-only key, and another workspace or project cannot change the price', async () => {
  const t = await tenant('price-scope@example.com');
  const made = await t.must({ action: 'create', name: 'Vent', type: 'material', measure_key: 'each', coverage: '1', unit: 'each', cost: '8.00' });
  assert.equal(made.cost_cents, 800);
  const saved = await t.must({ action: 'price-save', catalog_id: made.id, revision: made.revision, unit_materials: '3.50', default_action: 'replace' });
  assert.equal(saved.unit_materials_cents, 350);
  assert.equal(saved.cost_cents, 800);
  const child = await t.must({ action: 'price-save', catalog_id: made.id, revision: saved.revision, as_child: '1', default_action: 'remove', unit_labor: '9.00' });
  assert.equal(child.prices.length, 1);
  assert.equal(child.default_action, 'replace');
  const nope = await t.act({ action: 'price-remove', catalog_id: made.id, revision: child.revision, price_id: child.prices[0].id, confirm_text: 'no' });
  assert.equal(nope.statusCode, 400);
  assert.match(nope.json().error, /REMOVE/);
  assert.equal((await catalog.readCatalogItem(t.scope, made.id)).prices.length, 1);
  const gone = await t.must({ action: 'price-remove', catalog_id: made.id, revision: child.revision, price_id: child.prices[0].id, confirm_text: 'REMOVE' });
  assert.equal(gone.prices.length, 0);
  const stale = await t.act({ action: 'price-save', catalog_id: made.id, revision: child.revision, unit_labor: '1.00' });
  assert.equal(stale.statusCode, 409);

  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, 'price-viewer@example.com', hashPassword('longenough123'), 'Val Viewer', 'viewer']);
  const viewer = createBrowser(app, { cookie: `rh_session=${session(u.insertId, t.workspaceId)}` });
  const denied = await viewer.post(`/field/catalog?format=json&project=${t.projectId}`, { action: 'price-save', catalog_id: made.id, revision: gone.revision, unit_materials: '99' });
  assert.equal(denied.statusCode, 403, denied.body);
  const see = await viewer.get(`/field/catalog?format=json&project=${t.projectId}&item=${made.id}`);
  assert.equal(see.statusCode, 200, see.body);
  assert.equal(see.json().extra.editing.unit_materials_cents, 350);

  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Other', 'other-price.example']);
  const otherProject = await t.b.get(`/field/catalog?format=json&project=${p2.insertId}&item=${made.id}`);
  assert.equal(otherProject.statusCode, 404);
  const otherWrite = await t.b.post(`/field/catalog?format=json&project=${p2.insertId}`, { action: 'price-save', catalog_id: made.id, revision: gone.revision, unit_materials: '4' });
  assert.equal(otherWrite.statusCode, 404);

  const b = await tenant('price-other@example.com');
  assert.equal((await b.act({ action: 'price-save', catalog_id: made.id, revision: 1, unit_materials: '4' })).statusCode, 404);
  assert.equal((await b.b.get(`/field/catalog?format=json&project=${b.projectId}&item=${made.id}`)).statusCode, 404);

  const mint = await t.b.post('/settings/api-keys', { name: 'read-only', scopes: ['read'], expires_days: '90' });
  const readKey = (mint.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  assert.ok(readKey);
  const refused = toRestCall('field_catalog_price_save', { project: t.projectId, confirm: true, catalog_id: made.id, revision: gone.revision, unit_materials: '5' });
  assert.ok(!refused.local);
  const low = await app.inject({ method: refused.method, url: refused.path, payload: refused.body, headers: { authorization: `Bearer ${readKey}` } });
  assert.equal(low.statusCode, 403, low.body);
  const wide = await t.b.post('/settings/api-keys', { name: 'writer', scopes: ['read', 'write'], expires_days: '90' });
  const writeKey = (wide.body.match(/rh_[A-Za-z0-9_-]{20,}/) || [])[0];
  const call = toRestCall('field_catalog_price_save', { project: t.projectId, confirm: true, catalog_id: made.id, revision: gone.revision, unit_equipment: '1.25' });
  const wrote = await app.inject({ method: call.method, url: call.path, payload: call.body, headers: { authorization: `Bearer ${writeKey}` } });
  assert.equal(wrote.statusCode, 200, wrote.body);
  const after = await catalog.readCatalogItem(t.scope, made.id);
  assert.equal(after.unit_equipment_cents, 125);
  assert.equal(after.unit_materials_cents, 350);
  assert.equal(after.cost_cents, 800);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM field_estimate_items')).n), 0);
  const noConfirm = toRestCall('field_catalog_price_save', { catalog_id: made.id, revision: after.revision, unit_labor: '1' });
  assert.equal(noConfirm.local?.isError, true);
  const html = await t.b.get(`/field/catalog?project=${t.projectId}&item=${made.id}`);
  assert.equal(html.statusCode, 200);
  assert.match(html.body, /id="estimate-price"/);
  assert.match(html.body, /no price yet/);
  assert.doesNotMatch(html.body, /Cotality|Symbility|Xactimate/);
});
