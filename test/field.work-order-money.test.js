// test/field.work-order-money.test.js — work order costs need money.view. A role with jobs.view / jobs.edit but no
// money.view gets no unit cost or total in the page JSON, the page HTML or the staff PDF, cannot save or import items
// (money.edit); a money.view role and the owner see them as before.
// The public crew link follows show_costs by design and is not touched. Fixture names are fake.
// Run alone: node --test --test-concurrency=1 test/field.work-order-money.test.js
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.FILE_STORAGE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'rankhub-wo-money-'));
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';
import { seedRoofr } from './field.roofr3.fixture.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const wo = await import('../src/field/work-orders.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const COST = 48765; // $487.65 a square, 10 squares: $4,876.50 (487650 cents)
const SEEN = /48765|487\.65|4,876\.50/;
function who(base, userId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, base.workspaceId)}` });
  const json = async (extra = '') => { const r = await b.get(`/field/work-orders?format=json&project=${base.projectId}${extra}`); assert.equal(r.statusCode, 200, r.body); return r; };
  const act = (action, payload) => b.post(`/field/work-orders?format=json&project=${base.projectId}`, { action, ...payload });
  return { b, json, act, userId };
}
async function setup() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'owner-m@example.com', password: 'longenough123', workspaceName: 'WS money' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'owner-m.example']);
  const base = { workspaceId, projectId: p.insertId, userId, scope: { workspaceId, projectId: p.insertId, userId } };
  const ob = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  base.must = async (tool, payload) => { const r = await ob.post(`/field/${tool}?format=json&project=${base.projectId}`, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  const f = await seedRoofr(base);
  const made = await wo.createWorkOrder(base.scope, { job_id: f.job.id, title: 'Shingle tear-off', show_costs: '1' });
  const id = Number(made.id);
  await wo.setItems(base.scope, { work_order_id: id, items: [{ type: 'material', name: 'Architectural shingles', unit: 'sq', unit_cost_cents: COST, qty: 10 }] });
  const mk = async (name, permissions) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, role, email_verified_at) VALUES (?,?,?,?,NOW())', [workspaceId, `${name}@example.com`, hashPassword('longenough123'), 'member']);
    const role = await team.createRole(base.scope, { name: `Role ${name}`, permissions });
    await team.setUserRole(base.scope, { user_id: r.insertId, role_id: role.id });
    return who(base, r.insertId);
  };
  return { base, id, owner: who(base, userId), noMoney: await mk('nomoney', ['jobs.view', 'jobs.edit']), viewOnly: await mk('viewonly', ['jobs.view']), money: await mk('money', ['jobs.view', 'jobs.edit', 'money.view', 'money.edit']) };
}

test('JSON: a role without money.view gets no cost value anywhere; money.view and the owner still do', async () => {
  const { id, owner, noMoney, viewOnly, money } = await setup();
  for (const u of [noMoney, viewOnly]) {
    for (const extra of [`&wo=${id}`, '']) {
      const r = await u.json(extra);
      assert.doesNotMatch(r.body, SEEN, `costs leaked (${extra || 'list'})`);
    }
    const vm = (await u.json(`&wo=${id}`)).json();
    assert.equal(vm.extra.can_money, false);
    assert.equal(vm.extra.wo.total_cents, null);
    assert.equal(vm.extra.item_totals.total_cents, null);
    assert.ok(vm.extra.items.length >= 1 && vm.extra.items.every(i => i.unit_cost_cents === null && i.total_cents === null));
    assert.ok(vm.extra.rows.every(r => r.total_cents === null));
    assert.ok(vm.tables[0].rows.every(r => r.total_cents === null));
  }
  for (const u of [money, owner]) {
    const vm = (await u.json(`&wo=${id}`)).json();
    assert.equal(vm.extra.can_money, true);
    assert.equal(vm.extra.wo.total_cents, COST * 10);
    assert.equal(vm.extra.items[0].unit_cost_cents, COST);
    assert.equal(vm.extra.item_totals.total_cents, COST * 10);
    assert.equal(vm.extra.rows[0].total_cents, COST * 10);
  }
});

test('HTML: the page shows no cost columns, total or unit-cost inputs to a role without money.view', async () => {
  const { id, base, owner, noMoney, money } = await setup();
  await wo.updateWorkOrder(base.scope, { work_order_id: id, instructions: 'Protect the planting beds.', materials_note: 'Bring one roll of underlayment.' });
  const page = (u, lang = 'en') => u.b.get(`/field/work-orders?project=${base.projectId}&wo=${id}&lang=${lang}`);
  const lim = await page(noMoney); assert.equal(lim.statusCode, 200, lim.body);
  assert.doesNotMatch(lim.body, SEEN);
  assert.doesNotMatch(lim.body, /Unit cost/);
  assert.doesNotMatch(lim.body, /name="item_unit_cost"/);
  assert.match(lim.body, /Architectural shingles/, 'the item name still shows');
  assert.match(lim.body, /Shingle tear-off/);
  assert.match(lim.body, /Protect the planting beds\./);
  const fallback = await page(noMoney, 'es');
  assert.equal(fallback.statusCode, 200, fallback.body);
  assert.match(fallback.body, /Shingle tear-off/, 'uncached Spanish copy keeps the English source');
  assert.match(fallback.body, /Machine-translated/);
  assert.doesNotMatch(fallback.body, SEEN);
  for (const u of [money, owner]) {
    const r = await page(u);
    assert.equal(r.statusCode, 200, r.body);
    assert.match(r.body, /4,876\.50/); assert.match(r.body, /Unit cost/); assert.match(r.body, /name="item_unit_cost"/);
  }
  for (const [source, translated] of [
    ['Shingle tear-off', 'Retiro & revisión'],
    ['Protect the planting beds.', 'Protege <b>el jardín</b>'],
    ['Bring one roll of underlayment.', 'Lleva un rollo de base.'],
  ]) {
    await q("INSERT INTO field_ai_translations (workspace_id, project_id, source_kind, source_id, lang, source_text, body, created_by) VALUES (?,?,'work_order',?,'es',?,?,?)", [base.workspaceId, base.projectId, id, source, translated, base.userId]);
  }
  for (const u of [noMoney, money, owner]) {
    const translated = await page(u, 'es');
    assert.equal(translated.statusCode, 200, translated.body);
    assert.match(translated.body, /<h3 lang="es">#\d+ Retiro &amp; revisión/);
    assert.match(translated.body, /<p class="r11-wo-text" lang="es">Protege &lt;b&gt;el jardín&lt;\/b&gt;<\/p>/);
    assert.match(translated.body, /<p class="r11-wo-text" lang="es">Lleva un rollo de base\.<\/p>/);
    assert.match(translated.body, /Machine-translated/);
    assert.doesNotMatch(translated.body, /value="translate-wo"/, 'the cached copy remains complete');
    if (u === noMoney) {
      assert.doesNotMatch(translated.body, SEEN);
      assert.doesNotMatch(translated.body, /Unit cost|name="item_unit_cost"/);
    } else {
      assert.match(translated.body, /4,876\.50/);
      assert.match(translated.body, /Unit cost/);
      assert.match(translated.body, /name="item_unit_cost"/);
    }
  }
});

test('staff PDF: no costs for a role without money.view (same file as show_costs off); with money.view it is the costed copy', async () => {
  const { id, base, owner, noMoney, money } = await setup();
  const pdf = async u => { const r = await u.b.get(`/field/work-order/${id}/work-order.pdf?project=${base.projectId}`); assert.equal(r.statusCode, 200, r.body); return r.rawPayload; };
  const costed = await pdf(owner); const moneyPdf = await pdf(money); const limited = await pdf(noMoney);
  assert.ok(costed.length > 0 && moneyPdf.length === costed.length, 'money.view gets the costed copy');
  await q('UPDATE field_work_orders SET show_costs=0 WHERE id=?', [id]);
  const plain = await pdf(owner);
  assert.notEqual(costed.length, plain.length, 'the costed copy differs from the plain one');
  assert.equal(limited.length, plain.length, 'no-money copy = costs-off copy');
});

test('items: save and import need money.edit; a role without it cannot overwrite the stored costs', async () => {
  const { id, owner, noMoney, viewOnly, money } = await setup();
  const rev = async () => String(Number((await one('SELECT revision FROM field_work_orders WHERE id=?', [id])).revision));
  const form = async (name, cost, qty) => ({ work_order_id: String(id), revision: await rev(), item_type: ['labor'], item_name: [name], item_details: [''], item_unit: ['hr'], item_unit_cost: [cost], item_qty: [qty] });
  for (const u of [noMoney, viewOnly]) {
    const r = await u.act('save-wo-items', await form('Overwritten', '1.00', '1'));
    assert.equal(r.statusCode, 403, r.body);
    assert.doesNotMatch(r.body, SEEN);
    const imp = await u.act('import-wo-items', { work_order_id: String(id), from: 'order', source_id: '1', revision: await rev() });
    assert.equal(imp.statusCode, 403, imp.body);
  }
  const rows = await q('SELECT name, unit_cost_cents, total_cents FROM field_work_order_items WHERE work_order_id=?', [id]);
  assert.deepEqual(rows.map(r => [r.name, Number(r.unit_cost_cents), Number(r.total_cents)]), [['Architectural shingles', COST, COST * 10]], 'stored costs untouched');
  const ok1 = await money.act('save-wo-items', await form('Ridge cap', '2.50', '4'));
  assert.equal(ok1.statusCode, 200, ok1.body);
  const ok2 = await owner.act('save-wo-items', await form('Felt', '3.00', '2'));
  assert.equal(ok2.statusCode, 200, ok2.body);
  assert.equal(Number((await one('SELECT total_cents FROM field_work_orders WHERE id=?', [id])).total_cents), 600);
});
