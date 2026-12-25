// test/sites.w53.browser.test.js - GHL parity W5.3 in a real Chrome: a published page with a show and hide button, the cookie banner, a counter,
// a slider and an entrance animation, at phone width with no sideways scroll; and the page builder's device width preview.
// Needs MariaDB and Chrome; skips without Chrome.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const S = await import('../src/sites/store.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, tries = 40) => { for (let i = 0; i < tries; i++) { if (await fn()) return true; await sleep(150); } return false; };

async function boot({ width = 1280, mobile = false } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w53@example.com', password: 'longenough123', workspaceName: 'W53 Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w53.example.com']);
  const projectId = Number(p.insertId); const scope = { workspaceId, projectId, userId, admin: true };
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

async function liveSite(t, elements, settings = {}) {
  const site = await S.createSite(t.scope, { kind: 'website', name: 'Roof site', template_key: 'blank-website' });
  const page = (await S.getSite(t.scope, site.id)).pages[0];
  await S.savePageContent(t.scope, { page_id: page.id, content: { sections: [{ columns: [{ span: 12, elements }] }] } });
  if (Object.keys(settings).length) await S.updateSite(t.scope, { site_id: site.id, settings });
  await S.publishSite(t.scope, { site_id: site.id });
  return { site, page, url: `${t.base}/site/${site.slug}/` };
}

test('public page: the show and hide button, the cookie banner, a counter, a slider and an animation work in a real browser, and fit a phone', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    const live = await liveSite(t, [
      { id: 'aaaaaaa1', type: 'heading', text: 'Secret offer', level: 1, start_hidden: true },
      { id: 'aaaaaaa2', type: 'button', label: 'Show offer', action: 'toggle', toggle_targets: 'aaaaaaa1', toggle_mode: 'toggle' },
      { id: 'aaaaaaa3', type: 'counter', value: 250, label: 'Roofs', duration: 600 },
      { id: 'aaaaaaa4', type: 'slider', mode: 'slider', images: [{ src: 'https://example.com/1.jpg', alt: 'One' }, { src: 'https://example.com/2.jpg', alt: 'Two' }, { src: 'https://example.com/3.jpg', alt: 'Three' }] },
      { id: 'aaaaaaa5', type: 'heading', text: 'Animated', level: 2, anim: 'slide-up' },
    ], { cookie: { enabled: true, region: 'all', title: 'Cookies', cookies: [{ name: '_ga', purpose: 'Counts visits', category: 'analytics', expires: '2 years' }] } });
    await t.phone.open(live.url);
    await sleep(500);
    const shown = (sel) => t.phone.evaluate(`(() => { const e = document.querySelector('${sel}'); return !!e && getComputedStyle(e).display !== 'none' && e.getClientRects().length > 0; })()`);
    assert.equal(await shown('[data-el="aaaaaaa1"]'), false, 'starts hidden');
    await t.phone.evaluate(`document.querySelector('[data-toggle]').click()`);
    assert.equal(await shown('[data-el="aaaaaaa1"]'), true, 'the button shows it');
    await t.phone.evaluate(`document.querySelector('[data-toggle]').click()`);
    assert.equal(await shown('[data-el="aaaaaaa1"]'), false, 'and hides it again');
    // the counter ends on its number, the animated heading becomes visible
    assert.ok(await until(async () => (await t.phone.evaluate(`document.querySelector('.rh-counter b').textContent`)) === '250'), 'the counter reaches 250');
    assert.ok(await until(() => t.phone.evaluate(`document.querySelector('[data-el="aaaaaaa5"]').classList.contains('in')`)), 'the animation ran');
    // the slider moves
    await t.phone.evaluate(`document.querySelector('.sl-next').click()`);
    assert.ok(await until(() => t.phone.evaluate(`document.querySelector('.sl-track').scrollLeft > 20`)), 'next moves the slider');
    // the cookie banner: shown, the choices open, reject closes it, the footer link brings it back
    assert.equal(await shown('#rh-ck'), true);
    await t.phone.evaluate(`document.querySelector('[data-rh-ck-act=choices]').click()`);
    assert.equal(await shown('.rh-ck-choices'), true); assert.match(await t.phone.evaluate('document.querySelector(".rh-ck-choices").innerText'), /_ga/);
    await t.phone.evaluate(`document.querySelector('[data-rh-ck-act=reject]').click()`);
    assert.equal(await shown('#rh-ck'), false);
    await t.phone.evaluate(`document.querySelector('[data-rh-ck-open]').click()`);
    assert.equal(await shown('#rh-ck'), true);
    await t.phone.evaluate(`document.querySelector('[data-rh-ck-act=accept]').click()`);
    assert.equal(await shown('#rh-ck'), false);
    await noSideways(t.phone);
  } finally { await t.done(); }
});

test('page builder: the device width buttons resize the preview frame, and the version history panel is there', { skip }, async () => {
  const t = await boot({ width: 1280 });
  try {
    const site = await S.createSite(t.scope, { kind: 'website', name: 'Roof site', template_key: 'blank-website' });
    const page = (await S.getSite(t.scope, site.id)).pages[0];
    await S.savePageContent(t.scope, { page_id: page.id, content: { sections: [{ columns: [{ span: 12, elements: [{ type: 'heading', text: 'One', level: 1 }] }] }] } });
    await S.savePageContent(t.scope, { page_id: page.id, content: { sections: [{ columns: [{ span: 12, elements: [{ type: 'heading', text: 'Two', level: 1 }] }] }] } });
    await t.phone.open(`${t.base}/crm/site-builder?project=${t.projectId}&page=${page.id}`);
    assert.ok(await until(() => t.phone.evaluate(`!!document.querySelector('#sb-root details')`)), 'the builder drew itself');
    const w = () => t.phone.evaluate(`document.getElementById('sb-preview').style.width`);
    assert.equal(await w(), '');
    await t.phone.evaluate(`document.querySelector('[data-w53-width="390"]').click()`); assert.equal(await w(), '390px');
    await t.phone.evaluate(`document.querySelector('[data-w53-width="768"]').click()`); assert.equal(await w(), '768px');
    await t.phone.evaluate(`(() => { const i = document.getElementById('w53-width'); i.value = '500'; i.dispatchEvent(new Event('change')); })()`); assert.equal(await w(), '500px');
    await t.phone.evaluate(`document.querySelector('[data-w53-width="0"]').click()`); assert.equal(await w(), '');
    const text = await t.phone.evaluate('document.body.innerText');
    assert.match(text, /Version history/); assert.match(text, /Saved elements/);
    // the list sits inside a closed panel, which innerText leaves out, so read the markup's text
    assert.match(await t.phone.evaluate(`document.querySelector('.w53-versions').textContent`), /Earlier save/);
    // an element gets the shared fields: animation, tablet, font
    await t.phone.evaluate(`document.querySelector('#sb-root details.sb-el').open = true`);
    const labels = await t.phone.evaluate(`[...document.querySelectorAll('#sb-root details.sb-el label')].map((l) => l.textContent).join('|')`);
    assert.match(labels, /Entrance animation/); assert.match(labels, /Hide on tablets/); assert.match(labels, /Font/);
  } finally { await t.done(); }
});
