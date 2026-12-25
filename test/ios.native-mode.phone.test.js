// test/ios.native-mode.phone.test.js — 390x844 headless Chrome: the pages this plan adds or changes fill the width, never
// scroll sideways, show a heading and have no control under 24 px. Skipped without Chrome (like mobile.r10-phone).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');
const { TARGETS } = await import('./mobile.r10-targets.js');
const devices = await import('../src/devices.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });

test('390 px: devices, delete account, notification prefs, account push panel', { skip: !(DEFAULT_CHROME && fs.existsSync(DEFAULT_CHROME)) && 'no Chrome' }, async () => {
  await resetTables();
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'owner@example.com', password: 'longenough123', workspaceName: 'WS phone', plan: 'internal' });
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'phone.example'])).insertId;
  await devices.issueDeviceToken({ user: { id: userId, session_version: 0 }, workspaceId, deviceName: 'Very long device name for an iPhone 16 Pro Max' });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const phone = await launchPhone({ width: 390, height: 844, mobile: false, scale: 1 });
  try {
    await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
    const bad = [];
    // /account has no on-screen H1 on a phone and the notification filter chips (All, Unread) are narrower than 24 px: both
    // predate this plan, so they are not held against it. Everything this plan adds on those pages is.
    const skipHeading = new Set(['/account']);
    const oldChips = new Set(['All', 'Unread']);
    for (const url of ['/account/devices', '/account/delete', `/crm/notifications?project=${projectId}`, '/account']) {
      const m = await phone.open(base + url, 800);
      const tg = await phone.evaluate(TARGETS(24));
      if (m.overflow) bad.push(`${url}: scrolls sideways to ${m.sw}px ${JSON.stringify(m.offenders.slice(0, 2))}`);
      if (tg.mainW < 389) bad.push(`${url}: content column ${tg.mainW}px of 390`);
      if (!tg.heading && !skipHeading.has(url)) bad.push(`${url}: no heading on screen`);
      const small = tg.small.filter((s) => !oldChips.has(s.text));
      if (small.length) bad.push(`${url}: ${small.length} controls under 24px ${JSON.stringify(small.slice(0, 3))}`);
    }
    assert.deepEqual(bad, []);
  } finally { await phone.close(); }
});
