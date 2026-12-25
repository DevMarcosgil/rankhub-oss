// test/crm.email-w22.browser.test.js — W2.2 in a real Chrome: the chat widget picks the widget whose page rule matches the page, a visitor attaches
// a picture from the widget (first message and file in one go) and staff see it in the thread, the unsubscribe and resubscribe pages work as a
// contact would use them, and the three new pages fit a 390 px phone with no sideways scroll. Needs MariaDB and Chrome; skips without Chrome.
// Fixture data only; the email transport is a fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const msg = await import('../src/crm/messaging.js');
const widgets = await import('../src/crm/chat-widget.js');
const out = await import('../src/crm/email-out.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { out.setTransport(null); await closePool(); });
beforeEach(async () => { await resetTables(); out.setTransport(async () => ({ sent: true, response: '250 ok FAKE' }), { configured: true }); });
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
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'w22@example.com', password: 'longenough123', workspaceName: 'W22 Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w22.example.com']);
  const projectId = Number(p.insertId); const scope = { workspaceId, projectId, userId, role: 'owner' };
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  const done = async () => { await phone.close(); config.appUrl = was; await app.close(); };
  return { app, base, phone, projectId, workspaceId, userId, scope, done };
}
const load = (base, token) => `(() => { const s = document.createElement('script'); s.src = ${JSON.stringify(`${base}/wc/${token}/widget.js`)}; document.head.appendChild(s); })()`;

test('page-specific chat widgets: the widget whose page rule matches shows, the site-wide one steps aside there and shows everywhere else', { skip }, async () => {
  const t = await boot();
  try {
    const wide = await widgets.saveWidget(t.scope, { name: 'Site-wide', greeting: 'Hello from everywhere', color: '#1f6feb' });
    const login = await widgets.saveWidget(t.scope, { name: 'Health page', greeting: 'Hello from the health page', color: '#b42318', pages: '/healthz' });
    // the site-wide snippet is the only one pasted: on /healthz it hands over to the page's own widget
    await t.phone.open(`${t.base}/healthz`);
    await t.phone.evaluate(load(t.base, wide.token));
    assert.equal(await waitFor(t.phone, `document.querySelectorAll('.rhchat-b').length`, (n) => n === 1), 1, 'exactly one launcher');
    assert.equal(await t.phone.evaluate(`Object.keys(window.rhChat.widgets).join()`), login.token, 'it is the page own widget');
    // anywhere else the site-wide one shows, and the page-specific one (pasted too) stays away
    await t.phone.open(`${t.base}/robots.txt`);
    await t.phone.evaluate(load(t.base, login.token)); await t.phone.evaluate(load(t.base, wide.token));
    assert.equal(await waitFor(t.phone, `Object.keys((window.rhChat || {}).widgets || {}).join()`, (v) => v === wide.token), wide.token);
    assert.equal(await t.phone.evaluate(`document.querySelectorAll('.rhchat-b').length`), 1);
  } finally { await t.done(); }
});

