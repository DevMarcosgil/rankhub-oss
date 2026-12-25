// test/sites.w65.browser.test.js — GHL parity W6.5 (native stores) in a real Chrome, flags on: the owner types prices into the
// bulk edit grid and saves once, and a buyer's review page is filled in and sent. Checked at 1280 px and at 390 px, with no
// sideways scroll. Needs MariaDB and Chrome; skips without Chrome. Names, prices and addresses are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const S = await import('../src/sites/store.js');
const C = await import('../src/sites/commerce.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

const NO_SCROLL = `(() => ({ wide: document.documentElement.scrollWidth - window.innerWidth }))()`;
const PRICE = (id) => `document.querySelector('input[name="p_${id}_price"]')`;

for (const [width, mobile] of [[1280, false], [390, true]]) {
  test(`D-A4-048, D-A4-040 (Chrome, ${width}px): the grid saves prices, the review page sends a review, no sideways scroll`, { skip: fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
    config.crm.storeBulkEdit = true; config.crm.storeReviews = true;
    const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `w65b${width}@example.com`, password: 'longenough123', workspaceName: `W65B ${width}` });
    const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w65b${width}.example`])).insertId);
    const scope = { workspaceId, projectId, userId, admin: true };
    const site = await S.createSite(scope, { kind: 'store', name: 'Shop', template_key: 'store-front' });
    const mug = (await q('INSERT INTO site_products (workspace_id, project_id, site_id, slug, name, price_cents, status, requires_shipping) VALUES (?,?,?,?,?,?,?,0)', [workspaceId, projectId, site.id, 'mug', 'Mug', 2000, 'active'])).insertId;
    const tee = (await q('INSERT INTO site_products (workspace_id, project_id, site_id, slug, name, price_cents, status, requires_shipping) VALUES (?,?,?,?,?,?,?,0)', [workspaceId, projectId, site.id, 'tee', 'Tee', 1500, 'active'])).insertId;
    await S.publishSite(scope, { site_id: site.id });
    const app = await buildApp({ logger: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const was = config.appUrl; config.appUrl = base;
    const phone = await launchPhone({ width, height: 900, mobile, scale: mobile ? 2 : 1 });
    try {
      await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
      await phone.open(`${base}/crm/sites?project=${projectId}&site=${site.id}&tab=stores`);
      assert.equal(await phone.evaluate(`!!document.querySelector('#bulk-edit')`), true, 'the grid is on the store page');
      let s = await phone.evaluate(NO_SCROLL);
      assert.ok(s.wide <= 0, `no sideways scroll on the store page at ${width}px (overflow ${s.wide})`);
      await phone.evaluate(`(() => { ${PRICE(mug)}.value = '24.50'; })()`);
      await phone.evaluate(`document.querySelector('#bulk-edit button[name="preview"]').click()`);
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(await phone.evaluate(`document.body.innerText.includes('Changes to save')`), true, 'the preview lists the changes');
      assert.equal((await q('SELECT price_cents FROM site_products WHERE id=?', [mug]))[0].price_cents, 2000, 'the preview saves nothing');
      await phone.evaluate(`[...document.querySelectorAll('#bulk-edit form button')].find((b) => b.textContent.includes('Confirm')).click()`);
      await new Promise((r) => setTimeout(r, 1500));
      const priceNow = (await q('SELECT price_cents FROM site_products WHERE id=?', [mug]))[0].price_cents;
      assert.equal(Number(priceNow), 2450, 'the typed price is saved');
      assert.equal(Number((await q('SELECT price_cents FROM site_products WHERE id=?', [tee]))[0].price_cents), 1500, 'the untouched row is unchanged');
      s = await phone.evaluate(NO_SCROLL);
      assert.ok(s.wide <= 0, `no sideways scroll after saving at ${width}px`);

      // A buyer's review: a paid order for the Mug, then the public page at the same width.
      const order = await C.placeOrder(await S.getSite({ workspaceId, projectId }, site.id), { name: 'Dana Example', email: 'dana@example.com', request_key: randomUUID(), items: [{ product_id: Number(mug), variant_id: 0, qty: 1 }], delivery: 'none' }, { ip: '127.0.0.1', ua: 'test' });
      await C.setOrderStatus(scope, { order_id: order.order_id, status: 'paid' });
      await phone.open(`${base}/site/${site.slug}/review`, 500);
      s = await phone.evaluate(NO_SCROLL);
      assert.ok(s.wide <= 0, `no sideways scroll on the review page at ${width}px (overflow ${s.wide})`);
      await phone.evaluate(`(() => {
        document.querySelector('input[name="order_number"]').value = '${order.order_id}';
        document.querySelector('input[name="email"]').value = 'dana@example.com';
        document.querySelector('select[name="product_id"]').value = '${mug}';
        document.querySelector('select[name="rating"]').value = '4';
        document.querySelector('input[name="title"]').value = 'Holds coffee';
        document.querySelector('textarea[name="body"]').value = 'The handle is sturdy.';
      })()`);
      await phone.evaluate(`document.querySelector('form[action$="/_review"] button[type=submit]').click()`);
      await new Promise((r) => setTimeout(r, 1500));
      const seen = await phone.evaluate(`document.body.innerText.slice(0, 300)`);
      assert.equal(await phone.evaluate(`document.body.innerText.includes('Your review is in')`), true, `the buyer sees the thank-you; page said: ${JSON.stringify(seen)}`);
      const rows = await q('SELECT rating, status FROM site_product_reviews WHERE site_id=?', [site.id]);
      assert.equal(rows.length, 1, 'the review was saved');
      assert.equal(Number(rows[0].rating), 4);
      assert.equal(rows[0].status, 'pending', 'a review waits for the owner');

    } finally {
      await phone.close();
      await app.close();
      config.appUrl = was;
      config.crm.storeBulkEdit = false; config.crm.storeReviews = false;
    }
  });
}
