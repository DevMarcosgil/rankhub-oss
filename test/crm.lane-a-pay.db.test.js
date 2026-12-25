// test/crm.lane-a-pay.db.test.js - GHL parity lane A (2026-11-13), database: optional estimate items (D-A1-148), the service fee
// (GHL-170) and the redirect after paying (D-A1-147). Every flag defaults off. Run alone:
// TEST_DATABASE_URL=.../rankhub_test_lane_a node --test test/crm.lane-a-pay.db.test.js. Names and prices are fixtures; nothing is sent or charged.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser, docPath } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const team = await import('../src/field/team.js');
const { config } = await import('../src/config.js');

const FLAGS = ['estimateOptionalItems', 'invoiceServiceFee', 'payRedirect'];
const setFlags = (on) => { for (const f of FLAGS) config.crm[f] = on; };
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { setFlags(false); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); setFlags(false); });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (extra = '') => `/crm/payments?format=json&project=${projectId}${extra}`;
  const act = (payload) => b.post(url(), payload);
  const must = async (payload) => { const r = await act(payload); assert.equal(r.statusCode, 200, `${payload.action}: ${r.body.slice(0, 400)}`); return r.json().result; };
  const page = async (extra = '') => { const r = await b.get(url(extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  return { b, act, must, page, userId, workspaceId, projectId, scope: { workspaceId, projectId, userId } };
}
async function tenant(tag) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `${tag}@example.com`, password: 'longenough123', workspaceName: `WS ${tag}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `${tag}.example`]);
  const t = client(userId, workspaceId, p.insertId);
  t.contact = await crm.createContactTx(t.scope, { name: 'Hank Homeowner', email: `hank-${tag}@example.com` });
  return t;
}
async function member(t, email, permissions) {
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, email, 'Mia Member', hashPassword('longenough123'), 'member']);
  const role = await team.createRole(t.scope, { name: `Role ${email}`, permissions });
  await team.setUserRole(t.scope, { user_id: Number(r.insertId), role_id: role.id });
  return client(Number(r.insertId), t.workspaceId, t.projectId);
}
// A draft estimate: a $8,000.00 roof and two upgrades of $1,200.00 and $450.00, no tax (fixture prices).
async function estimate(t) {
  const d = await pay.createDocument(t.scope, { kind: 'estimate', contact_id: t.contact.id, title: 'Reroof', tax_rate: '0' });
  await pay.addLine(t.scope, { document_id: d.id, description: 'Tear off and reroof', quantity: '1', unit_price: '8000.00', taxable: '0' });
  await pay.addLine(t.scope, { document_id: d.id, description: 'Gutter guards', quantity: '1', unit_price: '1200.00', taxable: '0' });
  await pay.addLine(t.scope, { document_id: d.id, description: 'Ridge vent', quantity: '1', unit_price: '450.00', taxable: '0' });
  const lines = await q('SELECT id, description FROM crm_document_lines WHERE document_id=? ORDER BY position, id', [d.id]);
  return { id: Number(d.id), lines: Object.fromEntries(lines.map((l) => [l.description, Number(l.id)])) };
}
const total = async (id) => Number((await one('SELECT total_cents FROM crm_documents WHERE id=?', [id])).total_cents);

// ---------- D-A1-148 optional items ----------
test('D-A1-148: flag off, the action and the public address do not exist and totals are as before', async () => {
  const t = await tenant('opt-off');
  const e = await estimate(t);
  assert.equal(await total(e.id), 965000);
  const r = await t.act({ action: 'set-line-optional', document_id: e.id, line_id: e.lines['Gutter guards'], optional: '1' });
  assert.equal(r.statusCode, 404);
  await pay.finalize(t.scope, { document_id: e.id });
  const path = await docPath(e.id);
  const browser = createBrowser(app);
  assert.equal((await browser.post(`${path}/options`, { option_1: '1' })).statusCode, 302, 'flag off: not a public address, as before (sign-in)');
  const page = await browser.get(path);
  assert.equal(page.statusCode, 200);
  assert.doesNotMatch(page.body, /Optional items/);
  assert.equal((await t.page(`&doc=${e.id}`)).extra.w64d, undefined, 'no page data while every lane A flag is off');
});

test('D-A1-148: staff mark lines optional, the customer ticks one, the total follows and the invoice carries only what was chosen', async () => {
  setFlags(true);
  const t = await tenant('opt-on');
  const e = await estimate(t);
  await t.must({ action: 'set-line-optional', document_id: e.id, line_id: e.lines['Gutter guards'], optional: '1' });
  await t.must({ action: 'set-line-optional', document_id: e.id, line_id: e.lines['Ridge vent'], optional: '1', selected: '1' });
  assert.equal(await total(e.id), 845000, 'gutter guards left out to start, ridge vent ticked to start');
  await pay.finalize(t.scope, { document_id: e.id });
  const path = await docPath(e.id);
  const browser = createBrowser(app);
  const page = await browser.get(path);
  assert.match(page.body, /Optional items/);
  assert.match(page.body, new RegExp(`name="option_${e.lines['Gutter guards']}"`));
  // the customer wants the gutter guards and not the ridge vent
  const r = await browser.post(`${path}/options`, { [`option_${e.lines['Gutter guards']}`]: '1' });
  assert.equal(r.statusCode, 200, r.body.slice(0, 300));
  assert.deepEqual(r.json(), { id: e.id, chosen: 1, of: 2, total_cents: 920000 });
  assert.equal(await total(e.id), 920000);
  const act = await one("SELECT detail FROM crm_activity WHERE action='estimate.options_chosen' AND entity_id=?", [e.id]);
  assert.match(act.detail, /chose 1 of 2/);
  // the page's own form (urlencoded) answers with the estimate page again
  const form = await browser.request({ method: 'POST', url: `${path}/options`, payload: `option_${e.lines['Gutter guards']}=1`, headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(form.statusCode, 303);
  assert.equal(form.headers.location, path);
  // another estimate's line id is ignored (only this estimate's optional lines change)
  await browser.post(`${path}/options`, { option_999999: '1', [`option_${e.lines['Gutter guards']}`]: '1' });
  assert.equal(await total(e.id), 920000);
  // accept, then the choice is frozen
  await browser.post(path, { answer: 'accepted' });
  const late = await browser.post(`${path}/options`, { [`option_${e.lines['Ridge vent']}`]: '1' }, { accept: 'application/json' });
  assert.equal(late.statusCode, 409);
  const inv = await pay.convertEstimate(t.scope, { document_id: e.id });
  const lines = await q('SELECT description FROM crm_document_lines WHERE document_id=? ORDER BY position, id', [inv.id]);
  assert.deepEqual(lines.map((l) => l.description), ['Tear off and reroof', 'Gutter guards']);
  assert.equal(await total(inv.id), 920000);
});

test('D-A1-148: only a draft estimate changes optional lines; a member without money.edit is refused', async () => {
  setFlags(true);
  const t = await tenant('opt-rules');
  const e = await estimate(t);
  const viewer = await member(t, 'viewer-opt@example.com', ['jobs.view', 'money.view']);
  assert.equal((await viewer.act({ action: 'set-line-optional', document_id: e.id, line_id: e.lines['Gutter guards'], optional: '1' })).statusCode, 403);
  const inv = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: t.contact.id, title: 'Repair' });
  await pay.addLine(t.scope, { document_id: inv.id, description: 'Patch', quantity: '1', unit_price: '300.00' });
  const line = await one('SELECT id FROM crm_document_lines WHERE document_id=?', [inv.id]);
  assert.equal((await t.act({ action: 'set-line-optional', document_id: inv.id, line_id: line.id, optional: '1' })).statusCode, 400);
  await pay.finalize(t.scope, { document_id: e.id });
  assert.equal((await t.act({ action: 'set-line-optional', document_id: e.id, line_id: e.lines['Gutter guards'], optional: '1' })).statusCode, 409);
});

test('D-A1-148: another workspace cannot touch the estimate', async () => {
  setFlags(true);
  const a = await tenant('opt-a');
  const b = await tenant('opt-b');
  const e = await estimate(a);
  const r = await b.act({ action: 'set-line-optional', document_id: e.id, line_id: e.lines['Gutter guards'], optional: '1' });
  assert.equal(r.statusCode, 404);
  assert.equal(Number((await one('SELECT is_optional FROM crm_document_lines WHERE id=?', [e.lines['Gutter guards']])).is_optional), 0);
});

// ---------- GHL-170 service fee ----------
test('GHL-170: flag off, the fee actions do not exist', async () => {
  const t = await tenant('fee-off');
  assert.equal((await t.act({ action: 'save-fee-rule', fee_percent: '3' })).statusCode, 404);
  const e = await estimate(t);
  assert.equal((await t.act({ action: 'apply-service-fee', document_id: e.id })).statusCode, 404);
});

test('GHL-170: no fee until the owner sets one; the fee line is worked out from the other lines and replaced on a second press', async () => {
  setFlags(true);
  const t = await tenant('fee-on');
  const inv = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: t.contact.id, title: 'Repair', tax_rate: '6' });
  await pay.addLine(t.scope, { document_id: inv.id, description: 'Leak repair', quantity: '1', unit_price: '1000.00', taxable: '1' });
  const none = await t.act({ action: 'apply-service-fee', document_id: inv.id });
  assert.equal(none.statusCode, 400, 'no rule set: nothing is invented');
  const member1 = await member(t, 'fee-member@example.com', ['jobs.view', 'money.view', 'money.edit']);
  assert.equal((await member1.act({ action: 'save-fee-rule', fee_label: 'Card fee', fee_percent: '3' })).statusCode, 403, 'the rule is owner/admin');
  await t.must({ action: 'save-fee-rule', fee_label: 'Card fee', fee_percent: '3', fee_fixed: '0.30' });
  const r = await t.must({ action: 'apply-service-fee', document_id: inv.id });
  // 3% of $1,000.00 + $0.30 = $30.30, not taxed; tax 6% of $1,000.00 = $60.00; total $1,090.30
  assert.equal(r.fee_cents, 3030);
  assert.equal(await total(inv.id), 109030);
  await pay.addLine(t.scope, { document_id: inv.id, description: 'Flashing', quantity: '1', unit_price: '500.00', taxable: '1' });
  const again = await t.must({ action: 'apply-service-fee', document_id: inv.id });
  assert.equal(again.fee_cents, 4530, '3% of $1,500.00 + $0.30');
  const fees = await q('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=? AND is_fee=1', [inv.id]);
  assert.equal(Number(fees[0].n), 1, 'one fee line, replaced');
  await t.must({ action: 'remove-service-fee', document_id: inv.id });
  assert.equal(await total(inv.id), 159000);
  await t.must({ action: 'save-fee-rule', fee_label: '', fee_percent: '', fee_fixed: '' });
  const st = await one('SELECT fee_percent_bp, fee_fixed_cents FROM crm_payment_settings WHERE project_id=?', [t.projectId]);
  assert.equal(st.fee_percent_bp, null);
  assert.equal(st.fee_fixed_cents, null);
});

test('GHL-170: an issued invoice keeps its lines; another workspace cannot add a fee', async () => {
  setFlags(true);
  const a = await tenant('fee-a');
  const b = await tenant('fee-b');
  await a.must({ action: 'save-fee-rule', fee_fixed: '25' });
  await b.must({ action: 'save-fee-rule', fee_fixed: '25' });
  const inv = await pay.createDocument(a.scope, { kind: 'invoice', contact_id: a.contact.id, title: 'Repair', due_date: '2026-12-31' });
  await pay.addLine(a.scope, { document_id: inv.id, description: 'Patch', quantity: '1', unit_price: '300.00' });
  assert.equal((await b.act({ action: 'apply-service-fee', document_id: inv.id })).statusCode, 404);
  await pay.finalize(a.scope, { document_id: inv.id });
  assert.equal((await a.act({ action: 'apply-service-fee', document_id: inv.id })).statusCode, 409);
});

// ---------- D-A1-147 redirect after paying ----------
test('D-A1-147: flag off, coming back from paying shows the invoice; flag on with an address, the customer goes there', async () => {
  const t = await tenant('redir');
  const inv = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: t.contact.id, title: 'Repair', due_date: '2026-12-31' });
  await pay.addLine(t.scope, { document_id: inv.id, description: 'Patch', quantity: '1', unit_price: '300.00' });
  await pay.finalize(t.scope, { document_id: inv.id });
  const path = await docPath(inv.id);
  const browser = createBrowser(app);
  assert.equal((await t.act({ action: 'save-pay-redirect', pay_redirect_url: 'https://example.com/thanks' })).statusCode, 404, 'flag off');
  assert.equal((await browser.get(`${path}?paid=1`)).statusCode, 200);
  setFlags(true);
  assert.equal((await browser.get(`${path}?paid=1`)).statusCode, 200, 'no address yet');
  assert.equal((await t.act({ action: 'save-pay-redirect', pay_redirect_url: 'javascript:alert(1)' })).statusCode, 400);
  const member1 = await member(t, 'redir-member@example.com', ['jobs.view', 'money.view', 'money.edit']);
  assert.equal((await member1.act({ action: 'save-pay-redirect', pay_redirect_url: 'https://example.com/x' })).statusCode, 403);
  await t.must({ action: 'save-pay-redirect', pay_redirect_url: 'https://example.com/thanks' });
  const back = await browser.get(`${path}?paid=1`);
  assert.equal(back.statusCode, 303);
  assert.equal(back.headers.location, 'https://example.com/thanks');
  assert.equal((await browser.get(path)).statusCode, 200, 'only the return from paying moves on');
});

// ---------- review fixes (PR 496) ----------
test('review: a percent fee and optional items never share an estimate (the fee would go stale when the customer unticks)', async () => {
  setFlags(true);
  const t = await tenant('fee-opt');
  const e = await estimate(t);
  await t.must({ action: 'save-fee-rule', fee_label: 'Card fee', fee_percent: '3' });
  await t.must({ action: 'set-line-optional', document_id: e.id, line_id: e.lines['Gutter guards'], optional: '1', selected: '1' });
  const refused = await t.act({ action: 'apply-service-fee', document_id: e.id });
  assert.equal(refused.statusCode, 409, 'percent fee with an optional line is refused');
  await t.must({ action: 'set-line-optional', document_id: e.id, line_id: e.lines['Gutter guards'], optional: '0' });
  const ok1 = await t.must({ action: 'apply-service-fee', document_id: e.id });
  assert.equal(ok1.fee_cents, 28950, '3% of $9,650.00');
  const back = await t.act({ action: 'set-line-optional', document_id: e.id, line_id: e.lines['Gutter guards'], optional: '1' });
  assert.equal(back.statusCode, 409, 'a percent fee line already there: no optional line');
  // a fixed fee does not depend on the total, so it may share the estimate with optional lines
  await t.must({ action: 'remove-service-fee', document_id: e.id });
  await t.must({ action: 'save-fee-rule', fee_label: 'Card fee', fee_fixed: '5.00' });
  await t.must({ action: 'set-line-optional', document_id: e.id, line_id: e.lines['Gutter guards'], optional: '1', selected: '1' });
  assert.equal((await t.must({ action: 'apply-service-fee', document_id: e.id })).fee_cents, 500);
});

test('review: a service fee is refused while an adjusted subtotal is set (it would print but not charge)', async () => {
  setFlags(true);
  const t = await tenant('fee-adj');
  await t.must({ action: 'save-fee-rule', fee_label: 'Card fee', fee_percent: '3' });
  const inv = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: t.contact.id, title: 'Repair', tax_rate: '0' });
  await pay.addLine(t.scope, { document_id: inv.id, description: 'Leak repair', quantity: '1', unit_price: '1000.00', taxable: '0' });
  const il = await import('../src/crm/invoice-lines.js');
  await il.setAdjustedTotal(t.scope, { document_id: inv.id, adjusted_subtotal: '950.00' });
  assert.equal((await t.act({ action: 'apply-service-fee', document_id: inv.id })).statusCode, 409);
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=? AND is_fee=1', [inv.id])).n), 0);
  await il.setAdjustedTotal(t.scope, { document_id: inv.id, adjusted_subtotal: '' });
  assert.equal((await t.must({ action: 'apply-service-fee', document_id: inv.id })).fee_cents, 3000);
});

test('review round 2: an adjusted subtotal is refused while a fee line exists (fee first, then adjust)', async () => {
  setFlags(true);
  const t = await tenant('adj-after-fee');
  await t.must({ action: 'save-fee-rule', fee_label: 'Card fee', fee_percent: '3' });
  const inv = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: t.contact.id, title: 'Repair', tax_rate: '0' });
  await pay.addLine(t.scope, { document_id: inv.id, description: 'Leak repair', quantity: '1', unit_price: '1000.00', taxable: '0' });
  assert.equal((await t.must({ action: 'apply-service-fee', document_id: inv.id })).fee_cents, 3000);
  const il = await import('../src/crm/invoice-lines.js');
  await assert.rejects(il.setAdjustedTotal(t.scope, { document_id: inv.id, adjusted_subtotal: '950.00' }), (e) => e.status === 409 || /service fee/.test(e.message));
  assert.equal((await one('SELECT adjusted_subtotal_cents FROM crm_documents WHERE id=?', [inv.id])).adjusted_subtotal_cents, null);
  assert.equal(await total(inv.id), 103000);
  await t.must({ action: 'remove-service-fee', document_id: inv.id });
  await il.setAdjustedTotal(t.scope, { document_id: inv.id, adjusted_subtotal: '950.00' });
  assert.equal(await total(inv.id), 95000);
});

test('review round 2: copying an invoice to an estimate keeps the fee line a fee, so Add service fee replaces it', async () => {
  setFlags(true);
  const t = await tenant('inv-to-est');
  await t.must({ action: 'save-fee-rule', fee_label: 'Card fee', fee_percent: '3' });
  const inv = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: t.contact.id, title: 'Repair', tax_rate: '0' });
  await pay.addLine(t.scope, { document_id: inv.id, description: 'Repair', quantity: '1', unit_price: '1000.00', taxable: '0' });
  await t.must({ action: 'apply-service-fee', document_id: inv.id });
  const est = await pay.convertInvoice(t.scope, { document_id: inv.id });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=? AND is_fee=1', [est.id])).n), 1);
  assert.equal((await t.must({ action: 'apply-service-fee', document_id: est.id })).fee_cents, 3000, 'no fee on the fee');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=? AND is_fee=1', [est.id])).n), 1);
  assert.equal(await total(est.id), 103000);
});

test('review round 2: a recurring invoice copies the fee line as a fee', async () => {
  setFlags(true);
  const t = await tenant('recur-fee');
  await t.must({ action: 'save-fee-rule', fee_label: 'Card fee', fee_percent: '3' });
  const inv = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: t.contact.id, title: 'Plan', tax_rate: '0' });
  await pay.addLine(t.scope, { document_id: inv.id, description: 'Care plan', quantity: '1', unit_price: '1000.00', taxable: '0' });
  await t.must({ action: 'apply-service-fee', document_id: inv.id });
  const sched = await import('../src/crm/recurring-invoices.js');
  const today = new Date().toISOString().slice(0, 10);
  const s = await sched.createSchedule(t.scope, { template_document_id: inv.id, interval_unit: 'month', interval_count: 1, start_on: today, name: 'Plan' });
  const made = await sched.runSchedule(t.scope, s.id, { today });
  const id = Array.isArray(made) ? made[0] : made.made?.[0] ?? made;
  assert.ok(id, 'a draft was made');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=? AND is_fee=1', [id])).n), 1);
  assert.equal((await t.must({ action: 'apply-service-fee', document_id: id })).fee_cents, 3000, 'no fee on the fee');
  assert.equal(await total(id), 103000);
});

test('review: a copy of an estimate leaves out the declined optional line and the fee line', async () => {
  setFlags(true);
  const t = await tenant('copy-est');
  const e = await estimate(t);
  await t.must({ action: 'save-fee-rule', fee_label: 'Card fee', fee_fixed: '5.00' });
  await t.must({ action: 'set-line-optional', document_id: e.id, line_id: e.lines['Gutter guards'], optional: '1' }); // left out
  await t.must({ action: 'apply-service-fee', document_id: e.id });
  const copy = await pay.createDocument(t.scope, { kind: 'estimate', contact_id: t.contact.id, title: 'Again', tax_rate: '0', from_document_id: e.id });
  const lines = await q('SELECT description, is_fee FROM crm_document_lines WHERE document_id=? ORDER BY position, id', [copy.id]);
  assert.deepEqual(lines.map((l) => l.description), ['Tear off and reroof', 'Ridge vent']);
  assert.equal(await total(copy.id), 845000);
});

test('review: Accept carries the optional boxes the customer ticked but did not save', async () => {
  setFlags(true);
  const t = await tenant('accept-ticks');
  const e = await estimate(t);
  await t.must({ action: 'set-line-optional', document_id: e.id, line_id: e.lines['Gutter guards'], optional: '1' });
  await pay.finalize(t.scope, { document_id: e.id });
  const path = await docPath(e.id);
  const browser = createBrowser(app);
  const page = await browser.get(path);
  assert.match(page.body, /id="doc-accept"/);
  assert.match(page.body, new RegExp(`form="doc-accept" name="option_${e.lines['Gutter guards']}"`));
  assert.match(page.body, /name="options_present" value="1"/);
  const r = await browser.post(path, { answer: 'accepted', options_present: '1', [`option_${e.lines['Gutter guards']}`]: '1' }, { accept: 'application/json' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(await total(e.id), 920000 + 45000, 'the ticked gutter guards are counted');
  assert.equal((await one('SELECT status FROM crm_documents WHERE id=?', [e.id])).status, 'accepted');
  const inv = await pay.convertEstimate(t.scope, { document_id: e.id });
  assert.equal(await total(inv.id), 965000 + 0);
});
