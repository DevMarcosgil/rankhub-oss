// test/crm.inbox-w21.pure.test.js — W2.1 (GHL parity: conversations inbox, chat widget, snippets, team chat, attachments). No database.
// Filter groups, bulk input, CC/BCC, attachment limits, signed links, widget settings and office hours, the widget script run against a
// small fake page, thread cards, the partials rendered with sample data, and the MCP tools. Names and addresses are fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';
import path from 'node:path';

const R = await import('../src/crm/inbox-rules-w21.js');
const C = await import('../src/crm/chat-rules-w21.js');
const { cleanFilters, describeFilters, INBOX_FILTERS } = await import('../src/crm/view-rules.js');
const { widgetScript } = await import('../src/crm/chat-widget-script.js');
const { answerLines, sortCards } = await import('../src/crm/thread-cards.js');
const { summarizeChats } = await import('../src/crm/inbox-w21.js');
const { cleanMailbox } = await import('../src/crm/personal-mailbox.js');
const { MCP_TOOLS, R14_TOOLS, toRestCall } = await import('../src/api/mcp-tools.js');
const root = path.resolve(import.meta.dirname, '..');

test('filter groups: only known fields and values survive, repeats go, six at most, text and list forms agree', () => {
  assert.deepEqual(R.cleanConds('channel:sms;tag:Hot;unread:1;bogus:1;channel:fax;assigned:me;assigned:abc;direction:in;direction:up'),
    [{ f: 'channel', v: 'sms' }, { f: 'tag', v: 'hot' }, { f: 'unread', v: '1' }, { f: 'assigned', v: 'me' }, { f: 'direction', v: 'in' }]);
  assert.deepEqual(R.cleanConds([{ f: 'status', v: 'closed' }, { f: 'status', v: 'closed' }, { f: 'follower', v: 'me' }, { f: 'mention', v: 'you' }]), [{ f: 'status', v: 'closed' }, { f: 'follower', v: 'me' }]);
  assert.equal(R.cleanConds(Array.from({ length: 12 }, (_, i) => `tag:t${i}`).join(';')).length, R.MAX_CONDS);
  assert.equal(R.condsToText(R.cleanConds('channel:sms;tag:x')), 'channel:sms;tag:x');
  assert.equal(R.cleanMatch('any'), 'any'); assert.equal(R.cleanMatch('whatever'), 'all');
  assert.equal(R.cleanSort('oldest'), 'oldest'); assert.equal(R.cleanSort('; DROP TABLE'), 'newest');
  assert.equal(R.cleanDirection('in'), 'in'); assert.equal(R.cleanDirection('x'), '');
});

test('saved views carry the new filters, and an empty input stays the old shape', () => {
  assert.deepEqual(cleanFilters({}), { filter: 'all' });
  const f = cleanFilters({ filter: 'unread', direction: 'in', follower: 'me', mention: 'me', conds: 'channel:sms;tag:vip', match: 'any', sort: 'name' });
  assert.deepEqual(f, { filter: 'unread', direction: 'in', follower: 'me', mention: 'me', conds: 'channel:sms;tag:vip', match: 'any', sort: 'name' });
  assert.deepEqual(cleanFilters({ filter: 'all', direction: 'sideways', follower: 'you', mention: '1', conds: 'x:y', sort: 'newest' }), { filter: 'all' });
  assert.match(describeFilters(f), /last message from the contact/); assert.match(describeFilters(f), /any of: channel sms, tag vip/);
  assert.ok(INBOX_FILTERS.includes('deleted'));
});

test('bulk input: a known op, 1 to 200 whole ids, an assignee only for assign', () => {
  assert.deepEqual(R.cleanBulk({ op: 'close', ids: '3, 4 ,4,x,-1' }).value, { op: 'close', ids: [3, 4], assignee: undefined });
  assert.deepEqual(R.cleanBulk({ op: 'assign', ids: [7], assigned_to: '9' }).value, { op: 'assign', ids: [7], assignee: 9 });
  assert.equal(R.cleanBulk({ op: 'assign', ids: [7], assigned_to: '' }).value.assignee, null);
  assert.ok(R.cleanBulk({ op: 'assign', ids: [7], assigned_to: 'bob' }).error);
  assert.ok(R.cleanBulk({ op: 'explode', ids: [1] }).error); assert.ok(R.cleanBulk({ op: 'read', ids: [] }).error);
  assert.ok(R.cleanBulk({ op: 'read', ids: Array.from({ length: 201 }, (_, i) => i + 1) }).error);
});

