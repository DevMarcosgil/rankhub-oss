// Trades table and the Use this labor suggestion (migration 382).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rh-trades-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
import { harness } from './r13-field.fixture.js';
import { seedRoofr } from './field.roofr3.fixture.js';
import { toRestCall } from '../src/api/mcp-tools.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { createKey } = await import('../src/api/keys.js');
const team = await import('../src/field/team.js');
let app; let H;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); H = harness(app, { q, createWorkspaceWithOwner, signSession, hashPassword, team }); });
after(async () => { await app?.close(); await closePool(); fs.rmSync(process.env.FILE_STORAGE_DIR, { recursive: true, force: true }); });
beforeEach(resetTables);

const has = (html, ...needles) => { for (const n of needles) assert.ok(String(html).includes(n), `page lacks ${JSON.stringify(n)}`); };
const post = (t, tool, fields) => t.b.post(`/field/${tool}?project=${t.projectId}`, fields);
const page = (t, extra = '') => t.html(`/field/trades?project=${t.projectId}${extra}`);

test('field_trade_save and field_trade_delete refuse without confirm, and the confirmed call names the page button', () => {
  assert.ok(toRestCall('field_trade_save', { name: 'Roofer' }).local?.isError);
  assert.ok(toRestCall('field_trade_delete', { id: 1 }).local?.isError);
  assert.ok(toRestCall('field_estimate_use_labor', { id: 1, revision: 1, item_id: 2 }).local?.isError);
  const save = toRestCall('field_trade_save', { confirm: true, name: 'Roofer', hourly_rate_cents: 4500 });
  assert.equal(save.body.action, 'save');
  assert.equal(save.body.params.name, 'Roofer');
  assert.equal(save.body.params.hourly_rate_cents, 4500);
  const cleared = toRestCall('field_trade_save', { confirm: true, id: 4, name: 'Roofer', clear_rate: true });
  assert.equal(cleared.body.params.clear_rate, '1');
  assert.equal(toRestCall('field_trade_delete', { confirm: true, id: 4 }).body.action, 'delete');
  assert.equal(toRestCall('field_estimate_use_labor', { confirm: true, id: 3, revision: 2, item_id: 9 }).body.action, 'use-labor');
});

