// test/crm.channels-w25.browser.test.js: W2.5 in a real Chrome. The owner saves default phone preferences with the form on the Phone defaults tab, turns the
// number checks on, and every tab of Channel setup fits a 390 px phone with no sideways scroll. Needs MariaDB and Chrome; skips without Chrome.
// Fixture data only; no carrier or registrar is called.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitDb(sql, args, want, ms = 8000) {
  const end = Date.now() + ms; let v;
  while (Date.now() < end) { v = await q(sql, args); if (want(v)) return v; await sleep(150); }
  return v;
}
async function boot({ width = 1280, mobile = false } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w25@example.com', password: 'longenough123', workspaceName: 'W25 Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w25.example.com']);
  const projectId = Number(p.insertId);
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  const done = async () => { await phone.close(); config.appUrl = was; await app.close(); };
  return { base, phone, projectId, workspaceId, done };
}
const TABS = ['domains', 'checks', 'defaults', 'numbers', 'a2p'];

test('Channel setup on desktop: the defaults form saves and the number-check switches save', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/channels?project=${t.projectId}&tab=defaults`);
    await t.phone.evaluate(`(() => { const f = document.querySelector('form[action*="action=save-defaults"]'); f.querySelector('[name=forward_ring_seconds]').value = '35'; f.querySelector('[name=whisper]').value = 'Roofing call'; f.querySelector('[name=record_calls]').checked = true; f.querySelector('button[type=submit]').click(); })()`);
    const rows = await waitDb('SELECT prefs FROM crm_phone_defaults WHERE workspace_id=?', [t.workspaceId], (r) => r.length === 1);
    const prefs = JSON.parse(rows[0].prefs);
    assert.deepEqual([prefs.forward_ring_seconds, prefs.whisper, prefs.record_calls], [35, 'Roofing call', 1]);
    await t.phone.open(`${t.base}/crm/channels?project=${t.projectId}&tab=checks`);
    await t.phone.evaluate(`(() => { const f = document.querySelector('form[action*="action=save-checks"]'); f.querySelector('[name=phone_check]').checked = true; f.querySelector('[name=email_check]').checked = true; f.querySelector('button[type=submit]').click(); })()`);
    const set = await waitDb('SELECT * FROM crm_channel_settings WHERE workspace_id=?', [t.workspaceId], (r) => r.length === 1);
    assert.deepEqual([Number(set[0].phone_check), Number(set[0].email_check), Number(set[0].inbound_lookup)], [1, 1, 0]);
    const text = await t.phone.evaluate('document.body.innerText');
    assert.match(text, /check a number or address before the first message/i);
  } finally { await t.done(); }
});

test('Channel setup at 390 px: every tab fits with no sideways scroll', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    for (const tab of TABS) {
      const m = await t.phone.open(`${t.base}/crm/channels?project=${t.projectId}&tab=${tab}`);
      assert.equal(m.overflow, false, `${tab}: sideways scroll ${JSON.stringify(m.offenders)}`);
    }
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_phone_defaults')).n), 0, 'looking changes nothing');
  } finally { await t.done(); }
});