test('CC and BCC: a clean list, lower-cased, no repeats; one bad address refuses the lot', () => {
  assert.deepEqual(R.parseAddressList('A@Example.com, b@example.com; a@example.com').value, ['a@example.com', 'b@example.com']);
  assert.deepEqual(R.parseAddressList('').value, []);
  assert.match(R.parseAddressList('a@example.com, nope', 'BCC').error, /BCC: "nope"/);
  assert.ok(R.parseAddressList(Array.from({ length: 11 }, (_, i) => `u${i}@example.com`).join(',')).error);
  assert.ok(R.parseAddressList('a@example.com>').error);
});

test('attachment limits per channel: counts, sizes, texts take pictures and PDFs, chat takes none', () => {
  const mb = (n) => n * 1048576;
  assert.equal(R.attachmentError('email', [{ name: 'a.pdf', size: mb(5) }, { name: 'b.docx', size: mb(5) }]), null);
  assert.match(R.attachmentError('email', [{ name: 'big.pdf', size: mb(21) }]), /big\.pdf is 21 MB/);
  assert.match(R.attachmentError('email', [{ name: 'a.pdf', size: mb(15) }, { name: 'b.pdf', size: mb(15) }]), /Together/);
  assert.match(R.attachmentError('email', Array.from({ length: 11 }, (_, i) => ({ name: `f${i}.pdf`, size: 10 }))), /up to 10/);
  assert.equal(R.attachmentError('sms', [{ name: 'roof.jpg', size: mb(4) }]), null);
  assert.match(R.attachmentError('sms', [{ name: 'roof.jpg', size: mb(6) }]), /5 MB each/);
  assert.match(R.attachmentError('sms', [{ name: 'quote.docx', size: 100 }]), /pictures .* and PDFs only/);
  assert.match(R.attachmentError('whatsapp', [{ name: 'x.zip', size: 10 }]), /PDFs only/);
  assert.match(R.attachmentError('chat', [{ name: 'a.png', size: 10 }]), /text only/);
  assert.match(R.attachmentError('email', [{ name: 'empty.pdf', size: 0 }]), /empty/);
  assert.equal(R.attachmentError('email', []), null);
});

test('signed links: right kind, right id, before expiry; tampering, the wrong kind and old links fail', () => {
  const exp = Math.floor(Date.now() / 1000) + 600;
  const t = R.signLink('s3cret', 'up', 42, exp);
  assert.deepEqual(R.verifyLink('s3cret', 'up', t), { ok: true, id: 42, exp });
  assert.equal(R.verifyLink('s3cret', 'dl', t).ok, false, 'an upload link is not a download link');
  assert.equal(R.verifyLink('other', 'up', t).ok, false);
  assert.equal(R.verifyLink('s3cret', 'up', t.replace(/^42/, '43')).ok, false, 'another file id');
  assert.equal(R.verifyLink('s3cret', 'up', `${t}x`).ok, false);
  assert.equal(R.verifyLink('s3cret', 'up', 'garbage').status, 401);
  const old = R.signLink('s3cret', 'up', 42, Math.floor(Date.now() / 1000) - 5);
  assert.equal(R.verifyLink('s3cret', 'up', old).status, 410);
});

test('message source labels read in plain words and never trust the name', () => {
  assert.equal(R.sourceLabel({ source_type: 'workflow', source_name: 'New lead follow-up' }), 'Sent by workflow "New lead follow-up"');
  assert.equal(R.sourceLabel({ source_type: 'campaign', source_name: '' }), 'Sent by a campaign');
  assert.equal(R.sourceLabel({ source_type: '', campaign_id: 5 }), 'Sent by a campaign');
  assert.equal(R.sourceLabel({ source_type: 'person' }), '');
  assert.equal(R.sourceLabel({ source_type: 'webhook', source_name: 'Zapier' }), 'Added by inbound webhook "Zapier"');
  assert.deepEqual(R.cleanSource('api', 'key\nname'), { source_type: 'api', source_name: 'key name' });
  assert.deepEqual(R.cleanSource('hax', 'x'), { source_type: '', source_name: 'x' });
});

