// test/crm.topbar.browser.test.js — the CRM top bar between 769 and 1100 px: a long account name must not push the Sign out form past the
// edge (sweep: 820 px, scrollWidth 834, form and button.link at 834). Every account control stays reachable. Needs MariaDB and Chrome.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;

async function boot(width, mobile) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'topbar-owner-with-a-rather-long-address@example.com', password: 'longenough123', workspaceName: 'Topbar Co' });
  await q('UPDATE users SET name=? WHERE id=?', ['Bartholomew Maximilian Featherstonehaugh-Cholmondeley', userId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'topbar.example.com']);
  const projectId = Number(p.insertId);
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  return { base, phone, projectId, done: async () => { await phone.close(); config.appUrl = was; await app.close(); } };
}

for (const [width, mobile] of [[769, false], [820, true], [820, false], [900, false], [1024, false], [1100, false]]) {
  test(`CRM top bar at ${width} px${mobile ? ' (phone emulation)' : ''}: no sideways scroll with a long account name, and Sign out, the account link and the menus stay inside the window`, { skip }, async () => {
    const t = await boot(width, mobile);
    try {
      await t.phone.open(`${t.base}/crm/contacts?project=${t.projectId}`);
      const m = await t.phone.evaluate(`(() => {
        const iw = innerWidth; const r = (sel) => { const e = document.querySelector(sel); if (!e) return null; const b = e.getBoundingClientRect(); const cs = getComputedStyle(e); return { right: Math.round(b.right), left: Math.round(b.left), w: Math.round(b.width), shown: cs.display !== 'none' && cs.visibility !== 'hidden' && b.width > 0 }; };
        return { sw: document.documentElement.scrollWidth, iw, signout: r('.topbar .account form[action="/logout"] button'), name: r('.topbar .account a[href="/account"]'), bell: r('.topbar .account .notif summary'), search: r('.topbar .account [data-palette-open]') };
      })()`);
      assert.ok(m.sw <= m.iw, `scrolls sideways at ${width}: scrollWidth ${m.sw} > ${m.iw}`);
      for (const k of ['signout', 'name', 'bell', 'search']) {
        const e = m[k];
        if (e && e.shown) assert.ok(e.right <= m.iw && e.left >= 0, `${k} is outside the window at ${width}: ${JSON.stringify(e)}`);
      }
      // wherever the bar hides a control, a phone menu or the page still offers it: Sign out must be reachable by a click somewhere
      const reachable = await t.phone.evaluate(`!!document.querySelector('form[action="/logout"] button') && [...document.querySelectorAll('form[action="/logout"] button')].some(b => { const x = b.getBoundingClientRect(); return b.closest('.topbar') ? x.width > 0 : true; })`);
      assert.equal(reachable, true);
      if (width >= 769) assert.equal(m.signout && m.signout.shown, true, 'Sign out is visible in the bar at this width');
      // the account link is shown (shortened with an ellipsis) or, where the design folds it away, the page still offers it in a menu
      const offered = await t.phone.evaluate(`document.querySelectorAll('a[href="/account"]').length`);
      assert.ok((m.name && m.name.shown) || offered >= 1, 'the account link is reachable');
    } finally { await t.done(); }
  });
}
