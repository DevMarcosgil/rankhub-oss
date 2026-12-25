// test/crm.inbox-w21.browser.test.js — W2.1 in a real Chrome: ticking rows shows the bulk bar and closes them, keyboard shortcuts move
// and focus, the thread opens on the New divider, a pasted picture joins the composer (and an over-size one is stopped with the reason),
// the website chat widget's JavaScript API, office-hours note, launcher links and GA4 events run on a page, and the team chat, snippets
// and settings tabs fit a 390 px phone with no sideways scroll. Needs MariaDB and Chrome; skips without Chrome. Fixture data only.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const msg = await import('../src/crm/messaging.js');
const widgets = await import('../src/crm/chat-widget.js');
const w21 = await import('../src/crm/inbox-w21.js');
const { config } = await import('../src/config.js');
const { launchPhone, DEFAULT_CHROME } = await import('../scripts/lib/cdp-phone.mjs');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(resetTables);
const skip = fs.existsSync(DEFAULT_CHROME) ? false : `Chrome not found at ${DEFAULT_CHROME}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let seqUser = 0;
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
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: 'inbox@example.com', password: 'longenough123', workspaceName: 'Inbox Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'inbox.example.com']);
  const projectId = Number(p.insertId); const scope = { workspaceId, projectId, userId, role: 'owner' };
  const convs = [];
  for (const name of ['Amy Alpha', 'Bo Bravo', 'Cy Charlie']) {
    const c = await crm.createContactTx(scope, { name, email: `${name.split(' ')[0].toLowerCase()}@example.com` });
    const v = await msg.openConversation(scope, { contact_id: c.id, channel: 'email' });
    await msg.logInbound(scope, { conversation_id: v.id, subject: 'Roof', body: `First message from ${name}` });
    await msg.logInbound(scope, { conversation_id: v.id, subject: 'Roof', body: `Second message from ${name}` });
    convs.push({ id: v.id, contact: c, name });
  }
  const app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const was = config.appUrl; config.appUrl = base;
  const phone = await launchPhone({ width, height: 900, mobile, scale: 1 });
  await phone.setCookies(base, { rh_session: signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 }), rh_project: projectId });
  const done = async () => { await phone.close(); config.appUrl = was; await app.close(); };
  return { app, base, phone, projectId, workspaceId, userId, scope, convs, done };
}

test('bulk bar: ticking rows shows it with the count, Close applies to exactly the ticked ones, and the page comes back on the same list', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/conversations?project=${t.projectId}`);
    assert.equal(await t.phone.evaluate(`document.querySelector('#inbox-bulk').hidden`), true, 'hidden until something is ticked');
    await t.phone.evaluate(`(() => { const b = [...document.querySelectorAll('input.inbox-check-box')]; b[0].click(); b[1].click(); return b.length; })()`);
    assert.equal(await t.phone.evaluate(`document.querySelector('#inbox-bulk').hidden`), false);
    assert.equal(await t.phone.evaluate(`document.querySelector('#inbox-bulk-count').textContent`), '2 selected');
    const ticked = await t.phone.evaluate(`[...document.querySelectorAll('input.inbox-check-box:checked')].map((b) => Number(b.value))`);
    await t.phone.evaluate(`(() => { const f = document.querySelector('#inbox-bulk form'); f.elements.op.value = 'close'; f.requestSubmit(); })()`);
    const rows = await waitDb('SELECT id, status FROM crm_conversations WHERE workspace_id=?', [t.workspaceId], (r) => r.filter((x) => x.status === 'closed').length === 2);
    assert.deepEqual(rows.filter((x) => x.status === 'closed').map((x) => Number(x.id)).sort(), ticked.sort(), 'only the ticked ones');
    await waitFor(t.phone, `document.querySelectorAll('input.inbox-check-box').length`, (n) => n === 1);
    assert.equal(await t.phone.evaluate(`document.querySelectorAll('input.inbox-check-box').length`), 1, 'the closed ones left the open list');
  } finally { await t.done(); }
});

test('keyboard shortcuts move between threads, focus the reply box and show the help; typing in a box never triggers them', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/conversations?project=${t.projectId}&c=${t.convs[2].id}`);
    const key = (k, target = 'document') => `${target}.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', bubbles: true }))`;
    const at = await t.phone.evaluate(`new URL(location.href).searchParams.get('c')`);
    await t.phone.evaluate(key('?'));
    assert.equal(await t.phone.evaluate(`document.querySelector('#shortcut-help').classList.contains('on')`), true);
    await t.phone.evaluate(key('r'));
    assert.equal(await t.phone.evaluate(`document.activeElement && document.activeElement.name`), 'body', 'r focuses the message box');
    await t.phone.evaluate(`document.querySelector('textarea[name=body]').dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }))`);
    await sleep(500);
    assert.equal(await t.phone.evaluate(`new URL(location.href).searchParams.get('c')`), at, 'j typed in the box does nothing');
    await t.phone.evaluate(`document.activeElement.blur()`);
    await t.phone.evaluate(key('j'));
    const moved = await waitFor(t.phone, `new URL(location.href).searchParams.get('c')`, (v) => v && v !== at);
    assert.notEqual(moved, at, 'j goes to the next conversation');
    await t.phone.evaluate(key('k'));
    assert.equal(await waitFor(t.phone, `new URL(location.href).searchParams.get('c')`, (v) => v === at), at, 'k goes back');
  } finally { await t.done(); }
});