test('snippet access: shared for all, personal for its author, owners and admins see all; search covers name, subject and text', () => {
  const shared = { shared: 1, owner_id: 2 }; const mine = { shared: 0, owner_id: 7 };
  assert.ok(R.snippetVisible(shared, 9, 'member')); assert.ok(!R.snippetVisible(mine, 9, 'member'));
  assert.ok(R.snippetVisible(mine, 7, 'member')); assert.ok(R.snippetVisible(mine, 1, 'admin')); assert.ok(R.snippetVisible(mine, 1, 'owner'));
  assert.ok(R.canEditSnippet(shared, 2, 'member')); assert.ok(!R.canEditSnippet(shared, 3, 'member')); assert.ok(R.canEditSnippet(shared, 3, 'admin'));
  assert.ok(!R.canEditSnippet({ shared: 1, owner_id: null }, 3, 'member'));
  assert.ok(R.snippetMatches({ name: 'Roof leak', subject: '', body: 'x' }, 'LEAK')); assert.ok(R.snippetMatches({ name: 'a', subject: 'Estimate', body: 'x' }, 'estim'));
  assert.ok(R.snippetMatches({ name: 'a', subject: '', body: 'Call us at 859' }, '859')); assert.ok(!R.snippetMatches({ name: 'a', subject: '', body: 'b' }, 'zzz'));
});

test('first unread: the first inbound message after the read position, never a note or our own reply', () => {
  const m = [{ id: 1, direction: 'inbound' }, { id: 2, direction: 'outbound' }, { id: 3, direction: 'note' }, { id: 4, direction: 'inbound' }, { id: 5, direction: 'inbound' }];
  assert.equal(R.firstUnreadId(m, 0), 1); assert.equal(R.firstUnreadId(m, 1), 4); assert.equal(R.firstUnreadId(m, 5), null); assert.equal(R.firstUnreadId([], 0), null);
});

test('team chat input: a body is plain text under the cap; members exclude yourself and stay under 30; the pair key is stable', () => {
  assert.ok(R.cleanChatBody('   ').error); assert.ok(R.cleanChatBody('x'.repeat(R.MAX_CHAT_BODY + 1)).error); assert.equal(R.cleanChatBody(' hi\r\nthere ').value, 'hi\nthere');
  assert.deepEqual(R.cleanMemberIds('3,4,3,1', 1).value, [3, 4]); assert.ok(R.cleanMemberIds('1', 1).error); assert.ok(R.cleanMemberIds(Array.from({ length: 31 }, (_, i) => i + 2), 1).error);
  assert.equal(R.pairKey(9, 4), R.pairKey(4, 9)); assert.equal(R.pairKey(9, 4), '4-9');
});

test('shortcuts are listed once each', () => { const keys = R.SHORTCUTS.map((s) => s.key); assert.equal(new Set(keys).size, keys.length); for (const k of ['j', 'k', 'r', 'u']) assert.ok(keys.includes(k)); });

test('widget settings: office hours, words, launcher links, custom fields; a bad value names itself', () => {
  const ok = C.cleanSettings({ office_on: '1', office_tz: 'America/New_York', office_mon: '9:00-17:00', office_sat: '10:00-12:00', offline_message: 'Back at 9 <b>', intro: ' Hi there ', thanks: 'Thanks!', sms_phone: '(859) 555-0142', whatsapp_phone: '+1 859 555 0142', facebook_url: 'https://www.facebook.com/example', instagram_url: 'https://instagram.com/example', form_fields: ['roof_age', 'Source', 'roof_age'], sound: '1', ga4: '1' });
  assert.deepEqual(ok.value.office, { on: true, tz: 'America/New_York', days: { mon: '09:00-17:00', sat: '10:00-12:00' } });
  assert.equal(ok.value.offline_message, 'Back at 9 b'); assert.equal(ok.value.intro, 'Hi there');
  assert.deepEqual(ok.value.fields, ['roof_age', 'source']); assert.equal(ok.value.sound, true); assert.equal(ok.value.ga4, true);
  for (const bad of [{ office_tz: 'Mars/Base' }, { office_on: '1' }, { office_on: '1', office_mon: '17:00-09:00' }, { office_mon: '9-5' }, { facebook_url: 'http://facebook.com/x' }, { facebook_url: 'https://evil.example/x' }, { instagram_url: 'https://instagram.com.evil.example' }, { sms_phone: 'call me' }, { form_fields: 'a,b,c,d,e,f' }, { form_fields: 'Bad Key!' }, { intro: 'x'.repeat(201) }]) assert.ok(C.cleanSettings(bad).error, JSON.stringify(bad));
  assert.deepEqual(C.parseSettings('not json').fields, []); assert.equal(C.parseSettings(JSON.stringify({ booking_url: '', w21: ok.value })).office.on, true);
  assert.equal(C.parseSettings(JSON.stringify({ w21: { office: { on: true, tz: 'Nope/Zone', days: { mon: '09:00-17:00' } } } })).office.on, false, 'a stored bad value falls back to the empty settings');
});

