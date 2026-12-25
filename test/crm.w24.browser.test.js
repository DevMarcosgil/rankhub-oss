// test/crm.w24.browser.test.js — W2.4 in a real Chrome: the new pages fit a 390 px phone with no sideways scroll, a WhatsApp template is written
// through the page's own form, and the dialer's audio-device section loads and keeps the pick in this browser. Needs MariaDB and Chrome; skips
// without Chrome. Fixture data only; nothing is sent to Meta.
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
async function waitFor(phone, expr, want, ms = 8000) {
  const end = Date.now() + ms; let v;
  while (Date.now() < end) { try { v = await phone.evaluate(expr); } catch { v = undefined; } if (want(v)) return v; await sleep(150); }
  return v;
}
async function waitDb(sql, args, want, ms = 8000) {
  const end = Date.now() + ms; let v;
  while (Date.now() < end) { v = await q(sql, args); if (want(v)) return v; await sleep(150); }
  return v;
}

async function boot({ width = 1280, mobile = false } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w24@example.com', password: 'longenough123', workspaceName: 'W24 Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w24.example.com']);
  const projectId = Number(p.insertId);
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  const done = async () => { await phone.close(); config.appUrl = was; await app.close(); };
  return { app, base, phone, projectId, workspaceId, userId, done };
}

test('the new pages fit a 390 px phone with no sideways scroll, and the dialer shows the audio-device section', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    const pages = ['whatsapp-templates', 'whatsapp-templates?tab=send', 'whatsapp-templates?tab=scheduled', 'whatsapp-templates?tab=flows', 'whatsapp-templates?tab=usernames',
      'social-dm', 'sender-setup', 'sender-setup?tab=sms', 'email-dashboard', 'email-dashboard?tab=revenue', 'phone?tab=dialer'];
    for (const path of pages) {
      const m = await t.phone.open(`${t.base}/crm/${path}${path.includes('?') ? '&' : '?'}project=${t.projectId}`);
      assert.equal(m.overflow, false, `${path}: sideways scroll ${JSON.stringify(m.offenders)}`);
      assert.doesNotMatch(await t.phone.evaluate(`document.body.innerText`), /Internal Server Error|Cannot read properties/, `${path} rendered`);
    }
  } finally { await t.done(); }
});

test('a WhatsApp template is written through the form, saved as a draft with the opt-out button, and listed with its state', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/whatsapp-templates?project=${t.projectId}`);
    assert.match(await t.phone.evaluate(`document.body.innerText`), /Live calls to Meta/);
    await t.phone.evaluate(`(() => {
      const f = document.querySelector('form[action*="action=save-template"]');
      const set = (n, v) => { const e = f.querySelector('[name="' + n + '"]'); e.value = v; };
      set('name', 'order_update'); set('category', 'marketing'); set('body', 'Hi {{1}}, your visit is {{2}}. Reply with questions.'); set('examples', 'Sam\\nMonday');
      set('button_1_type', 'quick_reply'); set('button_1_text', 'Yes');
      f.querySelector('button[type=submit]').click();
    })()`);
    const rows = await waitDb('SELECT name, status, spec_json FROM crm_whatsapp_templates WHERE workspace_id=?', [t.workspaceId], (r) => r.length === 1);
    assert.deepEqual([rows[0].name, rows[0].status], ['order_update', 'draft']);
    assert.deepEqual(JSON.parse(rows[0].spec_json).buttons.map((b) => b.text), ['Yes', 'Stop promotions']);
    await waitFor(t.phone, `document.body.innerText`, (v) => /order_update/.test(v) && /draft/.test(v));
    assert.match(await t.phone.evaluate(`document.body.innerText`), /Submit to Meta/);
    // an invalid one shows the plain reason and keeps nothing
    await t.phone.evaluate(`(() => {
      const f = document.querySelector('form[action*="action=save-template"]');
      const set = (n, v) => { const e = f.querySelector('[name="' + n + '"]'); e.value = v; };
      set('name', 'bad_one'); set('body', 'Hi {{1}}{{2}} there'); set('examples', 'a\\nb'); f.querySelector('button[type=submit]').click();
    })()`);
    await waitFor(t.phone, `document.body.innerText`, (v) => /next to each other/.test(v));
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_whatsapp_templates WHERE workspace_id=?', [t.workspaceId])).n), 1);
  } finally { await t.done(); }
});

test('the dialer audio section lists devices, offers the microphone and speaker tests, and remembers a pick in this browser only', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/phone?tab=dialer&project=${t.projectId}`);
    const state = await waitFor(t.phone, `document.querySelector('[data-audio-devices]').getAttribute('data-ready')`, (v) => v === 'yes' || v === 'unsupported');
    assert.ok(['yes', 'unsupported'].includes(state), `ready state ${state}`);
    for (const sel of ['[data-mic]', '[data-speaker]', '[data-allow]', '[data-test-mic]', '[data-test-speaker]', '[data-level]']) assert.equal(await t.phone.evaluate(`!!document.querySelector('[data-audio-devices] ${sel}')`), true, sel);
    assert.equal(await t.phone.evaluate(`document.querySelector('[data-mic] option').textContent`), 'System default');
    // a pick is saved in localStorage and read back for the dialer; nothing goes to the server
    await t.phone.evaluate(`(() => { const s = document.querySelector('[data-mic]'); const o = document.createElement('option'); o.value = 'dev-123'; o.textContent = 'Test microphone'; s.appendChild(o); s.value = 'dev-123'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    assert.equal(await t.phone.evaluate(`window.rankhubAudioDevices && window.rankhubAudioDevices.get().microphone`), 'dev-123');
    assert.equal(await t.phone.evaluate(`window.localStorage.getItem('rh.dialer.mic')`), 'dev-123');
  } finally { await t.done(); }
});