test('rapid j then j from the newest thread opens the third, not the second', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/conversations?project=${t.projectId}&c=${t.convs[2].id}`);
    const want = String(t.convs[0].id);
    await t.phone.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));`);
    const settled = `(() => { const c = new URL(location.href).searchParams.get('c'); const a = document.querySelector('.inbox-items li.active > a'); const ac = a ? new URL(a.href, location.href).searchParams.get('c') : null; return (c === '${want}' && ac === '${want}') ? c : (c + ':' + ac); })()`;
    assert.equal(await waitFor(t.phone, settled, (v) => v === want), want, 'two quick j presses land on the oldest thread, and the list marks it active');
  } finally { await t.done(); }
});

test('rapid j then k from the middle thread returns to that thread', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/conversations?project=${t.projectId}&c=${t.convs[1].id}`);
    const want = String(t.convs[1].id);
    await t.phone.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));`);
    const settled = `(() => { const c = new URL(location.href).searchParams.get('c'); const a = document.querySelector('.inbox-items li.active > a'); const ac = a ? new URL(a.href, location.href).searchParams.get('c') : null; return (c === '${want}' && ac === '${want}') ? c : (c + ':' + ac); })()`;
    assert.equal(await waitFor(t.phone, settled, (v) => v === want), want, 'j then k returns to the starting thread, and the list marks it active');
  } finally { await t.done(); }
});

test('a non-HTML fetch is not swapped into the pane; the thread is loaded by a full navigation', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/conversations?project=${t.projectId}&c=${t.convs[2].id}`);
    const want = String(t.convs[1].id);
    await t.phone.evaluate(`(() => {
      window.fetch = function () {
        const html = '<!doctype html><html><body><main class="content"><p id="should-not-swap">SHOULD-NOT-SWAP</p></main></body></html>';
        return Promise.resolve(new Response(html, { status: 200, headers: { 'content-type': 'application/json' } }));
      };
    })()`);
    await t.phone.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }))`);
    const settled = `(() => {
      const leak = !!(document.getElementById('should-not-swap') || (document.body && document.body.textContent && document.body.textContent.indexOf('SHOULD-NOT-SWAP') >= 0));
      const c = new URL(location.href).searchParams.get('c');
      const a = document.querySelector('.inbox-items li.active > a');
      const ac = a ? new URL(a.href, location.href).searchParams.get('c') : null;
      return (!leak && c === '${want}' && ac === '${want}') ? 'ok' : JSON.stringify({ leak: leak, c: c, ac: ac });
    })()`;
    assert.equal(await waitFor(t.phone, settled, (v) => v === 'ok'), 'ok', 'JSON is not painted into the thread pane');
  } finally { await t.done(); }
});

test('j does not pushState or fetch a link that leaves this origin', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/conversations?project=${t.projectId}&c=${t.convs[2].id}`);
    const start = String(t.convs[2].id);
    await t.phone.evaluate(`(() => {
      window.__inboxNav = { pushed: [], fetched: [] };
      history.pushState = function (s, title, url) { window.__inboxNav.pushed.push(String(url)); };
      window.fetch = function (url) { window.__inboxNav.fetched.push(String(url)); return Promise.resolve(new Response('', { status: 200, headers: { 'content-type': 'text/html' } })); };
      const items = [...document.querySelectorAll('.inbox-items li > a')];
      items[1].setAttribute('href', 'https://example.com/');
    })()`);
    await t.phone.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }))`);
    await sleep(500);
    const state = await t.phone.evaluate(`({ c: new URL(location.href).searchParams.get('c'), origin: location.origin, nav: window.__inboxNav })`);
    assert.equal(state.c, start, 'stays on the current thread');
    assert.equal((state.nav.pushed || []).some((u) => String(u).indexOf('example.com') >= 0), false, 'does not pushState to another origin');
    assert.equal((state.nav.fetched || []).some((u) => String(u).indexOf('example.com') >= 0), false, 'does not fetch another origin');
  } finally { await t.done(); }
});

