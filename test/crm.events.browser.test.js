// test/crm.events.browser.test.js — GHL parity D-A5-103 in a real Chrome (flag CRM_EVENTS on): an owner creates an event on the
// Events page, publishes it, a guest signs up on the public page, and the owner sees the sign-up. Desktop and 390 px, no sideways
// scroll. Needs MariaDB and Chrome; skips without Chrome. Names and emails are fixtures. Run on the lab, not on the laptop.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
// auth -> api/keys -> ia snapshots the tool catalog at import time. Enable Events before that import,
// as CRM_EVENTS=1 does at startup, so the catalog, handler and public routes all see the same flag.
config.crm.events = true;
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { buildApp } = await import('../src/app.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { config.crm.events = false; await closePool(); });
beforeEach(resetTables);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SET = (name, value) => `(() => { const el = document.querySelector('[name="${name}"]'); if (!el) return false; el.value = ${JSON.stringify(value)}; return true; })()`;
const SUBMIT = (formSel) => `(() => { const f = document.querySelector('${formSel}'); if (!f) return false; f.querySelector('button[type=submit]').click(); return true; })()`;
const NO_SCROLL = `(() => ({ wide: document.documentElement.scrollWidth - window.innerWidth, text: document.body.innerText }))()`;
// The public address is shown once, on the page that made the event: read it from that link.
const FIND_LINK = `(() => { const a = [...document.querySelectorAll('a')].find((x) => /\\/ev\\/[a-f0-9]{32}$/.test(x.href)); return a ? a.href : ''; })()`;

for (const [width, mobile] of [[1280, false], [390, true]]) {
  test(`D-A5-103 (Chrome, ${width}px): create, publish, sign up on the public page, see the sign-up`, { skip: fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}` }, async () => {
    const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `evb${width}@example.com`, password: 'longenough123', workspaceName: `EVB ${width}` });
    const projectId = Number((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `evb${width}.example`])).insertId);
    const app = await buildApp({ logger: false });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const was = config.appUrl; config.appUrl = base;
    const phone = await launchPhone({ width, height: 900, mobile, scale: mobile ? 2 : 1 });
    try {
      await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
      await phone.open(`${base}/crm/events?project=${projectId}`);
      let page = await phone.evaluate(NO_SCROLL);
      assert.ok(page.wide <= 0, `no sideways scroll on the Events page at ${width}px`);
      assert.match(page.text, /New event/);

      await phone.evaluate(SET('title', 'Spring open house'));
      await phone.evaluate(SET('time_zone', 'America/New_York'));
      await phone.evaluate(SET('starts_at', '2030-05-04T18:30'));
      await phone.evaluate(SET('location', 'Richmond, KY'));
      await phone.evaluate(SET('speakers', 'Marco Example'));
      await phone.evaluate(SET('tickets', 'Free'));
      await phone.evaluate(SUBMIT('[data-event-form] form'));
      await sleep(1500);
      page = await phone.evaluate(NO_SCROLL);
      assert.match(page.text, /Spring open house/, 'the event is saved and its page opens');
      assert.match(page.text, /Event saved\./);

      const link = await phone.evaluate(FIND_LINK);
      const token = (link.match(/\/ev\/([a-f0-9]{32})$/) || [])[1];
      assert.ok(token, 'the page shows the public address once, when the event is made');
      const row = await q('SELECT id, status FROM crm_events WHERE project_id=?', [projectId]);
      assert.equal(row.length, 1);
      assert.equal(row[0].status, 'draft');
      await phone.evaluate(SET('status', 'published'));
      await phone.evaluate(SUBMIT('form[action*="action=set-event-status"]'));
      await sleep(1500);
      assert.equal((await q('SELECT status FROM crm_events WHERE id=?', [row[0].id]))[0].status, 'published', 'published by the click');

      const guest = await launchPhone({ width, height: 900, mobile, scale: mobile ? 2 : 1 });
      try {
        await guest.open(`${base}/ev/${token}`);
        const gpage = await guest.evaluate(NO_SCROLL);
        assert.ok(gpage.wide <= 0, `no sideways scroll on the public page at ${width}px`);
        assert.match(gpage.text, /Spring open house/);
        assert.match(gpage.text, /Marco Example/);
        await guest.evaluate(SET('name', 'Gia Guest'));
        await guest.evaluate(SET('email', 'gia@example.com'));
        await guest.evaluate(SUBMIT('form[action$="/register"]'));
        await sleep(1500);
        const after = await guest.evaluate(NO_SCROLL);
        assert.match(after.text, /You are signed up/);
      } finally { await guest.close(); }

      await phone.open(`${base}/crm/events?project=${projectId}&event=${row[0].id}`);
      page = await phone.evaluate(NO_SCROLL);
      assert.match(page.text, /Gia Guest/, 'the owner sees the sign-up');
      assert.ok(page.wide <= 0, `no sideways scroll on the event page at ${width}px`);
    } finally {
      await phone.close();
      await app.close();
      config.appUrl = was;
    }
  });
}
