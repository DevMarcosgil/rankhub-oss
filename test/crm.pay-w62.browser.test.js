// test/crm.pay-w62.browser.test.js - GHL parity W6.2 in a real Chrome: the bulk bar on the product list, the Gift cards tab with its sales
// numbers, the gift card code field on the public order form, and all three at phone width with no sideways scroll. Nothing is charged or sent.
// Needs MariaDB and Chrome; skips without Chrome.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const pay = await import('../src/crm/payments.js');
const gifts = await import('../src/crm/gift-cards.js');
const links = await import('../src/crm/pay-links.js');
const online = await import('../src/crm/online-pay.js');
const proc = await import('../src/crm/processor/index.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { proc.useProcessorForTests(null); await closePool(); });
beforeEach(async () => { proc.useProcessorForTests(null); await resetTables(); });
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot({ width = 1280, mobile = false } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w62@example.com', password: 'longenough123', workspaceName: 'W62 Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w62.example.com']);
  const projectId = Number(p.insertId); const scope = { workspaceId, projectId, userId, role: 'owner' };
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: mobile ? 2 : 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  const done = async () => { await phone.close(); config.appUrl = was; await app.close(); };
  return { app, base, phone, projectId, workspaceId, scope, done };
}
const noSideways = async (phone) => { const m = await phone.evaluate('({ sw: document.documentElement.scrollWidth, iw: innerWidth })'); assert.ok(m.sw <= m.iw + 1, `sideways scroll: ${m.sw} > ${m.iw}`); };

test('product list: tick two products, pick Archive, press the button, and they are archived; cost and margin show', { skip }, async () => {
  const t = await boot();
  try {
    const a = await pay.saveProduct(t.scope, { name: 'Alpha', price: '40.00', cost: '25.00' });
    const b = await pay.saveProduct(t.scope, { name: 'Bravo', price: '10.00' });
    await pay.saveProduct(t.scope, { name: 'Charlie', price: '10.00' });
    await t.phone.open(`${t.base}/crm/payments?project=${t.projectId}&tab=products`);
    assert.match(await t.phone.evaluate('document.body.innerText'), /37\.50%/, 'the margin of Alpha');
    const ticked = await t.phone.evaluate(`(() => { const boxes = [...document.querySelectorAll('input[name=product_ids][form=bulk-products]')]; boxes.filter((x) => ['${a.id}', '${b.id}'].includes(x.value)).forEach((x) => { x.checked = true; }); document.querySelector('#bulk-products select[name=bulk]').value = 'archive'; return boxes.length; })()`);
    assert.equal(ticked, 3);
    await t.phone.evaluate(`document.querySelector('#bulk-products button[type=submit]').click()`);
    let n = 0; for (let i = 0; i < 40 && n !== 2; i++) { await sleep(150); n = Number((await one('SELECT COUNT(*) n FROM crm_products WHERE project_id=? AND archived_at IS NOT NULL', [t.projectId])).n); }
    assert.equal(n, 2, 'exactly the two ticked products');
  } finally { await t.done(); }
});

test('gift cards tab shows the sales numbers and the codes to an owner, and fits a phone screen', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    const card = await gifts.issueGiftCard(t.scope, { amount: '25.00' });
    await gifts.issueGiftCard(t.scope, { amount: '25.00' });
    await t.phone.open(`${t.base}/crm/payments?project=${t.projectId}&tab=giftcards`);
    const text = await t.phone.evaluate('document.body.innerText');
    assert.match(text, /Gift card sales/); assert.match(text, /Most issued amounts/); assert.ok(text.includes(card.code));
    await noSideways(t.phone);
    await t.phone.open(`${t.base}/crm/payments?project=${t.projectId}&tab=products`);
    await noSideways(t.phone);
  } finally { await t.done(); }
});

test('public order form has a gift card code field and fits a phone screen', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    const f = proc.createFake(); proc.useProcessorForTests(f);
    await online.saveAccount(t.scope, { secret_key: ['sk', 'test', 'abcdefghijklmnop1234'].join('_'), webhook_secret: ['whsec', 'fixture', 'secret', 'value1'].join('_'), online_enabled: '1', methods: ['card'] });
    await q('INSERT INTO crm_payment_settings (project_id, workspace_id, tax_rate_bp) VALUES (?,?,?)', [t.projectId, t.workspaceId, 0]);
    const { saveStoreSettings } = await import('../src/crm/pay-orders.js');
    await saveStoreSettings(t.scope, { pickup_enabled: '1', pickup_instructions: 'Side door' });
    const prod = await pay.saveProduct(t.scope, { name: 'Mug', price: '25.00', taxable: '0' });
    const made = await links.saveLink(t.scope, { title: 'Mug', form_style: 'link', delivery: 'pickup', lines: [{ product_id: prod.id }] });
    await t.phone.open(`${t.base}/pay/${made.token}`);
    assert.equal(await t.phone.evaluate(`!!document.querySelector('input[name=gift_code]')`), true);
    await noSideways(t.phone);
  } finally { await t.done(); }
});