test('a thread opens on the New divider before the first unread message, and not again once it has been read', { skip }, async () => {
  const t = await boot();
  try {
    const id = t.convs[0].id;
    await t.phone.open(`${t.base}/crm/conversations?project=${t.projectId}&c=${id}`);
    const first = await t.phone.evaluate(`(() => { const d = document.querySelector('#new-divider'); if (!d) return null; const r = d.getBoundingClientRect(); return { top: r.top >= 0 && r.bottom <= innerHeight, next: d.nextElementSibling && d.nextElementSibling.textContent.includes('First message') }; })()`);
    assert.ok(first, 'a New divider is drawn'); assert.equal(first.next, true, 'it sits before the first unread message'); assert.equal(first.top, true, 'and is scrolled into view');
    await t.phone.open(`${t.base}/crm/conversations?project=${t.projectId}&c=${id}`);
    assert.equal(await t.phone.evaluate(`!!document.querySelector('#new-divider')`), false, 'read now, so no divider');
  } finally { await t.done(); }
});

test('composer: a pasted picture joins the attachments; a file over the channel limit is stopped with the reason and Save draft is disabled', { skip }, async () => {
  const t = await boot();
  try {
    await t.phone.open(`${t.base}/crm/conversations?project=${t.projectId}&c=${t.convs[0].id}`);
    const pasted = await t.phone.evaluate(`(() => {
      const ta = document.querySelector('textarea[name=body]'); const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'roof.png', { type: 'image/png' }));
      ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
      const fi = document.querySelector('input[name=attachments]'); return { files: fi.files.length, note: document.querySelector('.composer-files').textContent }; })()`);
    assert.equal(pasted.files, 1); assert.match(pasted.note, /roof\.png/);
    const big = await t.phone.evaluate(`(() => {
      const fi = document.querySelector('input[name=attachments]'); const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(21 * 1048576)], 'huge.pdf', { type: 'application/pdf' })); fi.files = dt.files; fi.dispatchEvent(new Event('change', { bubbles: true }));
      return { bad: document.querySelector('.composer-files .bad') && document.querySelector('.composer-files .bad').textContent, disabled: document.querySelector('button[value=draft]').disabled }; })()`);
    assert.match(big.bad, /huge\.pdf is over the limit/); assert.equal(big.disabled, true);
    // Full view and inline reply
    await t.phone.evaluate(`document.querySelector('[data-composer-full]').click()`);
    assert.equal(await t.phone.evaluate(`document.querySelector('form.composer').classList.contains('composer-full')`), true);
    await t.phone.evaluate(`document.querySelector('[data-composer-full]').click()`);
    await t.phone.evaluate(`document.querySelector('[data-reply-to]').click()`);
    assert.equal(await t.phone.evaluate(`document.querySelector('input[name=subject]').value`), 'Re: Roof', 'Reply fills the subject');
    assert.equal(await t.phone.evaluate(`document.querySelector('input[name=cc]') !== null && document.querySelector('input[name=bcc]') !== null`), true, 'CC and BCC are on the email composer');
  } finally { await t.done(); }
});

