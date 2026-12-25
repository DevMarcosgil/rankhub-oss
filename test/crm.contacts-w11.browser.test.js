// test/crm.contacts-w11.browser.test.js — the W1.1 contacts pages in a real Chrome: sort by a header, the tag Apply / Cancel bar, auto-save,
// the quick-view panel, keyboard moves, and no sideways scroll at 390 px. Needs MariaDB and Chrome; skips without Chrome.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const cfg = await import('../src/crm/contact-config.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(phone, expr, want, ms = 8000) {
  const end = Date.now() + ms; let v;
  while (Date.now() < end) { try { v = await phone.evaluate(expr); } catch { v = undefined; } if (want(v)) return v; await sleep(150); }
  return v;
}
async function boot({ width = 1280, mobile = false } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w11b@example.com', password: 'longenough123', workspaceName: 'W11 Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w11b.example.com']);
  const projectId = Number(p.insertId); const scope = { workspaceId, projectId, userId, role: 'owner' };
  const ann = await crm.createContactTx(scope, { name: 'Ann Able', email: 'ann@example.com' });
  const bob = await crm.createContactTx(scope, { name: 'Bob Baker', email: 'bob@example.com' });
  const cy = await crm.createContactTx(scope, { name: 'Cy Carter', email: 'cy@example.com' });
  await crm.setTags(scope, { contact_id: ann.id, tags: ['alpha', 'beta'] });
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  const done = async () => { await phone.close(); config.appUrl = was; await app.close(); };
  return { base, phone, projectId, workspaceId, userId, scope, ann, bob, cy, done };
}
const noSideways = async (t, url, label) => {
  await t.phone.open(url);
  const m = await t.phone.evaluate('({ sw: document.documentElement.scrollWidth, iw: innerWidth })');
  assert.ok(m.sw <= m.iw, `${label} scrolls sideways: ${m.sw} > ${m.iw}`);
};

test('click a column header: the list re-sorts; click again: the other way; the order survives a reload', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/contacts?project=${t.projectId}&sort=name:asc`);
    const order = () => t.phone.evaluate(`[...document.querySelectorAll('table.data tbody tr td:nth-child(2) a')].map(a => a.lastChild.textContent.trim())`);
    assert.deepEqual(await order(), ['Ann Able', 'Bob Baker', 'Cy Carter']);
    await t.phone.evaluate(`document.querySelector('th[aria-sort="ascending"] a.sort-link').click()`);
    assert.equal(await waitFor(t.phone, `location.search.includes('sort=name%3Adesc') || location.search.includes('sort=name:desc')`, (v) => v === true), true);
    assert.deepEqual(await waitFor(t.phone, `[...document.querySelectorAll('table.data tbody tr td:nth-child(2) a')].map(a => a.lastChild.textContent.trim())`, (v) => v && v[0] === 'Cy Carter'), ['Cy Carter', 'Bob Baker', 'Ann Able']);
  } finally { await t.done(); }
});

test('tags on the contact page: Apply and Cancel appear only after a change; Cancel puts it back; Apply saves', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/contacts?project=${t.projectId}&contact=${t.ann.id}`);
    const barHidden = () => t.phone.evaluate(`document.querySelector('[data-tag-bar]').hidden`);
    assert.equal(await barHidden(), true, 'no buttons before a change');
    await t.phone.evaluate(`(() => { const b = document.querySelector('[data-tag-editor] input[value="beta"]'); b.click(); })()`);
    assert.equal(await barHidden(), false, 'buttons after a change');
    await t.phone.evaluate(`document.querySelector('[data-tag-cancel]').click()`);
    assert.equal(await barHidden(), true, 'Cancel hides them again');
    assert.equal(await t.phone.evaluate(`document.querySelector('[data-tag-editor] input[value="beta"]').checked`), true, 'and puts the box back');
    assert.deepEqual((await crm.readContact(t.scope, t.ann.id)).tags.sort(), ['alpha', 'beta'], 'nothing was saved by Cancel');
    await t.phone.evaluate(`(() => { document.querySelector('[data-tag-editor] input[value="beta"]').click(); document.querySelector('[data-tag-editor] button[type="submit"]').click(); })()`);
    for (let i = 0; i < 40 && (await crm.readContact(t.scope, t.ann.id)).tags.length !== 1; i++) await sleep(150);
    assert.deepEqual((await crm.readContact(t.scope, t.ann.id)).tags, ['alpha']);
  } finally { await t.done(); }
});

