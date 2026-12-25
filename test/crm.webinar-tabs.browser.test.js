// test/crm.webinar-tabs.browser.test.js — GHL parity D-A5-110 in a real Chrome (flag CRM_WEBINAR_TABS on): the webinar list's
// tabs and quick filters are clicked, the counts are in the hover text, and the page has no sideways scroll at 390 px.
// Needs MariaDB and Chrome; skips without Chrome. Names and dates are fixtures. Run on the lab, not on the laptop.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const WB = await import('../src/sites/webinars.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);

const TABS = `(() => [...document.querySelectorAll('.wb-tab')].map((a) => ({ text: a.textContent.trim().replace(/\\s+/g, ' '), title: a.getAttribute('title'), on: a.classList.contains('on') })))()`;
const NO_SCROLL = `(() => ({ wide: document.documentElement.scrollWidth - window.innerWidth, rows: [...document.querySelectorAll('table.table tbody tr td:first-child')].map((t) => t.textContent.trim().replace(/\\s*\\(#\\d+\\)$/, '')) }))()`;

for (const [width, mobile] of [[1280, false], [390, true]]) {
  test(`D-A5-110 (Chrome, ${width}px): tabs show counts, a tab and a quick filter narrow the list, no sideways scroll`, { skip: fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
    config.crm.webinarTabs = true;
    const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `wbb${width}@example.com`, password: 'longenough123', workspaceName: `WBB ${width}` });
    const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `wbb${width}.example`])).insertId);
    const scope = { workspaceId, projectId, userId, admin: true };
    await WB.saveWebinar(scope, { title: 'Live one', kind: 'live', sessions: '2030-01-01T19:00:00Z', duration_min: '60', status: 'active' });
    await WB.saveWebinar(scope, { title: 'Weekly one', kind: 'live', weekly_time: '18:00', weekly_weekday: '2', tz: 'America/New_York', duration_min: '45', status: 'draft' });
    await WB.saveWebinar(scope, { title: 'Evergreen one', kind: 'evergreen', slots: '09:00,13:00', tz: 'UTC', duration_min: '30', status: 'active' });
    const app = await buildApp({ logger: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const was = config.appUrl; config.appUrl = base;
    const phone = await launchPhone({ width, height: 900, mobile, scale: mobile ? 2 : 1 });
    try {
      await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
      await phone.open(`${base}/crm/sites?project=${projectId}&tab=webinars`);
      const tabs = await phone.evaluate(TABS);
      assert.deepEqual(tabs.map((t) => t.text), ['All 3', 'Live 1', 'On-demand 1', 'Recurring 1']);
      assert.equal(tabs[0].on, true);
      assert.equal(tabs[1].title, '1 webinar: Live', 'hover text carries the count');
      let s = await phone.evaluate(NO_SCROLL);
      assert.ok(s.wide <= 0, `no sideways scroll at ${width}px (overflow ${s.wide})`);
      assert.equal(s.rows.length, 3);
      const href = await phone.evaluate(`(() => [...document.querySelectorAll('.wb-tab')].find((x) => x.textContent.trim().startsWith('Recurring')).getAttribute('href'))()`);
      assert.match(href, /wtab=recurring/, 'the Recurring tab links to its filter');
      await phone.open(`${base}${href.replace(/&amp;/g, '&')}`, 500);
      assert.equal((await phone.evaluate(TABS)).find((t) => t.text.startsWith('Recurring')).on, true, 'the Recurring tab is on after the click');
      s = await phone.evaluate(NO_SCROLL);
      assert.deepEqual(s.rows, ['Weekly one']);
      await phone.open(`${base}/crm/sites?project=${projectId}&tab=webinars&wtab=all&wstatus=active`, 500);
      s = await phone.evaluate(NO_SCROLL);
      assert.deepEqual(s.rows.sort(), ['Evergreen one', 'Live one']);
      assert.ok(s.wide <= 0, `no sideways scroll on the filtered list at ${width}px`);
    } finally {
      await phone.close();
      await app.close();
      config.appUrl = was;
      config.crm.webinarTabs = false;
    }
  });
}