test('a blank rate stays null through save and the page, and a typed rate is the only number stored', async () => {
  const t = await H.tenant('trades-blank@example.com');
  let html = await page(t);
  has(html, 'Add a trade', 'name="rate"', 'Leave the rate blank', 'Trades');
  assert.ok(!html.includes('data-rate='), 'an empty list has no rate cell');

  let r = await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Roofer', rate: '' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const row = (await q('SELECT name, hourly_rate_cents FROM field_trades WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]))[0];
  assert.equal(row.name, 'Roofer');
  assert.equal(row.hourly_rate_cents, null);
  html = await page(t);
  has(html, 'Roofer', 'no rate yet', 'data-rate="empty"');
  assert.ok(!html.includes('data-rate="0"'), 'a blank rate is not stored or shown as zero');

  r = await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Painter', rate: '45.50' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const painter = (await q('SELECT id, hourly_rate_cents FROM field_trades WHERE name=? AND workspace_id=? AND project_id=?', ['Painter', t.workspaceId, t.projectId]))[0];
  assert.equal(Number(painter.hourly_rate_cents), 4550);
  html = await page(t);
  has(html, 'data-rate="4550"', '$45.50');

  r = await post(t, 'trades', { project: t.projectId, action: 'save', id: painter.id, name: 'Painter', rate: '0' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.equal(Number((await q('SELECT hourly_rate_cents FROM field_trades WHERE id=?', [painter.id]))[0].hourly_rate_cents), 0);
  html = await page(t);
  has(html, 'data-rate="0"', '$0.00');

  r = await post(t, 'trades', { project: t.projectId, action: 'save', id: painter.id, name: 'Painter', rate: '' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.equal((await q('SELECT hourly_rate_cents FROM field_trades WHERE id=?', [painter.id]))[0].hourly_rate_cents, null);

  const dup = await post(t, 'trades', { project: t.projectId, action: 'save', name: 'roofer', rate: '' });
  assert.equal(dup.statusCode, 409);
  has(dup.body, 'already in this project');
  assert.equal((await q('SELECT id FROM field_trades WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId])).length, 2);
});

test('delete is refused without confirm, and the ask page is the second step', async () => {
  const t = await H.tenant('trades-del@example.com');
  await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Roofer', rate: '' });
  const id = (await q('SELECT id FROM field_trades WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]))[0].id;
  let r = await post(t, 'trades', { project: t.projectId, action: 'delete', id });
  assert.equal(r.statusCode, 400);
  has(r.body, 'Tick confirm');
  assert.equal((await q('SELECT id FROM field_trades WHERE id=?', [id])).length, 1);
  const ask = await page(t, `&ask=${id}`);
  has(ask, 'Delete Roofer?', 'Delete this trade', 'name="confirm" value="1"');
  assert.ok(!ask.includes('window.confirm'), 'delete does not use the browser confirm box');
  r = await post(t, 'trades', { project: t.projectId, action: 'delete', id, confirm: '1' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.equal((await q('SELECT id FROM field_trades WHERE id=?', [id])).length, 0);
});

test('a viewer and a read-only API key are refused on every write; another project and workspace cannot see the row', async () => {
  const t = await H.tenant('trades-iso@example.com');
  await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Roofer', rate: '10' });
  const id = Number((await q('SELECT id FROM field_trades WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId]))[0].id);

  const viewer = await H.withRole(t, 'viewer-trades@example.com', ['jobs.view'], 'Vic Viewer');
  const seen = await viewer.b.get(`/field/trades?project=${t.projectId}`);
  assert.equal(seen.statusCode, 200, seen.body.slice(0, 300));
  has(seen.body, 'Roofer');
  assert.ok(!/\$\d/.test(seen.body), 'a viewer sees no dollar amount');
  assert.ok(!seen.body.includes('value="save"'), 'a viewer gets no save form');
  const refused = await viewer.b.post(`/field/trades?project=${t.projectId}`, { action: 'save', name: 'Nope', rate: '3' });
  assert.equal(refused.statusCode, 403);
  has(refused.body, 'money.edit');

  const readKey = (await createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'read', scopes: ['read'] })).raw;
  const apiWrite = await app.inject({ method: 'POST', url: '/api/v1/tools/field/trades', headers: { authorization: `Bearer ${readKey}` }, payload: { project: t.projectId, run: true, confirm: true, action: 'save', params: { name: 'Nope' } } });
  assert.equal(apiWrite.statusCode, 403);
  assert.match(apiWrite.body, /permission_denied/);
  const apiRead = await app.inject({ method: 'GET', url: `/api/v1/tools/field/trades?project=${t.projectId}`, headers: { authorization: `Bearer ${readKey}` } });
  assert.equal(apiRead.statusCode, 200, apiRead.body.slice(0, 300));
  const readJson = JSON.parse(apiRead.body);
  assert.equal(readJson.extra.trades[0].name, 'Roofer');
  assert.equal(readJson.extra.trades[0].hourly_rate_cents, 1000);

  const writeKey = (await createKey({ workspaceId: t.workspaceId, userId: viewer.userId, name: 'viewer-write', scopes: ['read', 'write'] })).raw;
  const viewerKey = await app.inject({ method: 'POST', url: '/api/v1/tools/field/trades', headers: { authorization: `Bearer ${writeKey}` }, payload: { project: t.projectId, run: true, confirm: true, action: 'save', params: { name: 'Sneak' } } });
  assert.equal(viewerKey.statusCode, 403, viewerKey.body.slice(0, 300));

  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Other brand', `other-${Date.now()}.example`]);
  const other = H.client(t.userId, t.workspaceId, p2.insertId);
  const otherList = await other.read('trades');
  assert.equal(otherList.extra.trades.length, 0);
  const cross = await other.act('trades', { action: 'save', id, name: 'Hijack', rate: '9' });
  assert.equal(cross.statusCode, 404);
  assert.equal((await q('SELECT name FROM field_trades WHERE id=?', [id]))[0].name, 'Roofer');

  const stranger = await H.tenant('trades-stranger@example.com');
  const stolen = await stranger.b.post(`/field/trades?project=${stranger.projectId}`, { action: 'save', id, name: 'Stolen', rate: '1' });
  assert.equal(stolen.statusCode, 404);
  assert.equal(Number((await q('SELECT hourly_rate_cents FROM field_trades WHERE id=?', [id]))[0].hourly_rate_cents), 1000);
  const strangerList = await stranger.read('trades');
  assert.equal(strangerList.extra.trades.length, 0);
});

const itemRow = async (id) => (await q('SELECT id, trade_id, data FROM field_estimate_items WHERE id=?', [id]))[0];
const dataOf = (row) => (typeof row.data === 'string' ? JSON.parse(row.data) : row.data);
const trade = async (t, name) => Number((await q('SELECT id FROM field_trades WHERE name=? AND workspace_id=? AND project_id=?', [name, t.workspaceId, t.projectId]))[0].id);
const estimateIdFrom = (res) => Number((String(res.headers.location || '').match(/[?&]id=(\d+)/) || [])[1]);
const revOf = (estimateId) => async () => (await q('SELECT revision FROM field_estimates WHERE id=?', [estimateId]))[0].revision;

test('saving a line does not copy hours times rate onto the labor price; Use this does, and only that field', async () => {
  const t = await H.tenant('trades-use@example.com');
  const f = await seedRoofr(t);
  await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Painter', rate: '45.00' });
  const painterId = await trade(t, 'Painter');
  const started = await post(t, 'estimates', { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Claim', kind: 'structure' });
  assert.equal(started.statusCode, 302, started.body.slice(0, 300));
  const estimateId = estimateIdFrom(started);
  const rev = revOf(estimateId);
  let r = await post(t, 'estimate', { project: t.projectId, action: 'item-save', id: estimateId, revision: await rev(), item: JSON.stringify({ description: 'Paint walls', unit: 'SF', quantity: 2, unit_materials_cents: 50, unit_labor_cents: 111, labor_hours_per_unit: 1.5, trade: 'painter', trade_id: painterId }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 400));
  const item = (await q('SELECT id, trade_id, data FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [estimateId, t.workspaceId, t.projectId]))[0];
  assert.equal(Number(item.trade_id), painterId, 'the line stores the trade id');
  let data = dataOf(item);
  assert.equal(data.unit_labor_cents, 111, 'the typed labor price is kept');
  assert.equal(data.unit_materials_cents, 50);

  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${estimateId}`);
  has(html, '1.5 h', '$45.00', '$67.50', 'Use this', 'value="use-labor"');
  assert.ok(html.includes('$1.11'), 'the typed labor price is still on the line until Use this');

  const before = data.unit_labor_cents;
  r = await post(t, 'estimate', { project: t.projectId, action: 'use-labor', id: estimateId, revision: await rev(), item_id: item.id });
  assert.equal(r.statusCode, 302, r.body.slice(0, 400));
  data = dataOf(await itemRow(item.id));
  assert.equal(data.unit_labor_cents, 6750);
  assert.notEqual(data.unit_labor_cents, before);
  assert.equal(data.unit_materials_cents, 50);
  assert.equal(data.labor_hours_per_unit, 1.5);
  assert.equal(data.trade, 'painter');

  const json = await t.read('estimate', `&id=${estimateId}`);
  const line = json.extra.items.find((l) => l.description === 'Paint walls');
  assert.equal(line.labor_offer.state, 'ready');
  assert.equal(line.labor_offer.labor_cents, 6750);
  assert.equal(line.unit_labor_cents, 6750);
  assert.equal(line.trade_id, painterId);
  assert.ok(json.extra.trades.some((x) => x.id === painterId && x.name === 'Painter'), 'the line form lists trades by id and name');
  assert.ok(!JSON.stringify(json.extra.trades).includes('4500'), 'the trade list for the line form carries no rate');

  const noHours = await post(t, 'estimate', { project: t.projectId, action: 'item-save', id: estimateId, revision: await rev(), item: JSON.stringify({ id: line.id, description: 'Paint walls', unit: 'SF', quantity: 2, unit_materials_cents: 50, unit_labor_cents: 6750, labor_hours_per_unit: 0, trade_id: painterId }) });
  assert.equal(noHours.statusCode, 302, noHours.body.slice(0, 400));
  const quiet = await t.html(`/field/estimate?project=${t.projectId}&id=${estimateId}`);
  assert.ok(!quiet.includes('value="use-labor"'), 'hours of 0 do not offer a labor price');
});

test('a line links by trade id: a name match alone does nothing, a rename keeps the link, and a deleted trade unlinks', async () => {
  const t = await H.tenant('trades-link@example.com');
  const f = await seedRoofr(t);
  await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Roofer', rate: '60' });
  const roofer = await trade(t, 'Roofer');
  const started = await post(t, 'estimates', { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Link', kind: 'structure' });
  const estimateId = estimateIdFrom(started);
  const rev = revOf(estimateId);
  const line = { description: 'Ridge cap', unit: 'LF', quantity: 10, unit_labor_cents: 0, labor_hours_per_unit: 0.5 };
  let r = await post(t, 'estimate', { project: t.projectId, action: 'item-save', id: estimateId, revision: await rev(), item: JSON.stringify({ ...line, trade: 'Roofer', trade_id: roofer }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const itemId = Number((await q('SELECT id FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [estimateId, t.workspaceId, t.projectId]))[0].id);

  // The name typed on the line with no trade id is not a link. Nothing is offered or applied.
  r = await post(t, 'estimate', { project: t.projectId, action: 'item-save', id: estimateId, revision: await rev(), item: JSON.stringify({ id: itemId, ...line, trade: 'Roofer', trade_id: null }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  let json = await t.read('estimate', `&id=${estimateId}`);
  assert.equal(json.extra.items.find((l) => l.id === itemId).labor_offer, null, 'a name match is not a link');
  r = await post(t, 'estimate', { project: t.projectId, action: 'use-labor', id: estimateId, revision: await rev(), item_id: itemId });
  assert.equal(r.statusCode, 400);
  has(r.body, 'no trade');

  // Link it again, then rename the trade: the link and the offer follow the id.
  r = await post(t, 'estimate', { project: t.projectId, action: 'item-save', id: estimateId, revision: await rev(), item: JSON.stringify({ id: itemId, ...line, trade: 'Roofer', trade_id: roofer }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  r = await post(t, 'trades', { project: t.projectId, action: 'save', id: roofer, name: 'Roof crew', rate: '60' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.equal(Number((await itemRow(itemId)).trade_id), roofer, 'a rename does not re-point the line');
  json = await t.read('estimate', `&id=${estimateId}`);
  assert.equal(json.extra.items.find((l) => l.id === itemId).labor_offer.labor_cents, 3000, '0.5 h at $60 is $30 after the rename');
  r = await post(t, 'estimate', { project: t.projectId, action: 'use-labor', id: estimateId, revision: await rev(), item_id: itemId });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.equal(dataOf(await itemRow(itemId)).unit_labor_cents, 3000);

  // Deleting the trade unlinks the line; its labor price stays where it is.
  r = await post(t, 'trades', { project: t.projectId, action: 'delete', id: roofer, confirm: '1' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  assert.equal((await itemRow(itemId)).trade_id, null);
  assert.equal(dataOf(await itemRow(itemId)).unit_labor_cents, 3000);
});

test('a zero rate offers nothing and Use this refuses it; a trade of another project or workspace cannot be linked', async () => {
  const t = await H.tenant('trades-zero@example.com');
  const f = await seedRoofr(t);
  await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Zero', rate: '0' });
  const zero = await trade(t, 'Zero');
  const started = await post(t, 'estimates', { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Zero', kind: 'structure' });
  const estimateId = estimateIdFrom(started);
  const rev = revOf(estimateId);
  let r = await post(t, 'estimate', { project: t.projectId, action: 'item-save', id: estimateId, revision: await rev(), item: JSON.stringify({ description: 'Paint', unit: 'SF', quantity: 1, labor_hours_per_unit: 2, trade_id: zero }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const itemId = Number((await q('SELECT id FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [estimateId, t.workspaceId, t.projectId]))[0].id);
  const json = await t.read('estimate', `&id=${estimateId}`);
  assert.equal(json.extra.items.find((l) => l.id === itemId).labor_offer, null, 'a zero rate is not offered');
  const html = await t.html(`/field/estimate?project=${t.projectId}&id=${estimateId}`);
  assert.ok(!html.includes('value="use-labor"'), 'no Use this button for a zero rate');
  r = await post(t, 'estimate', { project: t.projectId, action: 'use-labor', id: estimateId, revision: await rev(), item_id: itemId });
  assert.equal(r.statusCode, 400);
  has(r.body, 'no rate yet');
  assert.equal(dataOf(await itemRow(itemId)).unit_labor_cents, 0, 'no labor price was written (the line default is 0)');

  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second brand', `second-${Date.now()}.example`]);
  const made = await post({ ...t, projectId: p2.insertId }, 'trades', { project: p2.insertId, action: 'save', name: 'Elsewhere', rate: '70' });
  assert.equal(made.statusCode, 302, String(made.body).slice(0, 200));
  const elsewhere = Number((await q('SELECT id FROM field_trades WHERE name=? AND workspace_id=? AND project_id=?', ['Elsewhere', t.workspaceId, p2.insertId]))[0].id);
  r = await post(t, 'estimate', { project: t.projectId, action: 'item-save', id: estimateId, revision: await rev(), item: JSON.stringify({ id: itemId, description: 'Paint', unit: 'SF', quantity: 1, labor_hours_per_unit: 2, trade_id: elsewhere }) });
  assert.equal(r.statusCode, 404, 'a trade of another project is not found from this project');
  assert.equal(Number((await itemRow(itemId)).trade_id), zero, 'the refused link leaves the line on its own trade');

  const w2 = await H.tenant('trades-zero-w2@example.com');
  const w2Trade = await w2.b.post(`/field/trades?project=${w2.projectId}`, { action: 'save', name: 'Their roofer', rate: '80' });
  assert.equal(w2Trade.statusCode, 302, w2Trade.body.slice(0, 200));
  const theirs = await trade(w2, 'Their roofer');
  r = await post(t, 'estimate', { project: t.projectId, action: 'item-save', id: estimateId, revision: await rev(), item: JSON.stringify({ id: itemId, description: 'Paint', unit: 'SF', quantity: 1, labor_hours_per_unit: 2, trade_id: theirs }) });
  assert.equal(r.statusCode, 404, 'a trade of another workspace is not found');
  assert.equal(Number((await itemRow(itemId)).trade_id), zero, 'the refused link leaves the line on its own trade');
});

test('a user without money.view sees no rate on any trade read, and cannot save a rate or use a trade rate', async () => {
  const t = await H.tenant('trades-nomoney@example.com');
  const f = await seedRoofr(t);
  await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Roofer', rate: '52.25' });
  const id = await trade(t, 'Roofer');
  const started = await post(t, 'estimates', { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Hidden', kind: 'structure' });
  const estimateId = estimateIdFrom(started);
  const rev = revOf(estimateId);
  const r0 = await post(t, 'estimate', { project: t.projectId, action: 'item-save', id: estimateId, revision: await rev(), item: JSON.stringify({ description: 'Paint', unit: 'SF', quantity: 1, labor_hours_per_unit: 2, unit_labor_cents: 100, trade_id: id }) });
  assert.equal(r0.statusCode, 302, r0.body.slice(0, 300));
  const itemId = Number((await q('SELECT id FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [estimateId, t.workspaceId, t.projectId]))[0].id);

  const v = await H.withRole(t, 'nomoney-trades@example.com', ['jobs.view'], 'Nina No Money');
  for (const url of [`/field/trades?project=${t.projectId}`, `/field/trades?project=${t.projectId}&edit=${id}`, `/field/trades?project=${t.projectId}&ask=${id}`]) {
    const page = await v.b.get(url);
    assert.equal(page.statusCode, 200, url);
    assert.ok(!/52\.25|5225|\$\d/.test(page.body), `no rate or dollar amount on ${url}`);
    assert.ok(!page.body.includes('data-rate='), `no rate cell on ${url}`);
    assert.ok(!page.body.includes('name="rate"'), `no rate field on ${url}`);
  }
  const reader = (await createKey({ workspaceId: t.workspaceId, userId: v.userId, name: 'nomoney-read', scopes: ['read'] })).raw;
  for (const extra of ['', `&edit=${id}`, `&ask=${id}`]) {
    const res = await app.inject({ method: 'GET', url: `/api/v1/tools/field/trades?project=${t.projectId}${extra}`, headers: { authorization: `Bearer ${reader}` } });
    assert.equal(res.statusCode, 200, res.body.slice(0, 300));
    const body = JSON.parse(res.body);
    assert.ok(!res.body.includes('52.25') && !res.body.includes('5225'), `no rate in the JSON for ${extra || 'the list'}`);
    for (const row of [...(body.extra.trades || []), body.extra.edit, body.extra.ask].filter(Boolean)) assert.equal(row.hourly_rate_cents, null);
  }

  const money = await H.withRole(t, 'edit-only-trades@example.com', ['jobs.view', 'money.edit'], 'Eve Edit');
  const saveRate = await money.b.post(`/field/trades?project=${t.projectId}`, { action: 'save', id, name: 'Roofer', rate: '99' });
  assert.equal(saveRate.statusCode, 403, 'a rate save needs money.view as well as money.edit');
  has(saveRate.body, 'money.view');
  const saveName = await money.b.post(`/field/trades?project=${t.projectId}`, { action: 'save', id, name: 'Renamed', rate: '' });
  assert.equal(saveName.statusCode, 403);
  const row = (await q('SELECT name, hourly_rate_cents FROM field_trades WHERE id=?', [id]))[0];
  assert.equal(row.name, 'Roofer');
  assert.equal(Number(row.hourly_rate_cents), 5225);
  const useLabor = await money.b.post(`/field/estimate?project=${t.projectId}`, { project: t.projectId, action: 'use-labor', id: estimateId, revision: await rev(), item_id: itemId });
  assert.equal(useLabor.statusCode, 403, 'Use this needs money.view');
  assert.equal(dataOf(await itemRow(itemId)).unit_labor_cents, 100, 'the typed labor price is untouched');
});

// ---- round 2: bounds, page without money, money.view without money.edit, cross-scope writes, MCP ----

async function lineFor(t, f, tradeId, hours = 1.5, extra = {}) {
  const started = await post(t, 'estimates', { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Round2', kind: 'structure' });
  assert.equal(started.statusCode, 302, started.body.slice(0, 300));
  const estimateId = estimateIdFrom(started);
  const rev = revOf(estimateId);
  const r = await post(t, 'estimate', { project: t.projectId, action: 'item-save', id: estimateId, revision: await rev(), item: JSON.stringify({ description: 'Paint walls', unit: 'SF', quantity: 2, labor_hours_per_unit: hours, trade: 'Painter', trade_id: tradeId, ...extra }) });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const itemId = Number((await q('SELECT id FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [estimateId, t.workspaceId, t.projectId]))[0].id);
  return { estimateId, itemId, rev };
}

test('round 2: rates and hours are bounded on the server; a labor product over 2,000,000,000 cents is refused', async () => {
  const t = await H.tenant('trades-bounds@example.com');
  const f = await seedRoofr(t);
  for (const rate of ['10000.01', '-5', 'Infinity', 'NaN', '1e3']) {
    const r = await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Bound', rate });
    assert.equal(r.statusCode, 400, `rate ${rate} is refused`);
    assert.ok(r.body.length > 0);
  }
  for (const hourly_rate_cents of ['1000001', '-1', 'NaN', '1.5']) {
    const r = await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Bound', hourly_rate_cents });
    assert.equal(r.statusCode, 400, `cents ${hourly_rate_cents} is refused`);
  }
  assert.equal((await q('SELECT id FROM field_trades WHERE workspace_id=? AND project_id=?', [t.workspaceId, t.projectId])).length, 0, 'no refused rate was stored');
  let r = await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Max', rate: '10000' });
  assert.equal(r.statusCode, 302, r.body.slice(0, 300));
  const maxId = await trade(t, 'Max');
  assert.equal(Number((await q('SELECT hourly_rate_cents FROM field_trades WHERE id=?', [maxId]))[0].hourly_rate_cents), 1000000);

  const started = await post(t, 'estimates', { project: t.projectId, action: 'create', job_id: f.job.id, name: 'Bounds', kind: 'structure' });
  const estimateId = estimateIdFrom(started);
  const rev = revOf(estimateId);
  for (const hours of [10001, -1, 'Infinity', 'NaN']) {
    const x = await post(t, 'estimate', { project: t.projectId, action: 'item-save', id: estimateId, revision: await rev(), item: JSON.stringify({ description: 'Bad hours', unit: 'SF', quantity: 1, labor_hours_per_unit: hours }) });
    assert.equal(x.statusCode, 400, `hours ${hours} is refused`);
    has(x.body, 'from 0 to 10000');
  }
  const ok = await post(t, 'estimate', { project: t.projectId, action: 'item-save', id: estimateId, revision: await rev(), item: JSON.stringify({ description: 'Max hours', unit: 'SF', quantity: 1, labor_hours_per_unit: 10000, trade_id: maxId }) });
  assert.equal(ok.statusCode, 302, ok.body.slice(0, 300));
  const itemId = Number((await q('SELECT id FROM field_estimate_items WHERE estimate_id=? AND workspace_id=? AND project_id=?', [estimateId, t.workspaceId, t.projectId]))[0].id);
  r = await post(t, 'estimate', { project: t.projectId, action: 'use-labor', id: estimateId, revision: await rev(), item_id: itemId });
  assert.equal(r.statusCode, 400, '10000 hours at $10,000 is 10,000,000,000 cents, over the cap');
  has(r.body, 'too large to store');
  assert.equal(dataOf(await itemRow(itemId)).unit_labor_cents, 0, 'nothing was written');
});

test('round 2: the estimate page for a caller without money.view shows no rate, no labor offer and no Use this', async () => {
  const t = await H.tenant('trades-page-nomoney@example.com');
  const f = await seedRoofr(t);
  await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Painter', rate: '45.00' });
  const painter = await trade(t, 'Painter');
  const { estimateId } = await lineFor(t, f, painter, 1.5);
  const owner = await t.html(`/field/estimate?project=${t.projectId}&id=${estimateId}`);
  has(owner, '$67.50', 'Use this');
  // Positive control: the owner's line form carries the trade option. Only canEdit && !money-hidden callers get that form.
  const ownerForm = await t.html(`/field/estimate?project=${t.projectId}&id=${estimateId}&add_line=1`);
  has(ownerForm, `<option value="${painter}"`, 'Painter');
  const v = await H.withRole(t, 'page-nomoney@example.com', ['jobs.view'], 'Pat Page');
  const page = await v.b.get(`/field/estimate?project=${t.projectId}&id=${estimateId}&add_line=1`);
  assert.equal(page.statusCode, 200, page.body.slice(0, 300));
  assert.ok(!page.body.includes(`<option value="${painter}"`), 'no trade option reaches a caller without money.view');
  assert.ok(!page.body.includes('name="i_trade_id"'), 'no line form at all for a caller without money.view');
  for (const bad of ['4500', '45.00', '67.50', '$67', 'value="use-labor"', 'Use this', 'labor-offer', 'data-rate=']) {
    assert.ok(!page.body.includes(bad), `no ${bad} for a caller without money.view`);
  }
});

test('round 2: money.view without money.edit is refused on every write: trade save, delete, use-labor, line trade link', async () => {
  const t = await H.tenant('trades-mv-noedit@example.com');
  const f = await seedRoofr(t);
  await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Roofer', rate: '52.25' });
  const id = await trade(t, 'Roofer');
  const { estimateId, itemId, rev } = await lineFor(t, f, null, 1.5, { unit_labor_cents: 100 });
  const mv = await H.withRole(t, 'mv-noedit@example.com', ['jobs.view', 'money.view'], 'Mo View');
  let r = await mv.b.post(`/field/trades?project=${t.projectId}`, { action: 'save', name: 'Sneak', rate: '1' });
  assert.equal(r.statusCode, 403); has(r.body, 'money.edit');
  r = await mv.b.post(`/field/trades?project=${t.projectId}`, { action: 'save', id, name: 'Roofer', rate: '99' });
  assert.equal(r.statusCode, 403);
  r = await mv.b.post(`/field/trades?project=${t.projectId}`, { action: 'delete', id, confirm: '1' });
  assert.equal(r.statusCode, 403); has(r.body, 'money.edit');
  r = await mv.b.post(`/field/estimate?project=${t.projectId}`, { project: t.projectId, action: 'use-labor', id: estimateId, revision: await rev(), item_id: itemId });
  assert.equal(r.statusCode, 403); has(r.body, 'money.edit');
  r = await mv.b.post(`/field/estimate?project=${t.projectId}`, { project: t.projectId, action: 'item-save', id: estimateId, revision: await rev(), item: JSON.stringify({ id: itemId, description: 'Paint walls', unit: 'SF', quantity: 2, labor_hours_per_unit: 1.5, trade_id: id }) });
  assert.equal(r.statusCode, 403, 'a line trade link needs money.edit');
  const trow = (await q('SELECT name, hourly_rate_cents FROM field_trades WHERE id=?', [id]))[0];
  assert.equal(trow.name, 'Roofer'); assert.equal(Number(trow.hourly_rate_cents), 5225);
  const irow = await itemRow(itemId);
  assert.equal(irow.trade_id, null, 'the line did not take the trade link');
  assert.equal(dataOf(irow).unit_labor_cents, 100);
});

test('round 2: use-labor and trade delete against another project and another workspace are refused and change nothing', async () => {
  const t = await H.tenant('trades-scope-r2@example.com');
  const f = await seedRoofr(t);
  await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Roofer', rate: '60' });
  const id = await trade(t, 'Roofer');
  const { estimateId, itemId, rev } = await lineFor(t, f, id, 1);
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Scope two', `scope2-${Date.now()}.example`]);
  const otherProject = { ...t, projectId: p2.insertId };
  let r = await post(otherProject, 'estimate', { project: p2.insertId, action: 'use-labor', id: estimateId, revision: await rev(), item_id: itemId });
  assert.equal(r.statusCode, 404, 'use-labor from another project is not found');
  r = await post(otherProject, 'trades', { project: p2.insertId, action: 'delete', id, confirm: '1' });
  assert.equal(r.statusCode, 404, 'delete from another project is not found');
  assert.equal(dataOf(await itemRow(itemId)).unit_labor_cents, 0);
  assert.equal((await q('SELECT id FROM field_trades WHERE id=?', [id])).length, 1);

  const w2 = await H.tenant('trades-scope-r2-w2@example.com');
  r = await post(w2, 'estimate', { project: w2.projectId, action: 'use-labor', id: estimateId, revision: await rev(), item_id: itemId });
  assert.equal(r.statusCode, 404, 'use-labor from another workspace is not found');
  r = await post(w2, 'trades', { project: w2.projectId, action: 'delete', id, confirm: '1' });
  assert.equal(r.statusCode, 404, 'delete from another workspace is not found');
  assert.equal(dataOf(await itemRow(itemId)).unit_labor_cents, 0);
  assert.equal((await q('SELECT id FROM field_trades WHERE id=?', [id])).length, 1);
});

test('round 2: MCP write tools refuse a caller without money.view and a caller without money.edit', async () => {
  const t = await H.tenant('trades-mcp-r2@example.com');
  const f = await seedRoofr(t);
  await post(t, 'trades', { project: t.projectId, action: 'save', name: 'Roofer', rate: '52.25' });
  const id = await trade(t, 'Roofer');
  const { estimateId, itemId, rev } = await lineFor(t, f, id, 1.5, { unit_labor_cents: 100 });
  const noMoney = await H.withRole(t, 'mcp-nomoney@example.com', ['jobs.view', 'money.edit'], 'Mcp NoMoney');
  const noEdit = await H.withRole(t, 'mcp-noedit@example.com', ['jobs.view', 'money.view'], 'Mcp NoEdit');
  const keyFor = async (u) => (await createKey({ workspaceId: t.workspaceId, userId: u.userId, name: 'r2-write', scopes: ['read', 'write'] })).raw;
  const call = (key, tool, body) => app.inject({ method: 'POST', url: `/api/v1/tools/${tool}`, headers: { authorization: `Bearer ${key}` }, payload: { project: t.projectId, run: true, confirm: true, ...body } });
  // A caller with money.edit but no money.view may save a line trade link: the link is an id, not a rate, and money.edit
  // is the rule for every estimate line write. The refused link for money.view without money.edit is covered in the round-2 test above.
  for (const [label, u] of [['without money.view', noMoney], ['without money.edit', noEdit]]) {
    const key = await keyFor(u);
    let res = await call(key, 'field/trades', { action: 'save', params: { id, name: 'Hijack', rate: '1' } });
    assert.equal(res.statusCode, 403, `trade save ${label}: ${res.body.slice(0, 200)}`);
    res = await call(key, 'field/trades', { action: 'delete', params: { id, confirm: '1' } });
    assert.equal(res.statusCode, 403, `trade delete ${label}`);
    res = await call(key, 'field/estimate', { action: 'use-labor', params: { id: estimateId, revision: await rev(), item_id: itemId } });
    assert.equal(res.statusCode, 403, `use-labor ${label}`);
    if (label === 'without money.edit') {
      res = await call(key, 'field/estimate', { action: 'item-save', params: { id: estimateId, revision: await rev(), item: JSON.stringify({ id: itemId, description: 'Paint walls', unit: 'SF', quantity: 2, labor_hours_per_unit: 1.5, trade_id: null }) } });
      assert.equal(res.statusCode, 403, `line trade link ${label}`);
    }
  }
  const trow = (await q('SELECT name, hourly_rate_cents FROM field_trades WHERE id=?', [id]))[0];
  assert.equal(trow.name, 'Roofer'); assert.equal(Number(trow.hourly_rate_cents), 5225);
  assert.equal(dataOf(await itemRow(itemId)).unit_labor_cents, 100);
});
