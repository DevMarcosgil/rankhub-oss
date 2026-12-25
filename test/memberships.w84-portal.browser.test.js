// GHL parity W8.4 (member portal), in a real Chrome: the contact record's "Member portal access" section grants an offer and adds a
// community with its own buttons, the Memberships Settings tab switches an area off, and both pages fit a 390 px phone with no sideways
// scroll. Needs MariaDB and Chrome; skips without Chrome. Every name below is invented (example.com). The flag is on for these tests.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const { config } = await import('../src/config.js');
const access = await import('../src/memberships/access.js');
const community = await import('../src/memberships/community.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

const FLAG_WAS = config.crm.membersPortalW84;
before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { config.crm.membersPortalW84 = FLAG_WAS; await closePool(); });
beforeEach(async () => { await resetTables(); config.crm.membersPortalW84 = true; });
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot({ width = 1280, mobile = false } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'portal-browser@example.com', password: 'longenough123', workspaceName: 'Portal Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'portal.example.com']);
  const projectId = Number(p.insertId); const scope = { workspaceId, projectId, userId, role: 'owner' };
  const contact = await crm.createContactTx(scope, { name: 'Casey Customer', email: 'casey@example.com' });
  const offer = await access.saveOffer(scope, { title: 'Roof care offer' });
  const group = await community.saveGroup(scope, { title: 'Roof club', access: 'open' });
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  const done = async () => { await phone.close(); config.appUrl = was; await app.close(); };
  return { app, base, phone, projectId, workspaceId, userId, scope, contact, offer, group, done };
}
async function waitFor(phone, expr, want, ms = 10000) {
  const end = Date.now() + ms; let v;
  while (Date.now() < end) { try { v = await phone.evaluate(expr); } catch { v = undefined; } if (want(v)) return v; await sleep(150); }
  return v;
}
// Clicks a button in the form that carries this action. Returns what the page did.
const CLICK = (action) => `(() => {
  const input = document.querySelector('input[name="action"][value="${action}"]');
  const form = input && input.form; const btn = form && form.querySelector('button[type="submit"], button:not([type])');
  if (!btn) return { error: 'no form for ${action}' };
  btn.click(); return { ok: true };
})()`;
const FITS = `(() => ({ sideways: document.documentElement.scrollWidth - window.innerWidth }))()`;

test('contact record: grant an offer and add a community from the portal section, by click', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/contacts?project=${t.projectId}&contact=${t.contact.id}`);
    const shown = await waitFor(t.phone, `!!document.querySelector('section[data-section="portal"]')`, (v) => v === true);
    assert.equal(shown, true, 'the portal section is on the contact page');
    assert.equal((await t.phone.evaluate(CLICK('contact-grant-offer'))).ok, true);
    let row = null;
    for (let i = 0; i < 60 && !row; i++) { row = await one("SELECT a.status FROM mem_access a JOIN mem_members m ON m.id=a.member_id WHERE m.contact_id=? AND a.offer_id=? AND a.workspace_id=?", [t.contact.id, t.offer.id, t.workspaceId]); if (!row) await sleep(150); }
    assert.equal(row?.status, 'active', 'the offer is granted to the contact');
    await t.phone.open(`${t.base}/crm/contacts?project=${t.projectId}&contact=${t.contact.id}`);
    await waitFor(t.phone, `!!document.querySelector('section[data-section="portal"]')`, (v) => v === true);
    assert.equal((await t.phone.evaluate(CLICK('contact-add-group'))).ok, true);
    let gm = null;
    for (let i = 0; i < 60 && !gm; i++) { gm = await one('SELECT g.status FROM mem_group_members g JOIN mem_members m ON m.id=g.member_id WHERE m.contact_id=? AND g.group_id=?', [t.contact.id, t.group.id]); if (!gm) await sleep(150); }
    assert.equal(gm?.status, 'active', 'the contact is in the community');
  } finally { await t.done(); }
});

test('settings: switch the communities area off by click, and the portal settings and contact page fit a 390 px phone', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    await t.phone.open(`${t.base}/crm/memberships?project=${t.projectId}&tab=settings`);
    await waitFor(t.phone, `!!document.querySelector('input[name="app_communities"]')`, (v) => v === true);
    assert.equal((await t.phone.evaluate(FITS)).sideways <= 0, true, 'settings: no sideways scroll at 390 px');
    await t.phone.evaluate(`(() => { document.querySelector('input[name="app_communities"]').checked = false; return true; })()`);
    // The settings form carries the areas (apps_form); its own Save button sends them.
    await t.phone.evaluate(`(() => { const f = document.querySelector('input[name="apps_form"]').form; f.querySelector('button[type="submit"], button:not([type])').click(); return true; })()`);
    let s = null;
    for (let i = 0; i < 60; i++) { s = await one('SELECT app_communities FROM mem_settings WHERE project_id=?', [t.projectId]); if (s && Number(s.app_communities) === 0) break; await sleep(150); }
    assert.equal(Number(s?.app_communities), 0, 'communities area is off after the click');
    await t.phone.open(`${t.base}/crm/contacts?project=${t.projectId}&contact=${t.contact.id}`);
    await waitFor(t.phone, `!!document.querySelector('section[data-section="portal"]')`, (v) => v === true);
    assert.equal((await t.phone.evaluate(FITS)).sideways <= 0, true, 'contact page: no sideways scroll at 390 px');
  } finally { await t.done(); }
});