test('a visitor attaches a picture in the widget: the first message and the file arrive together, staff see the picture in the thread, and it fits a phone', { skip }, async () => {
  const t = await boot();
  try {
    const w = await widgets.saveWidget(t.scope, { name: 'Main', greeting: 'Hi', color: '#1f6feb' });
    await t.phone.open(`${t.base}/healthz`);
    await t.phone.evaluate(load(t.base, w.token));
    await waitFor(t.phone, `typeof window.rhChat === 'object'`, (v) => v === true);
    assert.equal(await t.phone.evaluate(`!!document.querySelector('.rhchat-i .rhchat-ab[aria-label="Attach a file"]')`), true, 'the paperclip is there');
    await t.phone.evaluate(`window.rhChat.open()`);
    // a 1x1 PNG, attached through the page's own file input
    await t.phone.evaluate(`(() => {
      const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
      const dt = new DataTransfer(); dt.items.add(new File([bytes], 'roof-damage.png', { type: 'image/png' }));
      const input = document.querySelector('.rhchat-i input[type=file]'); input.files = dt.files; input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    const files = await waitDb('SELECT f.id, f.name, f.mime, f.message_id FROM crm_message_files f WHERE f.workspace_id=?', [t.workspaceId], (r) => r.length === 1);
    assert.deepEqual([files[0].name, files[0].mime], ['roof-damage.png', 'image/png']);
    const msgs = await q('SELECT body, direction FROM crm_messages WHERE workspace_id=? ORDER BY id', [t.workspaceId]);
    assert.ok(msgs.some((m) => m.body === 'Sent a file') && msgs.some((m) => m.body.startsWith('Picture:')), JSON.stringify(msgs));
    const conv = await one('SELECT conversation_id FROM crm_messages WHERE id=?', [files[0].message_id]);
    for (const [width, mobile] of [[1280, false], [390, true]]) {
      const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
      try {
        await phone.setCookies(t.base, { rh_session: signSession({ uid: t.userId, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: t.projectId });
        const m = await phone.open(`${t.base}/crm/conversations?project=${t.projectId}&c=${conv.conversation_id}`);
        assert.equal(m.overflow, false, `${width}px: sideways scroll ${JSON.stringify(m.offenders)}`);
        assert.equal(await waitFor(phone, `(() => { const i = document.querySelector('.msg-files img'); return i && i.complete && i.naturalWidth > 0; })()`, (v) => v === true), true, 'the picture loads in the thread');
      } finally { await phone.close(); }
    }
  } finally { await t.done(); }
});

test('the contact\'s unsubscribe and resubscribe pages work in a browser, and the new settings pages fit a 390 px phone with no sideways scroll', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    await q(`INSERT INTO crm_workspace_settings (workspace_id, outbound_email, quiet_start, quiet_end, track_opens, sender_email) VALUES (?,1,'00:00','00:00',0,'office@roof.example')`, [t.workspaceId]);
    const c = await crm.createContactTx(t.scope, { name: 'Amy Adams', email: 'amy@example.com' });
    await msg.setConsent(t.scope, { contact_id: c.id, channel: 'email', status: 'granted', source: 'Test form' });
    const conv = await msg.openConversation(t.scope, { contact_id: c.id, channel: 'email' });
    const d = await msg.saveDraft(t.scope, { conversation_id: conv.id, subject: 'Hello', body: 'Hi there' });
    assert.equal((await msg.requestSend(t.scope, { message_id: d.id })).status, 'sent');
    await q('UPDATE crm_messages SET sent_at=DATE_SUB(NOW(), INTERVAL 1 HOUR) WHERE id=?', [d.id]);
    let m = await t.phone.open(`${t.base}/u/${out.unsubscribeToken(d.id)}`);
    assert.equal(m.overflow, false);
    assert.match(await t.phone.evaluate(`document.body.innerText`), /Stop marketing email/);
    await t.phone.evaluate(`document.querySelector('form[action^="/u/"] button').click()`);
    await waitFor(t.phone, `document.body.innerText`, (v) => /You are unsubscribed/.test(v));
    assert.match(await t.phone.evaluate(`document.body.innerText`), /Subscribe again/);
    assert.equal(Number((await one("SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel='email'", [c.id])).suppressed), 1);
    await t.phone.evaluate(`document.querySelector('a[href^="/resub/"]').click()`);
    await waitFor(t.phone, `location.pathname.startsWith('/resub/')`, (v) => v === true);
    await t.phone.evaluate(`document.querySelector('form[action^="/resub/"] button').click()`);
    await waitFor(t.phone, `document.body.innerText`, (v) => /subscribed again/.test(v));
    assert.equal(Number((await one("SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel='email'", [c.id])).suppressed), 0);
    for (const path of ['email-delivery', 'email-delivery?tab=unsubscribe', 'email-delivery?tab=test', 'email-delivery?tab=recheck', 'email-sequences', 'email-library', 'email-library?tab=import', 'email-library?tab=share']) {
      m = await t.phone.open(`${t.base}/crm/${path}${path.includes('?') ? '&' : '?'}project=${t.projectId}`);
      assert.equal(m.overflow, false, `${path}: sideways scroll ${JSON.stringify(m.offenders)}`);
    }
  } finally { await t.done(); }
});