test('website chat widget on a page: the JavaScript API, label override, offline note by office hours, launcher links, GA4 events and the counts', { skip }, async () => {
  const t = await boot();
  try {
    const w = await widgets.saveWidget(t.scope, { name: 'Main', greeting: 'Hi there', color: '#1f6feb', mode: 'all_in_one', booking_url: 'https://cal.example.com/me', call_phone: '859-555-0142' });
    const closedDay = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][(new Date().getUTCDay() + 3) % 7];
    await widgets.saveWidget(t.scope, { widget_id: w.id, name: 'Main', greeting: 'Hi there', color: '#1f6feb', mode: 'all_in_one', enabled: '1', booking_url: 'https://cal.example.com/me', call_phone: '859-555-0142', settings_form: '1', office_on: '1', office_tz: 'UTC', [`office_${closedDay}`]: '09:00-10:00', offline_message: 'We are away, leave a note', sms_phone: '859-555-0142', whatsapp_phone: '+1 859 555 0142', facebook_url: 'https://facebook.com/example', instagram_url: 'https://instagram.com/example', ga4: '1', sound: '1' });
    await t.phone.open(`${t.base}/login`);
    await t.phone.evaluate(`(() => { window.dataLayer = []; window.__loaded = 0; window.addEventListener('rhchat:loaded', () => { window.__loaded += 1; }); const s = document.createElement('script'); s.src = ${JSON.stringify(`${t.base}/wc/${w.token}/widget.js`)}; s.async = true; document.body.appendChild(s); return 1; })()`);
    assert.equal(await waitFor(t.phone, `typeof window.rhChat === 'object' && window.__loaded`, (v) => v === 1), 1, 'the loaded event fired once');
    assert.equal(await t.phone.evaluate(`window.rhChat.isActive()`), false);
    await t.phone.evaluate(`window.rhChat.setLabel('Ask us')`);
    assert.equal(await t.phone.evaluate(`document.querySelector('.rhchat-b').textContent`), 'Ask us');
    await t.phone.evaluate(`window.rhChat.open()`);
    assert.equal(await t.phone.evaluate(`window.rhChat.isActive() && getComputedStyle(document.querySelector('.rhchat-p')).display !== 'none'`), true, 'open() opens the panel');
    assert.equal(await t.phone.evaluate(`window.rhChat.isOnline()`), false, 'closed today');
    const off = await t.phone.evaluate(`(() => { const b = document.querySelector('.rhchat-off'); return b && b.checkVisibility() ? b.textContent : null; })()`);
    assert.equal(off, 'We are away, leave a note');
    const links = await t.phone.evaluate(`[...document.querySelectorAll('.rhchat-t2 a')].map((a) => a.getAttribute('href'))`);
    for (const h of ['sms:8595550142', 'https://wa.me/18595550142', 'https://facebook.com/example', 'https://instagram.com/example', 'https://cal.example.com/me', 'tel:8595550142']) assert.ok(links.includes(h), `${h} in ${links}`);
    assert.ok((await t.phone.evaluate(`window.dataLayer.map((d) => d.event)`)).includes('rankhub_chat_opened'), 'GA4 event pushed');
    await t.phone.evaluate(`window.rhChat.close()`);
    assert.equal(await t.phone.evaluate(`window.rhChat.isActive()`), false);
    const ev = await waitDb("SELECT kind, COUNT(*) AS n FROM crm_chat_events WHERE widget_id=? GROUP BY kind", [w.id], (r) => r.length === 2);
    assert.deepEqual(Object.fromEntries(ev.map((e) => [e.kind, Number(e.n)])), { load: 1, open: 1 });
    // a visitor sends a message from the page, and it reaches the inbox with the source
    await t.phone.evaluate(`window.rhChat.open()`);
    await t.phone.evaluate(`(() => { const ta = document.querySelector('.rhchat-p textarea'); ta.value = 'Do you fix flat roofs?'; document.querySelector('.rhchat-i button').click(); })()`);
    const m = await waitDb("SELECT source_type, source_name, body FROM crm_messages WHERE channel='chat' AND direction='inbound' AND workspace_id=?", [t.workspaceId], (r) => r.length === 1);
    assert.deepEqual([m[0].source_type, m[0].source_name, m[0].body], ['widget', 'Main', 'Do you fix flat roofs?']);
  } finally { await t.done(); }
});

test('phone width: inbox with a thread, Snippets, Team chat and Settings fit 390 px with no sideways scroll', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    await msg.saveTemplate(t.scope, { name: 'Quote follow-up', channel: 'sms', body: 'Hi, just checking in on the quote we sent last week.' });
    await w21.saveFolder(t.scope, { name: 'Quotes' });
    await widgets.saveWidget(t.scope, { name: 'Main', greeting: 'Hi', color: '#1f6feb', mode: 'chat' });
    seqUser += 1;
    const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `rep${seqUser}@example.com`, 'Riley Rep', hashPassword('longenough123'), 'member']);
    const chat = await w21.openDirect(t.scope, { user_id: Number(r.insertId) });
    await w21.sendChatMessage(t.scope, { chat_id: chat.id, body: 'A fairly long message to make sure the chat bubble wraps and does not push the page sideways on a phone screen.' });
    for (const url of [`/crm/conversations?project=${t.projectId}`, `/crm/conversations?project=${t.projectId}&c=${t.convs[0].id}`, `/crm/conversations?project=${t.projectId}&tab=snippets`, `/crm/conversations?project=${t.projectId}&tab=team&chat=${chat.id}`, `/crm/conversations?project=${t.projectId}&tab=settings`]) {
      const m = await t.phone.open(`${t.base}${url}`);
      assert.equal(m.overflow, false, `${url}: sideways scroll ${JSON.stringify(m.offenders)}`);
    }
    // the team chat shows the message and the send box works from the phone
    await t.phone.open(`${t.base}/crm/conversations?project=${t.projectId}&tab=team&chat=${chat.id}`); // the loop above ended on the Settings tab
    await t.phone.evaluate(`(() => { const f = document.querySelector('form input[name=action][value=chat-send]').form; f.elements.body.value = 'Got it, calling now'; f.requestSubmit(); })()`);
    const rows = await waitDb('SELECT body FROM crm_team_chat_messages WHERE workspace_id=? ORDER BY id', [t.workspaceId], (x) => x.length === 2);
    assert.equal(rows[1].body, 'Got it, calling now');
    assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_team_chat_members WHERE chat_id=?', [chat.id])).n), 2);
  } finally { await t.done(); }
});