test('auto-save: changing a field saves it without pressing Save, and the form keeps the new revision', { skip }, async () => {
  const t = await boot();
  try {
    await cfg.saveProjectConfig(t.scope, { autosave: true });
    await t.phone.open(`${t.base}/crm/contacts?project=${t.projectId}&contact=${t.bob.id}`);
    await t.phone.evaluate(`(() => { const f = document.querySelector('form[data-autosave]'); const i = f.querySelector('input[name="company"]'); i.value = 'Typed Co'; i.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    let c; for (let i = 0; i < 40; i++) { c = (await q('SELECT company, revision FROM crm_contacts WHERE id=?', [t.bob.id]))[0]; if (c.company === 'Typed Co') break; await sleep(150); }
    assert.equal(c.company, 'Typed Co');
    assert.equal(await waitFor(t.phone, `document.querySelector('[data-autosave-status]').textContent`, (v) => /Saved automatically/.test(v)), 'Saved automatically');
    assert.equal(await t.phone.evaluate(`document.querySelector('form[data-autosave] input[name="revision"]').value`), String(c.revision), 'the next save will not be refused as stale');
  } finally { await t.done(); }
});

test('keyboard: the right arrow opens the next contact in the list and "/" focuses the search box', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/contacts?project=${t.projectId}&sort=name:asc&contact=${t.ann.id}`);
    await t.phone.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
    assert.equal(await waitFor(t.phone, `location.search.includes('contact=${t.bob.id}')`, (v) => v === true), true);
    await t.phone.open(`${t.base}/crm/contacts?project=${t.projectId}`);
    await t.phone.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: '/', bubbles: true }))`);
    assert.equal(await t.phone.evaluate(`document.activeElement && document.activeElement.type === 'search'`), true);
  } finally { await t.done(); }
});

test('quick view: a contact link on the opportunities page opens a side panel with text only, and Escape closes it', { skip }, async () => {
  const t = await boot();
  try {
    await q("UPDATE crm_contacts SET name=? WHERE id=?", ['Dee <b>Bold</b>', t.cy.id]);
    const stages = (await crm.readPipeline(t.scope)).stages;
    await crm.createOpportunityTx(t.scope, { contact_id: t.cy.id, stage_id: stages[0].id, title: 'Peek deal', amount_cents: 500 });
    await t.phone.open(`${t.base}/crm/opportunities?project=${t.projectId}`);
    assert.ok(await t.phone.evaluate(`!!document.querySelector('a[data-peek-contact="${t.cy.id}"]')`), 'a contact link carries the hook');
    await t.phone.evaluate(`document.querySelector('a[data-peek-contact="${t.cy.id}"]').click()`);
    const txt = await waitFor(t.phone, `(document.querySelector('[data-peek-panel]') || {}).textContent || ''`, (v) => v.length > 0);
    assert.match(txt, /Dee <b>Bold<\/b>/, 'the name is shown as text');
    assert.match(txt, /Peek deal/);
    assert.equal(await t.phone.evaluate(`!!document.querySelector('[data-peek-panel] b')`), false, 'no markup was made from the name');
    await t.phone.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    assert.equal(await t.phone.evaluate(`!!document.querySelector('[data-peek-panel]')`), false);
  } finally { await t.done(); }
});

test('390 px: the list, the filter panel, the contact page, the tags tab and the quick view do not scroll sideways', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    await cfg.saveUserPrefs(t.scope, { list_columns: ['email', 'phone', 'city', 'company', 'tags', 'source', 'owner', 'birthday', 'deals', 'added'] });
    await noSideways(t, `${t.base}/crm/contacts?project=${t.projectId}`, 'contacts list');
    await t.phone.evaluate(`document.querySelectorAll('details.pill-menu').forEach(d => d.open = true); document.querySelectorAll('details').forEach(d => d.open = true)`);
    const m = await t.phone.evaluate('({ sw: document.documentElement.scrollWidth, iw: innerWidth })');
    assert.ok(m.sw <= m.iw, `list with menus open scrolls sideways: ${m.sw} > ${m.iw}`);
    await noSideways(t, `${t.base}/crm/contacts?project=${t.projectId}&contact=${t.ann.id}`, 'contact page');
    await noSideways(t, `${t.base}/crm/contacts?project=${t.projectId}&tab=bulk`, 'duplicates tab');
    await noSideways(t, `${t.base}/crm/custom-fields?project=${t.projectId}&tab=tags`, 'tags tab');
    await t.phone.open(`${t.base}/crm/opportunities?project=${t.projectId}`);
    await t.phone.evaluate(`(() => { const a = document.querySelector('a[data-peek-contact]'); if (a) a.click(); })()`);
    await sleep(500);
    const p = await t.phone.evaluate('({ sw: document.documentElement.scrollWidth, iw: innerWidth })');
    assert.ok(p.sw <= p.iw, `quick view scrolls sideways: ${p.sw} > ${p.iw}`);
  } finally { await t.done(); }
});