test('office hours: open inside the window, closed outside it and on a day with none, in the zone given', () => {
  const office = { on: true, tz: 'America/New_York', days: { mon: '09:00-17:00' } };
  assert.equal(C.officeOpen(office, Date.parse('2026-11-02T15:00:00Z')), true, 'Monday 10:00 in New York');
  assert.equal(C.officeOpen(office, Date.parse('2026-11-02T13:00:00Z')), false, 'Monday 08:00 in New York');
  assert.equal(C.officeOpen(office, Date.parse('2026-11-02T22:00:00Z')), false, 'Monday 17:00 sharp is closed');
  assert.equal(C.officeOpen(office, Date.parse('2026-11-03T15:00:00Z')), false, 'Tuesday has no hours');
  assert.equal(C.officeOpen({ on: false }, 0), true); assert.equal(C.officeOpen(null, 0), true);
  assert.equal(C.officeOpen({ on: true, tz: 'Pacific/Auckland', days: { tue: '09:00-17:00' } }, Date.parse('2026-11-02T22:00:00Z')), true, 'Tuesday 11:00 in Auckland');
});

test('ready-made looks all pass the same checks as a typed widget; an unknown key is refused', () => {
  assert.ok(C.PRESETS.length >= 4);
  for (const p of C.PRESETS) { const v = C.presetValues(p.key); assert.ok(v.value, p.key); assert.match(v.value.color, /^#[0-9a-f]{6}$/); }
  assert.ok(C.presetValues('nope').error);
});

test('spam flags: a filled hidden field or several links is held, ordinary text is not', () => {
  assert.equal(C.flagReason('hello', { honeypot: true }), 'honeypot'); assert.equal(C.flagReason('see http://a.example http://b.example www.c.example'), 'links');
  assert.equal(C.flagReason('Do you do flat roofs? See https://example.com/photo'), ''); assert.equal(C.flagReason('hi'), '');
});

// ---------- the widget script, run against a small fake page ----------
function fakePage(search = {}) {
  const made = [];
  const node = (tag) => {
    const n = { tag, children: [], style: {}, className: '', attrs: {}, listeners: {}, value: '', textContent: '', disabled: false, parentNode: null,
      classList: { toggle: (c, on) => { const set = new Set(n.className.split(/\s+/).filter(Boolean)); (on ? set.add(c) : set.delete(c)); n.className = [...set].join(' '); }, add(c) { this.toggle(c, true); } },
      appendChild(c) { c.parentNode = n; n.children.push(c); return c; }, removeChild(c) { n.children = n.children.filter((x) => x !== c); return c; }, insertBefore(c) { c.parentNode = n; n.children.unshift(c); return c; },
      setAttribute(k, v) { n.attrs[k] = v; }, getAttribute(k) { return k in n.attrs ? n.attrs[k] : null; }, addEventListener(e, f) { (n.listeners[e] = n.listeners[e] || []).push(f); }, focus() {}, querySelectorAll() { return []; } };
    made.push(n); return n;
  };
  const posts = [];
  const events = [];
  const win = { __proto__: null, localStorage: { getItem: () => null, setItem() {} }, dispatchEvent: (e) => { events.push(e.type); return true; }, addEventListener() {}, location: { href: 'https://site.example/page' } };
  win.window = win;
  const doc = { head: node('head'), body: node('body'), currentScript: { src: 'https://app.example/wc/' + 'a'.repeat(32) + '/widget.js', getAttribute: (k) => (k === 'data-label' ? search.label || null : null) }, querySelector: () => null, createElement: node, createTextNode: (t) => ({ tag: '#text', textContent: t, children: [] }) };
  const ctx = vm.createContext({ window: win, document: doc, location: win.location, URL, console, setInterval: () => 1, clearInterval() {}, Date, Intl, JSON, Object, Array, String, Number, Math, Promise, CustomEvent: class { constructor(t, d) { this.type = t; this.detail = d && d.detail; } },
    fetch: async (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => ({}) }; } });
  return { ctx, win, doc, posts, events, made };
}
test('widget script: the public API exists, label can be replaced, loaded fires, counts are posted, GA4 is off unless asked', async () => {
  const cfg = { token: 'a'.repeat(32), greeting: 'Hi', color: '#112233', mode: 'all_in_one', sms_phone: '(859) 555-0142', whatsapp_phone: '+1 859 555 0142', facebook_url: 'https://facebook.com/x', instagram_url: 'https://instagram.com/x', booking_url: 'https://cal.example.com/me', phone: '859-555-0142',
    office: { on: true, tz: 'America/New_York', days: { mon: '09:00-17:00' } }, fields: [{ key: 'roof_age', label: 'Roof age' }], sound: true, ga4: false };
  const page = fakePage({ label: 'Ask us' });
  let loaded = null; page.win.rhChatOnLoad = (api) => { loaded = api; };
  vm.runInContext(widgetScript(cfg), page.ctx);
  await new Promise((r) => setImmediate(r));
  const api = page.win.rhChat;
  for (const k of ['open', 'close', 'toggle', 'isActive', 'isOnline', 'setLabel', 'on', 'off']) assert.equal(typeof api[k], 'function', k);
  assert.ok(api.widgets['a'.repeat(32)] && loaded === api.widgets['a'.repeat(32)], 'per-widget handle and the onload callback');
  assert.equal(api.isActive(), false); api.open(); assert.equal(api.isActive(), true); api.close(); assert.equal(api.isActive(), false);
  const labels = []; api.on('open', () => labels.push('open')); api.open(); assert.deepEqual(labels, ['open']);
  assert.ok(page.events.includes('rhchat:loaded') && page.events.includes('rhchat:open'));
  const btn = page.doc.body.children.find((c) => c.tag === 'button'); assert.equal(btn.textContent, 'Ask us', 'data-label on the script tag replaces the label');
  api.setLabel('Chat now'); assert.equal(btn.textContent, 'Chat now');
  const kinds = page.posts.map((p) => p.body.kind).filter(Boolean); assert.ok(kinds.includes('load') && kinds.includes('open'));
  assert.ok(page.posts.every((p) => /\/wc\/a{32}\/(event|messages|poll)$/.test(p.url)));
  // launcher tabs (all-in-one): text, WhatsApp, Facebook, Instagram, booking, call
  const tabs = []; const walk = (n) => { if (n.tag === 'a' && n.attrs && n.href) tabs.push(n.href); n.children.forEach(walk); }; walk(page.doc.body);
  for (const h of ['sms:8595550142', 'https://wa.me/18595550142', 'https://facebook.com/x', 'https://instagram.com/x', 'https://cal.example.com/me', 'tel:8595550142']) assert.ok(tabs.includes(h), `${h} in ${tabs.join(' ')}`);
});
test('widget script: with GA4 on it calls gtag or pushes to the dataLayer; with it off it does neither', async () => {
  for (const ga4 of [true, false]) {
    const page = fakePage(); const calls = []; page.win.gtag = (...a) => calls.push(a);
    vm.runInContext(widgetScript({ token: 'b'.repeat(32), greeting: 'Hi', color: '#112233', ga4 }), page.ctx);
    page.win.rhChat.open();
    assert.equal(calls.length > 0, ga4); if (ga4) assert.deepEqual(calls[0].slice(0, 2), ['event', 'rankhub_chat_opened']);
  }
});
test('widget script: no code path writes HTML, the office hours function is embedded whole, settings text is escaped', () => {
  const js = widgetScript({ token: 'c'.repeat(32), greeting: 'Hi </script>', color: '#112233', offline_message: '</script><img src=x onerror=alert(1)>', intro: 'a b', fields: [{ key: 'k', label: '</script>' }], office: { on: true, tz: 'UTC', days: {} } });
  assert.doesNotThrow(() => new vm.Script(js));
  assert.ok(!js.includes('</script') && !js.includes(' ') && !/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/.test(js));
  assert.match(js, /function officeOpen\(office, nowMs\)/);
  // W2.2 D-A2-078: a visitor may record a voice note, but only when the widget is set up for it, and only after pressing the button. There is still no voice AI.
  assert.ok(!/speech|voice ai/i.test(js) && js.includes('"voice":false'));
});

test('thread cards: form answers use the form\'s own labels, unknown keys keep their key, lists are joined, empties dropped; cards sort by time', () => {
  assert.deepEqual(answerLines([{ key: 'age', label: 'Roof age' }], { age: '12 years', extra: ['a', 'b'], blank: '  ', n: 5 }),
    [{ label: 'Roof age', value: '12 years' }, { label: 'extra', value: 'a, b' }, { label: 'n', value: '5' }]);
  assert.deepEqual(answerLines(null, null), []);
  assert.deepEqual(sortCards([{ at: '2026-11-03T00:00:00Z', n: 'b' }, { at: '2026-11-01T00:00:00Z', n: 'a' }]).map((c) => c.n), ['a', 'b']);
});

test('widget insights: chats, answered ones and the average first reply per widget', () => {
  const m = summarizeChats([{ widget_id: 1, first_in: '2026-11-01T10:00:00Z', first_out: '2026-11-01T10:02:00Z' }, { widget_id: 1, first_in: '2026-11-01T11:00:00Z', first_out: '2026-11-01T11:06:00Z' }, { widget_id: 1, first_in: '2026-11-01T12:00:00Z', first_out: null }, { widget_id: 2, first_in: '2026-11-01T12:00:00Z', first_out: null }]);
  assert.deepEqual(m.get(1), { chats: 3, answered: 2, total_seconds: 480, timed: 2 }); assert.deepEqual(m.get(2), { chats: 1, answered: 0, total_seconds: 0, timed: 0 });
});

test('personal mailbox form: a real address and server name, a port, a password; nothing else is kept', () => {
  assert.deepEqual(cleanMailbox({ address: ' Me@Example.com ', host: 'IMAP.Example.com', password: 'app-pass' }).value, { address: 'me@example.com', host: 'imap.example.com', port: 993, username: 'me@example.com', password: 'app-pass' });
  for (const bad of [{ address: 'nope', host: 'imap.example.com', password: 'x' }, { address: 'a@example.com', host: '10.0.0.1', password: 'x' }, { address: 'a@example.com', host: 'localhost', password: 'x' }, { address: 'a@example.com', host: 'imap.example.com', port: 70000, password: 'x' }, { address: 'a@example.com', host: 'imap.example.com', password: '' }]) assert.ok(cleanMailbox(bad).error, JSON.stringify(bad));
});

// ---------- the partials, rendered with sample data ----------
const render = (file, locals) => ejs.renderFile(path.join(root, file), { tr, fmt: (v) => String(v), qs: (o) => new URLSearchParams(o).toString(), base: '/crm/conversations', pid: 1, hidden: '<input type="hidden" name="project" value="1">', ...locals }, { views: [path.join(root, 'views')] });
test('thread card: text from a contact or a form is escaped', async () => {
  const html = await render('views/partials/inbox-w21-card.ejs', { cd: { type: 'form', at: '2026-11-01T00:00:00Z', title: 'Form: <script>x</script>', lines: ['<b>bold</b>'], answers: [{ label: '<i>q</i>', value: '"><img src=x onerror=1>' }], links: [{ label: 'Open', href: '/crm/contacts?project=1' }] } });
  assert.ok(!/<script|<img|<b>|<i>/.test(html), html); assert.match(html, /&lt;script&gt;/);
});
test('team chat partial: a message body is escaped and a viewer gets no send box', async () => {
  const x = { role: 'viewer', meId: 1, canManage: false, chats: [{ id: 1, kind: 'direct', title: 'Rep <b>', unread: false, last_preview: '<i>x</i>' }], teammates: [], chat: { chat: { id: 1, kind: 'direct', name: '', created_by: 1 }, members: [{ id: 1, name: 'Me' }, { id: 2, name: 'Rep' }], messages: [{ id: 1, user_id: 2, body: '<img src=x onerror=1>', author: 'Rep', created_at: '2026-11-01T00:00:00Z' }] } };
  const html = await render('views/partials/inbox-w21-team.ejs', { x });
  assert.ok(!/<img|<b>|<i>/.test(html)); assert.ok(!html.includes('name="body"'), 'a viewer cannot send');
  assert.ok((await render('views/partials/inbox-w21-team.ejs', { x: { ...x, role: 'member' } })).includes('name="body"'));
});

// ---------- MCP ----------
test('MCP: the conversation tools exist, reads press no button, writes refuse without confirm and press the page button with it', () => {
  const names = ['crm_conversations', 'crm_conversation_bulk', 'crm_conversation_draft', 'crm_message_upload_start', 'crm_message_upload_complete', 'crm_conversation_inbound', 'crm_snippet_save', 'crm_snippet_folder_save', 'crm_team_chat', 'crm_team_chat_send', 'crm_chat_widget_save', 'crm_chat_flagged_release'];
  for (const n of names) assert.ok(R14_TOOLS[n] && MCP_TOOLS.some((t) => t.name === n), n);
  const read = toRestCall('crm_conversations', { filter: 'unread', direction: 'in', conds: 'tag:hot', c: 4 });
  assert.equal(read.path, '/api/v1/tools/crm/conversations'); assert.deepEqual(read.body.params, { filter: 'unread', direction: 'in', conds: 'tag:hot', c: 4 }); assert.equal(read.body.run, undefined);
  assert.equal(toRestCall('crm_team_chat', { chat: 3 }).body.params.tab, 'team');
  const w = toRestCall('crm_conversation_bulk', { ids: [1, 2], op: 'close' }); assert.equal(w.local.isError, true);
  assert.deepEqual(toRestCall('crm_conversation_bulk', { ids: [1, 2], op: 'close', confirm: true }).body, { run: true, confirm: true, action: 'bulk', params: { ids: '1,2', op: 'close' } });
  assert.equal(toRestCall('crm_chat_flagged_release', { reason: 'surge', dismiss: true, confirm: true }).body.action, 'dismiss-flagged');
  assert.equal(toRestCall('crm_message_upload_start', { channel: 'sms', filename: 'a.jpg', size: 10, confirm: true }).body.action, 'upload-start');
  const widget = toRestCall('crm_chat_widget_save', { name: 'Main', office_on: true, office_mon: '09:00-17:00', form_fields: ['a', 'b'], sound: false, confirm: true }).body.params;
  assert.equal(widget.settings_form, '1'); assert.equal(widget.office_on, '1'); assert.equal(widget.form_fields, 'a,b'); assert.equal(widget.sound, undefined, 'false is sent as unset, like an unticked box');
  assert.equal(toRestCall('crm_chat_widget_save', { name: 'Plain', confirm: true }).body.params.settings_form, undefined, 'an edit without the new settings keeps what is stored');
});

test('personal mailbox plan: only the mailbox address makes an outbound copy; any other From is inbound with no author; the port is 993', async () => {
  const { mailboxPlan } = await import('../src/crm/email-in.js');
  const contacts = [{ id: 1, project_id: 5, email: 'amy@example.com' }];
  assert.deepEqual(mailboxPlan({ from: 'me@example.com', to: ['amy@example.com'], cc: [] }, { address: 'ME@example.com', userId: 7, contacts }), { kind: 'logged', userId: 7, targets: [{ contact_id: 1, project_id: 5 }] });
  assert.deepEqual(mailboxPlan({ from: 'boss@example.com', to: ['amy@example.com'], cc: [] }, { address: 'me@example.com', userId: 7, contacts }), { kind: 'inbound', userId: null, targets: [] });
  assert.equal(mailboxPlan({ from: 'amy@example.com', to: ['me@example.com'], cc: [] }, { address: 'me@example.com', userId: 7, contacts }).userId, null);
  for (const port of [22, 25, 143, 3306]) assert.ok(cleanMailbox({ address: 'a@example.com', host: 'imap.example.com', port, password: 'x' }).error, String(port));
  assert.equal(cleanMailbox({ address: 'a@example.com', host: 'imap.example.com', password: 'x' }).value.port, 993);
});
