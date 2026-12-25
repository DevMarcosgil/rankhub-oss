// test/crm.w73.browser.test.js: the two W7.3 features in a real Chrome, desktop and 390 px. The Launchpad "Payments & channels"
// group (CRM_LAUNCHPAD_CHANNELS on) and the reminder-templates box on Reputation Settings (CRM_REVIEW_REMINDER_ROTATION on).
// Neither page may scroll sideways. Needs MariaDB and Chrome; skips without Chrome. Fixture data (example.com) only.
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

const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
let saved;
before(() => { assert.ok(ok, 'test database must be available'); saved = { ch: config.crm.launchpadChannels, rot: config.crm.reviewReminderRotation }; config.crm.launchpadChannels = true; config.crm.reviewReminderRotation = true; });
after(async () => { config.crm.launchpadChannels = saved.ch; config.crm.reviewReminderRotation = saved.rot; await closePool(); });
beforeEach(resetTables);

async function boot({ width, mobile }) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `w73-${width}@example.com`, password: 'longenough123', workspaceName: 'W73 Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w73.example.com']);
  const projectId = Number(p.insertId);
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  return { base, phone, projectId, done: async () => { await phone.close(); await app.close(); } };
}
const overflow = (t) => t.phone.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth');

for (const width of [1280, 390]) {
  test(`${width} px: the Launchpad channel group and the reminder box render, and neither page scrolls sideways`, { skip }, async () => {
    const t = await boot({ width, mobile: width < 500 });
    try {
      await t.phone.open(`${t.base}/crm/launchpad?project=${t.projectId}&group=channels`);
      const text = await t.phone.evaluate('document.body.textContent');
      assert.match(text, /Payments & channels/);
      for (const s of ['Connect Stripe to take card payments', 'Connect the Facebook or Instagram page', 'Verify a sending domain', 'Add a phone number for calls and texts']) assert.ok(text.includes(s), s);
      assert.ok((await overflow(t)) <= 0, `launchpad sideways scroll at ${width}px: ${await overflow(t)}`);

      await t.phone.open(`${t.base}/crm/reputation?project=${t.projectId}&tab=settings`);
      assert.equal(await t.phone.evaluate('!!document.querySelector(\'textarea[name="reminder_email_texts"]\')'), true, 'reminder box shown with the flag on');
      assert.ok((await overflow(t)) <= 0, `reputation sideways scroll at ${width}px: ${await overflow(t)}`);
    } finally { await t.done(); }
  });
}
