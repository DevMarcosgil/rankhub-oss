// test/crm.email-w23.test.js — W2.3 (GHL parity: signed provider webhooks, per-link clicks and the click redirect, statistics drill-down, tags from statistics,
// trend and revenue after a click, blocked domains, sender verification and priority, per-type domains, topics, system email wording, blocklist and header
// checks, reputation status, Google Postmaster Tools, the block library, brand kits). Needs MariaDB:
// TEST_DATABASE_URL=.../rankhub_test_x node --test --test-concurrency=1 test/crm.email-w23.test.js. All names, addresses and files are fixtures.
// Every feature is checked three ways: it works, another workspace (and another project of the same workspace) cannot reach it, and a login limited to
// "my contacts and deals only" (crm.assigned_only) sees only its own contacts.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables, createBrowser, stubHostChecker } from './helpers.js';

// *.example.com must not depend on this machine's DNS (a runner that maps it to 198.18.0.1 is refused by isPrivateIp).
const restoreHostChecker = stubHostChecker();

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const out = await import('../src/crm/email-out.js');
const prov = await import('../src/crm/email-providers.js');
const w23 = await import('../src/crm/email-w23.js');
const dg = await import('../src/crm/email-diag-w23.js');
const R = await import('../src/crm/email-rules-w23.js');
const run = await import('../src/crm/campaign-run.js');
const health = await import('../src/crm/email-health.js');
const team = await import('../src/field/team.js');
const accounts = await import('../src/accounts.js');
const { logParsed } = await import('../src/crm/email-in.js');
const { parseEmail } = await import('../src/integrations/imap.js');

let app; let sent = [];
const fake = async (m, o) => { sent.push({ m, o }); return { sent: true, response: '250 ok FAKE' }; };
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { restoreHostChecker(); out.setTransport(null); prov.setMailgunFetch(null); dg.setPostmasterFetch(null); await app?.close(); await closePool(); });
beforeEach(async () => { await resetTables(); sent = []; out.setTransport(fake, { configured: true }); prov.setMailgunFetch(null); dg.setPostmasterFetch(null); config.crm.mailgunEnabled = false; config.crm.postmasterEnabled = false; });

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
let seq = 0;
function member({ workspaceId, userId, projectId, role }) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool, extra = '') => `/crm/${tool}?format=json&project=${projectId}${extra}`;
  const read = async (tool, extra = '') => { const r = await b.get(url(tool, extra)); assert.equal(r.statusCode, 200, r.body.slice(0, 300)); return r.json(); };
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body.slice(0, 400)); return r.json().result; };
  return { workspaceId, userId, projectId, role, b, read, act, must, scope: { workspaceId, projectId, userId, role } };
}
async function tenant(name = 'owner') {
  seq += 1;
  const email = `${name}${seq}@example.com`;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${name} ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `w23-${seq}.example`]);
  const t = member({ workspaceId, userId, projectId: Number(p.insertId), role: 'owner' });
  t.email = email;
  return t;
}
async function addUser(t, role, name, permissions = null) {
  seq += 1;
  const r = await q('INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [t.workspaceId, `m${seq}@example.com`, name, hashPassword('longenough123'), role]);
  const id = Number(r.insertId);
  if (permissions) { const fr = await team.createRole(t.scope, { name: `Role ${seq}`, permissions }); await team.setUserRole(t.scope, { user_id: id, role_id: fr.id }); }
  return member({ workspaceId: t.workspaceId, userId: id, projectId: t.projectId, role });
}
async function secondProject(t) {
  seq += 1;
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [t.workspaceId, 'Second', `w23b-${seq}.example`]);
  return member({ workspaceId: t.workspaceId, userId: t.userId, projectId: Number(p.insertId), role: t.role });
}
const emailOn = (t, sender = 'office@roof.example') => q(`INSERT INTO crm_workspace_settings (workspace_id, outbound_email, quiet_start, quiet_end, track_opens, sender_email, sender_name) VALUES (?,1,'00:00','00:00',0,?,'Roof Co')
  ON DUPLICATE KEY UPDATE outbound_email=1, quiet_start='00:00', quiet_end='00:00', track_opens=0, sender_email=VALUES(sender_email), sender_name='Roof Co'`, [t.workspaceId, sender]);
async function person(t, name, email = null, { owner = null, consent = true } = {}) {
  const c = await t.must('contacts', { action: 'create', name, email: email ?? `${name.toLowerCase().replace(/\W+/g, '.')}@rankhub-fixtures.com` });
  if (consent) await t.must('conversations', { action: 'consent', contact_id: c.id, channel: 'email', status: 'granted', source: 'Test form' });
  if (owner) await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [owner, c.id]);
  return c;
}
async function draftTo(t, c, subject = 'Hello') {
  const conv = await t.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
  const d = await t.must('conversations', { action: 'draft', conversation_id: conv.id, subject, body: 'Hi there' });
  return { conv, id: Number(d.id) };
}
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';
const LINKS = ['https://example.com/offer', 'https://example.com/about'];
let mid = 0;
// One campaign with six outbound messages (opened, replied, clicked, hard bounce, plain...), inserted straight into the send log.
async function seedCampaign(t, { links = LINKS } = {}) {
  await t.must('campaigns', { action: 'save-campaign', name: 'Fall check', channel: 'email', subject: 'Gutters', body: 'Hi' });
  const k = await one('SELECT id FROM crm_campaigns WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 1', [t.workspaceId, t.projectId]);
  const rows = {};
  for (const [key, name, email, extra] of [['opened', 'Amy Adams', 'amy@rankhub-fixtures.com', { open_count: 2 }], ['clicked', 'Bo Bee', 'bo@rankhub-fixtures.com', { open_count: 1, click_count: 2, clicked: true }], ['hard', 'Cy Cole', 'cy@rankhub-fixtures.com', { bounce_type: 'hard' }], ['plain', 'Di Dee', 'di@rankhub-fixtures.com', {}]]) {
    const c = await person(t, name, email);
    const conv = await t.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
    mid += 1;
    const token = crypto.randomBytes(16).toString('hex');
    const m = await q(`INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, campaign_id, sent_at, open_count, click_count, bounce_type, click_token, link_urls, open_token, provider_message_id, clicked_at)
      VALUES (?,?,?,'email','outbound',?,'Gutters','Hi','sent',?,DATE_SUB(NOW(), INTERVAL 1 DAY),?,?,?,?,?,?,?,${extra.clicked ? 'DATE_SUB(NOW(), INTERVAL 20 HOUR)' : 'NULL'})`,
    [t.workspaceId, t.projectId, conv.id, email, k.id, extra.open_count || 0, extra.click_count || 0, extra.bounce_type || '', token, JSON.stringify(links), crypto.randomBytes(16).toString('hex'), `rh.${9000 + mid}.${crypto.randomBytes(6).toString('hex')}@roof.example`]);
    rows[key] = { contact: c, conv, messageId: Number(m.insertId), token };
  }
  return { id: Number(k.id), rows };
}
const smtp = (extra = {}) => ({ action: 'save-provider', kind: 'smtp', label: 'Office', host: 'smtp.example.com', port: 587, username: 'office@roof.example', password: 'S3cretPass!', ...extra });

// ---------------- provider webhooks (D-A1-115) ----------------
const KEY = 'whsec-0123456789abcdef0123456789abcdef';
const signed = (event, { ts = Math.floor(Date.now() / 1000), key = KEY, token = crypto.randomBytes(8).toString('hex') } = {}) => ({ signature: { timestamp: String(ts), token, signature: R.mailgunSignature(key, ts, token) }, 'event-data': event });
const hook = (token, body) => app.inject({ method: 'POST', url: `/hooks/email/${token}`, payload: body });
async function mailgunProvider(t) {
  config.crm.mailgunEnabled = true;
  const p = await t.must('email-delivery', { action: 'save-provider', kind: 'mailgun', label: 'MG', domain: 'mg.example.com', region: 'us', api_key: 'abcd1234efgh5678' });
  const w = await t.must('email-trust', { action: 'save-webhook', provider_id: p.id, signing_key: KEY });
  return { id: Number(p.id), token: /\/hooks\/email\/([a-f0-9]{32})$/.exec(w.url)[1], url: w.url };
}
test('provider webhook: a signed event counts opens, clicks, bounces and complaints for the workspace the address belongs to; unsigned, wrongly signed, stale and replayed calls change nothing', async () => {
  const a = await tenant('a'); const b = await tenant('b');
  const k = await seedCampaign(a); const kb = await seedCampaign(b);
  const mg = await mailgunProvider(a);
  // workspace b has a message with the SAME provider message id: the event must never reach it
  const amy = await one('SELECT provider_message_id AS p FROM crm_messages WHERE id=?', [k.rows.opened.messageId]);
  await q('UPDATE crm_messages SET provider_message_id=? WHERE id=?', [amy.p, kb.rows.opened.messageId]);
  const base = (event, extra = {}) => ({ id: `ev-${crypto.randomBytes(5).toString('hex')}`, event, recipient: 'amy@rankhub-fixtures.com', message: { headers: { 'message-id': amy.p } }, ...extra });
  const opens = async (id) => Number((await one('SELECT open_count AS n FROM crm_messages WHERE id=?', [id])).n);
  const unsigned = await hook(mg.token, { 'event-data': base('opened') });
  assert.equal(unsigned.statusCode, 401, 'no signature block');
  assert.equal((await hook(mg.token, signed(base('opened'), { key: 'a-different-signing-key-123456' }))).statusCode, 401, 'wrong key');
  assert.equal((await hook(mg.token, signed(base('opened'), { ts: Math.floor(Date.now() / 1000) - 3600 }))).statusCode, 401, 'a captured call replayed an hour later');
  assert.equal((await hook('f'.repeat(32), signed(base('opened')))).statusCode, 404, 'an address nobody has');
  assert.ok([302, 404].includes((await hook('nothex', signed(base('opened')))).statusCode), 'a malformed address never reaches the route (the auth wall answers, as for every other hook)');
  assert.equal(await opens(k.rows.opened.messageId), 2, 'refused calls changed nothing');
  const good = base('opened');
  assert.equal((await hook(mg.token, signed(good))).statusCode, 200);
  assert.equal(await opens(k.rows.opened.messageId), 3);
  assert.equal(await opens(kb.rows.opened.messageId), 2, 'the other workspace\'s message with the same provider id is untouched');
  const exact = signed(good); assert.equal((await hook(mg.token, exact)).statusCode, 200, 'a fresh token is accepted');
  assert.equal((await hook(mg.token, exact)).statusCode, 401, 'the very same signed call again is a replay and is refused');
  const again = await hook(mg.token, signed(good)); // same event id, a new token (the provider retried)
  assert.equal(again.statusCode, 200); assert.equal(again.json().duplicate, true);
  assert.equal(await opens(k.rows.opened.messageId), 3, 'the same event id twice counts once');
  // a click on a link of the message counts as a click and as a click on that link
  const ck = base('clicked', { url: LINKS[1] });
  assert.equal((await hook(mg.token, signed(ck))).statusCode, 200);
  const link = await one('SELECT link_index, clicks FROM crm_email_link_clicks WHERE message_id=?', [k.rows.opened.messageId]);
  assert.deepEqual([Number(link.link_index), Number(link.clicks)], [1, 1]);
  assert.equal(Number((await one('SELECT click_count AS n FROM crm_messages WHERE id=?', [k.rows.opened.messageId])).n), 1);
  // a hard bounce suppresses the address; a complaint is recorded; both name this workspace only
  await hook(mg.token, signed(base('failed', { severity: 'permanent', 'delivery-status': { code: 550, description: 'No such user' } })));
  assert.equal((await one('SELECT bounce_type FROM crm_messages WHERE id=?', [k.rows.opened.messageId])).bounce_type, 'hard');
  assert.equal(Number((await one("SELECT suppressed FROM crm_consent WHERE contact_id=? AND channel='email'", [k.rows.opened.contact.id])).suppressed), 1);
  assert.equal((await one('SELECT bounce_type FROM crm_messages WHERE id=?', [kb.rows.opened.messageId])).bounce_type, '', 'the other workspace\'s contact is not bounced');
  await hook(mg.token, signed({ id: 'ev-complaint', event: 'complained', recipient: 'bo@rankhub-fixtures.com', message: { headers: { 'message-id': (await one('SELECT provider_message_id AS p FROM crm_messages WHERE id=?', [k.rows.clicked.messageId])).p } } }));
  assert.equal((await one('SELECT bounce_type FROM crm_messages WHERE id=?', [k.rows.clicked.messageId])).bounce_type, 'complaint');
  const log = await w23.listProviderEvents(a.scope);
  assert.ok(log.length >= 4 && log.every((e) => e.kind), 'every verified event is logged');
  assert.equal((await w23.listProviderEvents(b.scope)).length, 0, 'the other workspace sees no events');
  // the signing key is sealed and never shown
  const page = JSON.stringify(await a.read('email-trust', '&tab=webhooks'));
  assert.ok(!page.includes(KEY), 'the key never reaches the page or API'); assert.ok(page.includes(mg.token));
  const row = await one('SELECT webhook_key FROM crm_email_providers WHERE id=?', [mg.id]);
  assert.ok(row.webhook_key && !row.webhook_key.includes(KEY));
  // only owners and admins set it up; another workspace cannot touch it; rotating changes the address
  const rep = await addUser(a, 'member', 'Riley Rep');
  assert.equal((await rep.act('email-trust', { action: 'save-webhook', provider_id: mg.id, signing_key: KEY })).statusCode, 403);
  assert.equal((await b.act('email-trust', { action: 'save-webhook', provider_id: mg.id, signing_key: KEY })).statusCode, 404);
  const rot = await a.must('email-trust', { action: 'save-webhook', provider_id: mg.id, rotate: '1' });
  assert.notEqual(rot.url, mg.url); assert.equal((await hook(mg.token, signed(base('opened')))).statusCode, 404, 'the old address stops working');
  assert.equal((await a.act('email-trust', { action: 'save-webhook', provider_id: mg.id, signing_key: 'short' })).statusCode, 400);
});

// ---------------- click redirect and per-link clicks (D-A5-068) ----------------
test('click redirect only goes to the address stored on that message, counts clicks per link, and a query string can never choose the destination', async () => {
  const t = await tenant(); const other = await tenant('other'); const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view', 'crm.assigned_only']);
  const k = await seedCampaign(t);
  const anon = createBrowser(app);
  const hit = (token, n, qs = '') => anon.get(`/k/${token}/${n}${qs}`, { 'user-agent': CHROME });
  const r0 = await hit(k.rows.opened.token, 0, '?url=https://evil.example/&to=https://evil.example/&redirect=https://evil.example/');
  assert.equal(r0.statusCode, 302); assert.equal(r0.headers.location, LINKS[0], 'the stored address, whatever the query says');
  assert.equal((await hit(k.rows.opened.token, 5)).statusCode, 404, 'a link number the message does not have');
  assert.equal((await hit('a'.repeat(32), 0)).statusCode, 404);
  assert.ok([302, 404].includes((await hit(k.rows.opened.token, 'x')).statusCode) && !String((await hit(k.rows.opened.token, 'x')).headers.location || '').startsWith('http'), 'a bad link number never redirects to a stored address');
  await hit(k.rows.opened.token, 0); await hit(k.rows.clicked.token, 0); await hit(k.rows.clicked.token, 1);
  const links = await w23.linkReport(t.scope, k.id);
  const first = links.links.find((l) => l.index === 0); const second = links.links.find((l) => l.index === 1);
  assert.deepEqual([first.unique, first.total, first.url], [2, 3, LINKS[0]], 'two people, three clicks on the first link');
  assert.deepEqual([second.unique, second.total], [1, 1]);
  assert.equal(links.links[0].index, 0, 'most clicked first');
  const page = await t.read('email-stats', `&campaign=${k.id}&tab=links`);
  assert.equal(page.extra.links.links.length, 2);
  const html = await t.b.get(`/crm/email-stats?project=${t.projectId}&campaign=${k.id}&tab=links`);
  assert.equal(html.statusCode, 200); assert.match(html.body, /data-links/); assert.match(html.body, /example\.com\/offer/);
  await assert.rejects(() => w23.linkReport(other.scope, k.id), (e) => e.statusCode === 404);
  const seen = await other.read('email-stats', `&campaign=${k.id}&tab=links`);
  assert.equal(seen.extra.links, undefined, 'a campaign id of another workspace gives nothing');
  const second2 = await secondProject(t);
  await assert.rejects(() => w23.linkReport(second2.scope, k.id), (e) => e.statusCode === 404, 'another project of the same workspace');
  assert.equal((await rep.read('email-stats', `&campaign=${k.id}&tab=links`)).extra.links.links.length, 2, 'counts per link carry no contact details');
});

// ---------------- drill-down, tags from statistics, automatic tags (D-A1-120, D-A5-066) ----------------
test('statistics drill-down lists the people behind each number; a my-contacts-only login sees and tags only its own; other workspaces and projects get nothing', async () => {
  const t = await tenant(); const other = await tenant('other'); const second = await secondProject(t);
  const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view', 'crm.assigned_only']); const viewer = await addUser(t, 'viewer', 'Vic Viewer');
  const k = await seedCampaign(t);
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [rep.userId, k.rows.opened.contact.id]);
  const names = (d) => d.contacts.map((c) => c.name).sort();
  assert.deepEqual(names(await w23.drillDown(t.scope, { campaign_id: k.id, metric: 'opened' })), ['Amy Adams', 'Bo Bee']);
  assert.deepEqual(names(await w23.drillDown(t.scope, { campaign_id: k.id, metric: 'clicked' })), ['Bo Bee']);
  assert.deepEqual(names(await w23.drillDown(t.scope, { campaign_id: k.id, metric: 'bounced' })), ['Cy Cole']);
  assert.deepEqual(names(await w23.drillDown(t.scope, { campaign_id: k.id, metric: 'not_opened' })), ['Cy Cole', 'Di Dee']);
  assert.equal((await w23.drillDown(t.scope, { campaign_id: k.id, metric: 'sent' })).total, 4);
  assert.equal((await w23.drillDown(t.scope, { campaign_id: k.id, metric: 'delivered' })).total, 3);
  await assert.rejects(() => w23.drillDown(t.scope, { campaign_id: k.id, metric: "opened' OR 1=1 --" }), (e) => e.statusCode === 400);
  const page = await t.read('email-stats', `&campaign=${k.id}&tab=contacts&metric=opened`);
  assert.equal(page.extra.drill.total, 2);
  const html = await t.b.get(`/crm/email-stats?project=${t.projectId}&campaign=${k.id}&tab=contacts&metric=opened`);
  assert.match(html.body, /data-drill-panel/); assert.match(html.body, /Amy Adams/); assert.match(html.body, /data-tag-form/);
  // my-contacts-only: only Amy (the one it owns)
  assert.deepEqual(names((await rep.read('email-stats', `&campaign=${k.id}&tab=contacts&metric=opened`)).extra.drill), ['Amy Adams']);
  assert.equal((await rep.read('email-stats', `&campaign=${k.id}&tab=contacts&metric=sent`)).extra.drill.total, 1);
  // tag everyone who opened: the owner tags both, the limited login only its own and the result says how many were left out
  const all = await t.must('email-stats', { action: 'tag-from-stats', campaign_id: k.id, metric: 'opened', tag: 'Opened-Fall' });
  assert.deepEqual([all.matched, all.added, all.left_out, all.tag], [2, 2, 0, 'opened-fall']);
  const again = await t.must('email-stats', { action: 'tag-from-stats', campaign_id: k.id, metric: 'opened', tag: 'opened-fall' });
  assert.equal(again.added, 0, 'a person who has the tag is left as is');
  const mine = await rep.must('email-stats', { action: 'tag-from-stats', campaign_id: k.id, metric: 'not_opened', tag: 'follow-up' });
  assert.deepEqual([mine.matched, mine.added, mine.left_out], [0, 0, 2], 'a my-contacts-only login cannot tag contacts it does not own');
  const mine2 = await rep.must('email-stats', { action: 'tag-from-stats', campaign_id: k.id, metric: 'sent', tag: 'mine-only' });
  assert.deepEqual([mine2.matched, mine2.added, mine2.left_out], [1, 1, 3]);
  const tags = (await q('SELECT contact_id, tag FROM crm_contact_tags WHERE workspace_id=?', [t.workspaceId])).map((r) => `${r.contact_id}:${r.tag}`).sort();
  assert.deepEqual(tags, [`${k.rows.opened.contact.id}:mine-only`, `${k.rows.opened.contact.id}:opened-fall`, `${k.rows.clicked.contact.id}:opened-fall`].sort());
  const log = (await t.read('email-stats', `&campaign=${k.id}&tab=tagging`)).extra.tagLog;
  assert.equal(log.length, 3); assert.ok(log.every((l) => l.source === 'manual'));
  assert.deepEqual((await rep.read('email-stats', `&campaign=${k.id}&tab=tagging`)).extra.tagLog.map((l) => l.name), ['Amy Adams', 'Amy Adams'], 'the log shows a limited login only its own contacts');
  assert.equal((await t.act('email-stats', { action: 'tag-from-stats', campaign_id: k.id, metric: 'opened', tag: '' })).statusCode, 400);
  assert.equal((await t.act('email-stats', { action: 'tag-from-stats', campaign_id: k.id, metric: 'nonsense', tag: 'x' })).statusCode, 400);
  assert.equal((await viewer.act('email-stats', { action: 'tag-from-stats', campaign_id: k.id, metric: 'opened', tag: 'x' })).statusCode, 403, 'viewers cannot tag');
  assert.equal((await other.act('email-stats', { action: 'tag-from-stats', campaign_id: k.id, metric: 'opened', tag: 'x' })).statusCode, 404);
  assert.equal((await second.act('email-stats', { action: 'tag-from-stats', campaign_id: k.id, metric: 'opened', tag: 'x' })).statusCode, 404, 'another project of the same workspace');
  assert.equal((await other.read('email-stats', `&campaign=${k.id}&tab=contacts&metric=opened`)).extra.drill, undefined);
  await assert.rejects(() => w23.drillDown(other.scope, { campaign_id: k.id, metric: 'opened' }), (e) => e.statusCode === 404);
});
test('tag openers and clickers automatically: set per campaign, applied on the next open or click, logged once, never twice; the setting is owner or admin only', async () => {
  const t = await tenant(); const other = await tenant('other'); const rep = await addUser(t, 'member', 'Riley Rep');
  const k = await seedCampaign(t);
  assert.equal((await rep.act('email-stats', { action: 'save-tagging', campaign_id: k.id, open_tag: 'x' })).statusCode, 403);
  assert.equal((await other.act('email-stats', { action: 'save-tagging', campaign_id: k.id, open_tag: 'x' })).statusCode, 404);
  assert.equal((await t.act('email-stats', { action: 'save-tagging', campaign_id: k.id, open_tag: 'y'.repeat(51) })).statusCode, 400);
  await t.must('email-stats', { action: 'save-tagging', campaign_id: k.id, open_tag: 'Read-Fall', click_tag: 'Clicked-Fall' });
  const plain = k.rows.plain;
  assert.equal(await out.recordOpen((await one('SELECT open_token AS t FROM crm_messages WHERE id=?', [plain.messageId])).t), true);
  const tagsOf = async (id) => (await q('SELECT tag FROM crm_contact_tags WHERE contact_id=? ORDER BY tag', [id])).map((r) => r.tag);
  assert.deepEqual(await tagsOf(plain.contact.id), ['read-fall']);
  await out.recordOpen((await one('SELECT open_token AS t FROM crm_messages WHERE id=?', [plain.messageId])).t);
  assert.equal((await tagsOf(plain.contact.id)).length, 1, 'a second open does not tag twice');
  const hit = await createBrowser(app).get(`/k/${plain.token}/1`, { 'user-agent': CHROME });
  assert.equal(hit.statusCode, 302);
  assert.deepEqual(await tagsOf(plain.contact.id), ['clicked-fall', 'read-fall']);
  const log = await q('SELECT source, tag FROM crm_tag_log WHERE workspace_id=? AND contact_id=? ORDER BY id', [t.workspaceId, plain.contact.id]);
  assert.deepEqual(log.map((l) => `${l.source}:${l.tag}`), ['auto_open:read-fall', 'auto_click:clicked-fall']);
  await t.must('email-stats', { action: 'save-tagging', campaign_id: k.id, open_tag: '', click_tag: '' });
  const di = k.rows.opened; await out.recordOpen((await one('SELECT open_token AS t FROM crm_messages WHERE id=?', [di.messageId])).t);
  assert.deepEqual(await tagsOf(di.contact.id), [], 'cleared means nothing is tagged');
});

// ---------------- trend and revenue (GHL-301) ----------------
test('campaign trend is filled day by day; payments after a click are counted once within 30 days and only shown with money.view; a my-contacts-only login counts its own', async () => {
  const t = await tenant(); const other = await tenant('other'); const rep = await addUser(t, 'member', 'Riley Rep', ['jobs.view', 'crm.assigned_only']);
  const k = await seedCampaign(t);
  await q("UPDATE crm_messages SET sent_at=DATE_SUB(NOW(), INTERVAL 3 DAY) WHERE id=?", [k.rows.opened.messageId]);
  await q('UPDATE crm_contacts SET owner_id=? WHERE id=?', [rep.userId, k.rows.clicked.contact.id]);
  const pay = (contactId, cents, hours, status = 'succeeded') => q('INSERT INTO crm_pay_transactions (workspace_id, project_id, contact_id, provider, idem_key, amount_cents, status, succeeded_at) VALUES (?,?,?,?,?,?,?,DATE_ADD(NOW(), INTERVAL ? HOUR))',
    [t.workspaceId, t.projectId, contactId, 'manual', crypto.randomBytes(8).toString('hex'), cents, status, hours]);
  await pay(k.rows.clicked.contact.id, 12345, -10);      // after the click: counts
  await pay(k.rows.clicked.contact.id, 900, -30);        // before the click: not counted
  await pay(k.rows.clicked.contact.id, 700, 960);       // more than 30 days after: not counted
  await pay(k.rows.clicked.contact.id, 500, -5, 'failed');      // not paid: not counted
  await pay(k.rows.plain.contact.id, 800, -5);                  // never clicked: not counted
  const rev = await w23.revenueAfterClick(t.scope, k.id);
  assert.deepEqual([rev.orders, rev.cents, rev.window_days], [1, 12345, 30]);
  const trend = await w23.trendReport(t.scope, k.id, { money: true });
  assert.equal(trend.days.length, 3, 'three days ago to yesterday, no holes'); assert.equal(trend.days[0].sent, 1); assert.equal(trend.days[1].sent, 0); assert.equal(trend.days.at(-1).sent, 3);
  assert.equal(trend.revenue.cents, 12345);
  assert.equal((await w23.trendReport(t.scope, k.id)).revenue, undefined, 'no money without money.view');
  const owner = await t.read('email-stats', `&campaign=${k.id}`);
  assert.equal(owner.extra.trend.revenue.orders, 1);
  const html = await t.b.get(`/crm/email-stats?project=${t.projectId}&campaign=${k.id}`);
  assert.match(html.body, /data-trend/); assert.match(html.body, /data-revenue/); assert.match(html.body, /\$123\.45/);
  const repHasMoney = await team.can(rep.scope, 'money.view');
  assert.equal(!!(await rep.read('email-stats', `&campaign=${k.id}`)).extra.trend.revenue, repHasMoney, 'the page follows money.view');
  assert.equal((await w23.revenueAfterClick(rep.scope, k.id)).orders, 1, 'it owns the contact who paid');
  await q('UPDATE crm_contacts SET owner_id=NULL WHERE id=?', [k.rows.clicked.contact.id]);
  assert.equal((await w23.revenueAfterClick(rep.scope, k.id)).orders, 0, 'a contact it does not own adds nothing');
  await assert.rejects(() => w23.trendReport(other.scope, k.id), (e) => e.statusCode === 404);
});

// ---------------- blocked domains (D-A1-118) ----------------
test('blocked domains: mail to them is held with a clear reason, subdomains included; owners and admins manage the list; nothing crosses workspaces', async () => {
  const a = await tenant('a'); const b = await tenant('b'); await emailOn(a); await emailOn(b);
  const rep = await addUser(a, 'member', 'Riley Rep');
  assert.equal((await rep.act('email-trust', { action: 'add-blocked', domain: 'blocked-mail.com' })).statusCode, 403);
  await a.must('email-trust', { action: 'add-blocked', domain: 'Blocked-Mail.COM', reason: 'Throwaway' });
  assert.equal((await a.act('email-trust', { action: 'add-blocked', domain: 'blocked-mail.com' })).statusCode, 409);
  assert.equal((await a.act('email-trust', { action: 'add-blocked', domain: 'not a domain' })).statusCode, 400);
  assert.deepEqual((await a.read('email-trust')).extra.blocked.map((x) => [x.domain, x.reason]), [['blocked-mail.com', 'Throwaway']]);
  assert.equal((await b.read('email-trust')).extra.blocked.length, 0);
  const bad = await person(a, 'Zed Zane', 'zed@mail.blocked-mail.com'); const good = await person(a, 'Amy Adams', 'amy@fine-mail.com');
  const d1 = await draftTo(a, bad);
  const r1 = await a.must('conversations', { action: 'send', conversation_id: d1.conv.id, message_id: d1.id });
  assert.equal(r1.status, 'blocked'); assert.match(r1.reason, /blocked-mail.com/); assert.equal(sent.length, 0, 'nothing left the building');
  assert.match((await one('SELECT blocked_reason FROM crm_messages WHERE id=?', [d1.id])).blocked_reason, /blocked/);
  const d2 = await draftTo(a, good);
  assert.equal((await a.must('conversations', { action: 'send', conversation_id: d2.conv.id, message_id: d2.id })).status, 'sent');
  // the same address in another workspace is not blocked there
  const bb = await person(b, 'Zed Zane', 'zed@mail.blocked-mail.com'); const d3 = await draftTo(b, bb);
  assert.equal((await b.must('conversations', { action: 'send', conversation_id: d3.conv.id, message_id: d3.id })).status, 'sent');
  assert.equal((await b.act('email-trust', { action: 'remove-blocked', domain: 'blocked-mail.com' })).statusCode, 404, 'another workspace cannot remove it');
  assert.equal((await rep.act('email-trust', { action: 'remove-blocked', domain: 'blocked-mail.com' })).statusCode, 403);
  await a.must('email-trust', { action: 'remove-blocked', domain: 'blocked-mail.com' });
  assert.equal((await a.read('email-trust')).extra.blocked.length, 0);
});

// ---------------- sender verification and priority (D-A1-119, D-A1-122) ----------------
test('sender verification: a link goes to the address itself; looking at it confirms nothing, the button does; it expires; with it required an unconfirmed From is held', async () => {
  const a = await tenant('a'); const b = await tenant('b'); await emailOn(a); await emailOn(b);
  const rep = await addUser(a, 'member', 'Riley Rep');
  assert.equal((await rep.act('email-trust', { action: 'request-verification', address: 'office@roof.example' })).statusCode, 403);
  assert.equal((await a.act('email-trust', { action: 'request-verification', address: 'nonsense' })).statusCode, 400);
  const req = await a.must('email-trust', { action: 'request-verification', address: 'Office@Roof.example' });
  assert.deepEqual([req.sent, req.address], [true, 'office@roof.example']);
  const mail = sent.at(-1).m;
  assert.deepEqual([mail.to, mail.subject], ['office@roof.example', 'Confirm this sending address']);
  const token = /\/vs\/([A-Za-z0-9_-]+)/.exec(mail.text)[1];
  const stored = await one('SELECT token_hash, verified_at FROM crm_sender_verifications WHERE workspace_id=?', [a.workspaceId]);
  assert.notEqual(stored.token_hash, token, 'only the hash is stored'); assert.equal(stored.verified_at, null);
  const anon = createBrowser(app);
  const look = await anon.get(`/vs/${token}`, { 'user-agent': CHROME });
  assert.equal(look.statusCode, 200); assert.match(look.body, /Confirm this address/);
  assert.equal((await one('SELECT verified_at FROM crm_sender_verifications WHERE workspace_id=?', [a.workspaceId])).verified_at, null, 'a visit (a link scanner) confirms nothing');
  assert.equal((await anon.post(`/vs/${'A'.repeat(32)}`, {})).statusCode, 404);
  const done = await anon.post(`/vs/${token}`, {});
  assert.equal(done.statusCode, 200); assert.match(done.body, /office@roof\.example/);
  assert.ok((await w23.verifiedSet(a.workspaceId)).has('office@roof.example'));
  assert.equal((await w23.verifiedSet(b.workspaceId)).size, 0, 'another workspace\'s set is empty');
  assert.deepEqual((await a.read('email-trust', '&tab=sender')).extra.verifications.map((v) => [v.address, v.verified]), [['office@roof.example', true]]);
  assert.equal((await b.read('email-trust', '&tab=sender')).extra.verifications.length, 0);
  // an expired link is refused
  await a.must('email-trust', { action: 'request-verification', address: 'late@roof.example' });
  const t2 = /\/vs\/([A-Za-z0-9_-]+)/.exec(sent.at(-1).m.text)[1];
  await q("UPDATE crm_sender_verifications SET expires_at=DATE_SUB(NOW(), INTERVAL 1 HOUR) WHERE address='late@roof.example'");
  assert.equal((await anon.post(`/vs/${t2}`, {})).statusCode, 410);
  // required: an unconfirmed From address is held; the confirmed one sends
  await a.must('email-trust', { action: 'set-require-verified', on: '1' });
  const c = await person(a, 'Amy Adams', 'amy@fine-mail.com');
  await q("UPDATE crm_workspace_settings SET sender_email='unconfirmed@roof.example' WHERE workspace_id=?", [a.workspaceId]);
  const d1 = await draftTo(a, c, 'One');
  const r1 = await a.must('conversations', { action: 'send', conversation_id: d1.conv.id, message_id: d1.id });
  assert.equal(r1.status, 'blocked'); assert.match(r1.reason, /not verified/);
  await q("UPDATE crm_workspace_settings SET sender_email='office@roof.example' WHERE workspace_id=?", [a.workspaceId]);
  const d2 = await draftTo(a, c, 'Two');
  assert.equal((await a.must('conversations', { action: 'send', conversation_id: d2.conv.id, message_id: d2.id })).status, 'sent');
  assert.equal(sent.at(-1).m.from, 'office@roof.example');
  await a.must('email-trust', { action: 'set-require-verified', on: '0' });
  await q("UPDATE crm_workspace_settings SET sender_email='unconfirmed@roof.example' WHERE workspace_id=?", [a.workspaceId]);
  const d3 = await draftTo(a, c, 'Three');
  assert.equal((await a.must('conversations', { action: 'send', conversation_id: d3.conv.id, message_id: d3.id })).status, 'sent', 'off means off');
});
test('sender priority: the campaign, then the person who sends, then the workspace; the per-type domain swaps only the domain; unverified domains are refused', async () => {
  const t = await tenant(); const other = await tenant('other'); await emailOn(t); const rep = await addUser(t, 'member', 'Riley Rep');
  const db = { get: one, all: q };
  const settings = await out.emailSettings(t.workspaceId);
  const camp = await seedCampaign(t);
  const msgOf = (extra = {}) => ({ created_by: null, campaign_id: null, sequence_id: null, ...extra });
  assert.deepEqual((await w23.senderFor(db, t.workspaceId, msgOf(), settings)).source, 'workspace');
  // the person's own sender (any member can save their own)
  await rep.must('email-trust', { action: 'save-my-from', from_name: 'Riley at Roof Co', from_email: 'riley@roof.example' });
  assert.deepEqual(await w23.mySender(rep.scope), { from_name: 'Riley at Roof Co', from_email: 'riley@roof.example' });
  assert.deepEqual(await w23.mySender(t.scope), { from_name: '', from_email: '' }, 'it is the person\'s own');
  assert.equal((await rep.act('email-trust', { action: 'save-my-from', from_email: 'nonsense' })).statusCode, 400);
  const mine = await w23.senderFor(db, t.workspaceId, msgOf({ created_by: rep.userId }), settings);
  assert.deepEqual([mine.source, mine.email, mine.name], ['user', 'riley@roof.example', 'Riley at Roof Co']);
  // a campaign's own sender beats the person's
  assert.equal((await rep.act('email-trust', { action: 'save-campaign-from', campaign_id: camp.id, sender_email: 'x@roof.example' })).statusCode, 403);
  await t.must('email-trust', { action: 'save-campaign-from', campaign_id: camp.id, sender_name: 'Fall Team', sender_email: 'fall@roof.example' });
  const forCampaign = await w23.senderFor(db, t.workspaceId, msgOf({ created_by: rep.userId, campaign_id: camp.id }), settings);
  assert.deepEqual([forCampaign.source, forCampaign.email, forCampaign.name], ['campaign', 'fall@roof.example', 'Fall Team']);
  assert.equal((await other.act('email-trust', { action: 'save-campaign-from', campaign_id: camp.id, sender_email: 'x@roof.example' })).statusCode, 404, 'another workspace\'s campaign');
  await rep.must('email-trust', { action: 'save-my-from', from_name: '', from_email: '' });
  assert.equal((await w23.senderFor(db, t.workspaceId, msgOf({ created_by: rep.userId }), settings)).source, 'workspace', 'cleared falls back');
  // the real send uses the person's address
  await rep.must('email-trust', { action: 'save-my-from', from_name: 'Riley at Roof Co', from_email: 'riley@roof.example' });
  const c = await person(t, 'Amy Adams', 'amy2@fine-mail.com'); const conv = await rep.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
  const d = await rep.must('conversations', { action: 'draft', conversation_id: conv.id, subject: 'Hi', body: 'Hello there' });
  assert.equal((await t.must('conversations', { action: 'send', conversation_id: conv.id, message_id: d.id })).status, 'sent');
  assert.deepEqual([sent.at(-1).m.from, sent.at(-1).m.fromName], ['riley@roof.example', 'Riley at Roof Co']);
  // per-type domains
  assert.equal((await t.act('email-trust', { action: 'save-type-domain', email_type: 'marketing', domain: 'news.roof.example' })).statusCode, 400, 'a domain that was never added');
  assert.equal((await t.act('email-trust', { action: 'save-type-domain', email_type: 'banana', domain: '' })).statusCode, 400);
  await health.saveDomain(t.scope, { domain: 'news.roof.example', dkim_selector: 'k1', dkim_value: 'v=DKIM1' });
  assert.equal((await t.act('email-trust', { action: 'save-type-domain', email_type: 'marketing', domain: 'news.roof.example' })).statusCode, 400, 'not verified yet');
  await q("UPDATE crm_sending_domains SET status='verified' WHERE domain='news.roof.example'");
  assert.equal((await rep.act('email-trust', { action: 'save-type-domain', email_type: 'marketing', domain: 'news.roof.example' })).statusCode, 403);
  await t.must('email-trust', { action: 'save-type-domain', email_type: 'marketing', domain: 'news.roof.example' });
  assert.equal((await other.act('email-trust', { action: 'save-type-domain', email_type: 'marketing', domain: 'news.roof.example' })).statusCode, 400, 'another workspace has not added that domain');
  const marketing = await w23.senderFor(db, t.workspaceId, msgOf({ campaign_id: camp.id, created_by: null }), await out.emailSettings(t.workspaceId));
  assert.deepEqual([marketing.email, marketing.type], ['fall@news.roof.example', 'marketing']);
  const oneToOne = await w23.senderFor(db, t.workspaceId, msgOf({ created_by: null }), await out.emailSettings(t.workspaceId));
  assert.equal(oneToOne.email, 'office@roof.example', 'a one-to-one reply keeps the sender\'s own domain');
  assert.deepEqual((await t.read('email-trust', '&tab=types')).extra.types.map((x) => [x.type, x.domain]), [['marketing', 'news.roof.example'], ['transactional', ''], ['calendar', '']]);
  await t.must('email-trust', { action: 'save-type-domain', email_type: 'marketing', domain: '' });
  assert.equal((await w23.senderFor(db, t.workspaceId, msgOf({ campaign_id: camp.id }), await out.emailSettings(t.workspaceId))).email, 'fall@roof.example');
});

// ---------------- topics (D-A2-043) ----------------
test('topics: the contact\'s signed page opts out of one topic and keeps the rest; a campaign on that topic is held for them and sent to everyone else; links of other workspaces change nothing', async () => {
  const a = await tenant('a'); const b = await tenant('b'); await emailOn(a); await emailOn(b);
  const rep = await addUser(a, 'member', 'Riley Rep');
  assert.equal((await rep.act('email-trust', { action: 'save-topic', name: 'Offers' })).statusCode, 403);
  const offers = await a.must('email-trust', { action: 'save-topic', name: 'Seasonal offers', description: 'Twice a year' });
  const news = await a.must('email-trust', { action: 'save-topic', name: 'Company news' });
  assert.equal((await a.act('email-trust', { action: 'save-topic', name: 'Seasonal offers' })).statusCode, 409);
  assert.equal((await a.act('email-trust', { action: 'save-topic', name: 'x' })).statusCode, 400);
  const bTopic = await b.must('email-trust', { action: 'save-topic', name: 'Seasonal offers' });
  assert.deepEqual((await a.read('email-trust', '&tab=topics')).extra.topics.map((x) => x.name), ['Company news', 'Seasonal offers']);
  const k = await seedCampaign(a);
  await a.must('email-trust', { action: 'set-campaign-topic', campaign_id: k.id, topic_id: offers.id });
  assert.equal((await b.act('email-trust', { action: 'set-campaign-topic', campaign_id: k.id, topic_id: bTopic.id })).statusCode, 404, 'another workspace\'s campaign');
  assert.equal((await a.act('email-trust', { action: 'set-campaign-topic', campaign_id: k.id, topic_id: bTopic.id })).statusCode, 404, 'another workspace\'s topic');
  const amy = k.rows.opened; const bo = k.rows.clicked;
  const token = w23.prefToken(amy.messageId);
  const anon = createBrowser(app);
  const page = await anon.get(`/prefs/${token}`);
  assert.equal(page.statusCode, 200); assert.match(page.body, /Seasonal offers/); assert.match(page.body, /Company news/);
  assert.equal((await anon.get(`/prefs/${amy.messageId}.AAAAAAAAAAAAAAAAAAAAAA`)).statusCode, 404, 'a forged link');
  assert.equal((await anon.get(`/prefs/${token.slice(0, -1)}${token.endsWith('x') ? 'y' : 'x'}`)).statusCode, 404);
  assert.equal((await anon.post(`/prefs/${out.unsubscribeToken(amy.messageId)}`, { keep: [] })).statusCode, 404, 'the unsubscribe link is not a preferences link');
  // Amy keeps news only
  const saved = await anon.post(`/prefs/${token}`, { keep: [String(news.id)] });
  assert.equal(saved.statusCode, 200); assert.match(saved.body, /saved/);
  assert.deepEqual((await q('SELECT topic_id FROM crm_topic_optouts WHERE workspace_id=?', [a.workspaceId])).map((r) => Number(r.topic_id)), [Number(offers.id)]);
  assert.equal((await a.read('email-trust', '&tab=topics')).extra.topics.find((x) => x.name === 'Seasonal offers').opted_out, 1);
  // a link of workspace b cannot touch a's topics
  const kb = await seedCampaign(b);
  await anon.post(`/prefs/${w23.prefToken(kb.rows.opened.messageId)}`, { keep: [String(offers.id)] });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_topic_optouts WHERE workspace_id=?', [a.workspaceId])).n), 1, 'workspace a is unchanged');
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_topic_optouts WHERE workspace_id=?', [b.workspaceId])).n), 1, 'b\'s own contact opted out of b\'s topic only');
  // the campaign: held for Amy, sent to Bo
  const queue = async (who, subject) => { const m = await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, campaign_id) VALUES (?,?,?,'email','outbound',?,?,'Hello there','draft',?)", [a.workspaceId, a.projectId, who.conv.id, who.contact.email, subject, k.id]); return Number(m.insertId); };
  const mAmy = await queue(amy, 'Offer'); const mBo = await queue(bo, 'Offer');
  const rAmy = await out.deliver(a.workspaceId, mAmy); const rBo = await out.deliver(a.workspaceId, mBo);
  assert.equal(rAmy.status, 'blocked'); assert.match(rAmy.reason, /opted out of the topic "Seasonal offers"/);
  assert.equal(rBo.status, 'sent');
  assert.ok(sent.at(-1).m.text.includes('/prefs/'), 'the email carries the link to the contact\'s preferences'); assert.ok(sent.at(-1).m.text.includes('/u/'));
  // opting back in sends
  await anon.post(`/prefs/${token}`, { keep: [String(offers.id), String(news.id)] });
  assert.equal((await out.deliver(a.workspaceId, mAmy)).status, 'sent');
  // the unsubscribe page offers the preferences link
  const un = await anon.get(`/u/${out.unsubscribeToken(amy.messageId)}`, { 'user-agent': CHROME });
  assert.match(un.body, /Choose which ones you get/);
  assert.equal((await rep.act('email-trust', { action: 'delete-topic', topic_id: offers.id, confirm: '1' })).statusCode, 403);
  await a.must('email-trust', { action: 'delete-topic', topic_id: offers.id, confirm: '1' });
  assert.equal(Number((await one('SELECT COUNT(*) AS n FROM crm_topic_optouts WHERE workspace_id=?', [a.workspaceId])).n), 0);
  assert.equal((await one('SELECT topic_id FROM crm_campaigns WHERE id=?', [k.id])).topic_id, null);
});

// ---------------- system email wording (D-A1-123) ----------------
test('system emails: the workspace\'s own wording goes out with the security sentence last; the link, code and security wording cannot be removed; another workspace keeps the standard text', async () => {
  const a = await tenant('a'); const b = await tenant('b'); const rep = await addUser(a, 'member', 'Riley Rep');
  const list = (await a.read('email-system')).extra.system;
  assert.deepEqual(list.editable.map((e) => e.key), ['password_reset', 'email_verify', 'invitation', 'email_change_code']);
  assert.ok(list.fixed.some((f) => /unsubscribe/.test(f.fixed)));
  assert.equal((await rep.act('email-system', { action: 'save-system-email', key: 'password_reset', subject: 's', body: 'Open {{link}} please now.' })).statusCode, 403);
  for (const bad of [{ body: 'No link here at all, sorry about that.' }, { body: 'Go to {{link}} or https://evil.example/x now' }, { body: 'Go to {{link}} <b>now</b> please' }, { body: 'Go to {{link}} and {{nope}} please' }, { subject: '', body: 'Go to {{link}} please now' }]) {
    const r = await a.act('email-system', { action: 'save-system-email', key: 'password_reset', subject: 'Subject', ...bad });
    assert.equal(r.statusCode, 400, JSON.stringify(bad)); }
  assert.equal((await a.act('email-system', { action: 'save-system-email', key: 'email_change_code', subject: 'Code', body: 'Your code is coming soon.' })).statusCode, 400, 'the code must stay');
  await a.must('email-system', { action: 'save-system-email', key: 'password_reset', subject: 'Roof Co: choose a new password', body: 'Hi. Choose a new password here: {{link}}\n\nIt stops working in {{expires}}.' });
  const seen = []; const mailer = async (m) => { seen.push(m); return { sent: true }; };
  await accounts.emailAccountToken({ id: a.userId, email: a.email, workspace_id: a.workspaceId }, 'reset', { mailer });
  await accounts.emailAccountToken({ id: b.userId, email: b.email, workspace_id: b.workspaceId }, 'reset', { mailer });
  assert.equal(seen[0].subject, 'Roof Co: choose a new password');
  assert.match(seen[0].text, /Choose a new password here: http/); assert.match(seen[0].text, /stops working in 30 minutes\./);
  assert.ok(seen[0].text.endsWith('If you did not request it, ignore this email.'), 'the security sentence is last');
  assert.ok(/reset-password\?token=/.test(seen[0].text), 'the real link is in it');
  assert.equal(seen[1].subject, 'Reset your RankHub password', 'another workspace keeps the standard wording');
  assert.match(seen[1].text, /This link expires in 30 minutes and can be used once\. If you did not request it, ignore this email\.$/);
  // the invitation and the change code use the same machinery
  await a.must('email-system', { action: 'save-system-email', key: 'email_change_code', subject: 'Roof Co code', body: 'Your Roof Co code is {{code}}. It works for 15 minutes.' });
  const m2 = await dg.systemEmail(a.workspaceId, 'email_change_code', { code: '424242' });
  assert.deepEqual([m2.subject, m2.text], ['Roof Co code', 'Your Roof Co code is 424242. It works for 15 minutes. If you did not ask for this, ignore this message.']);
  const inv = []; await accounts.createInvitation({ workspaceId: a.workspaceId, invitedBy: a.userId, email: 'new.person@rankhub-fixtures.com', role: 'member' }, { mailer: async (m) => { inv.push(m); return { sent: true }; } });
  assert.match(inv[0].text, /accept-invite\?token=/); assert.ok(inv[0].text.endsWith('If you did not expect it, ignore this email.'));
  // preview needs no save; reset goes back to the standard wording; a logo from the default brand board gives an HTML copy
  const pv = await a.read('email-system', `&action=preview&key=password_reset&subject=${encodeURIComponent('Hello')}&body=${encodeURIComponent('Use this: {{link}} soon.')}`);
  assert.match(pv.extra.preview.text, /Use this: https:\/\/example\.com\/sign-in-link soon\. If you did not request it/);
  const board = await a.must('brand-boards', { action: 'save-board', title: 'Main', status: 'active', logo_url: 'https://example.com/logo.png', logo_alt: 'Roof Co' });
  await a.must('brand-boards', { action: 'set-default-board', board_id: board.id });
  const withLogo = await dg.systemEmail(a.workspaceId, 'password_reset', { link: 'https://app.example/x', expires: '30 minutes' });
  assert.match(withLogo.html, /<img src="https:\/\/example\.com\/logo\.png"/); assert.ok(withLogo.text.endsWith('ignore this email.'));
  assert.equal((await dg.systemEmail(b.workspaceId, 'password_reset', { link: 'L', expires: '1' })).html, undefined, 'no logo, no HTML copy');
  await a.must('email-system', { action: 'reset-system-email', key: 'password_reset' });
  assert.equal((await dg.systemEmail(a.workspaceId, 'password_reset', { link: 'L', expires: '30 minutes' })).subject, 'Reset your RankHub password');
  assert.equal((await dg.systemEmail(null, 'password_reset', { link: 'L', expires: '1' })).subject, 'Reset your RankHub password', 'no workspace known: the standard wording');
});

// ---------------- diagnostics and reputation (D-A1-117, D-A5-065) ----------------
test('blocklist and header checks use DNS only; a listing makes the status ask for action and says what to do; slowed and waiting mail is counted; other workspaces see none of it', async () => {
  const a = await tenant('a'); const b = await tenant('b'); await emailOn(a); const rep = await addUser(a, 'member', 'Riley Rep');
  await a.must('email-delivery', smtp());
  const wasUrl = config.appUrl; config.appUrl = 'https://rankhub.example'; // the sample message carries a real https unsubscribe address, as in production
  const asked = [];
  const resolve4 = async (name) => { asked.push(name); if (name === 'smtp.example.com') return ['203.0.113.9']; if (name.endsWith('zen.spamhaus.org')) return ['127.0.0.2']; const e = new Error('nx'); e.code = 'ENOTFOUND'; throw e; };
  const d = await dg.runDiagnostics(a.scope, { resolve4 }); config.appUrl = wasUrl;
  assert.deepEqual(d.ips, ['203.0.113.9']); assert.equal(d.blocklists.listed, 1);
  assert.ok(asked.includes('9.113.0.203.zen.spamhaus.org'));
  assert.ok(asked.every((n) => n === 'smtp.example.com' || /\.(spamhaus\.org|barracudacentral\.org|spamcop\.net|surbl\.org)$/.test(n)), 'DNS names only, under known list zones');
  assert.equal(d.headers.ok, true, JSON.stringify(d.headers.issues));
  assert.deepEqual((await dg.readDiagnostics(a.scope)).blocklists.listed, 1);
  assert.equal(await dg.readDiagnostics(b.scope), null, 'the other workspace has no result');
  // failed messages that look like throttling, and mail waiting for the daily limit
  const c = await person(a, 'Amy Adams'); const conv = await a.must('conversations', { action: 'open', contact_id: c.id, channel: 'email' });
  const msg = (status, extra) => q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, delivery_error, blocked_reason) VALUES (?,?,?,'email','outbound','amy@example.com','S','B',?,?,?)", [a.workspaceId, a.projectId, conv.id, status, extra.err || '', extra.why || '']);
  await msg('failed', { err: '451 4.7.1 rate limited, try again later' }); await msg('failed', { err: '550 5.1.1 no such user' }); await msg('queued', { why: 'Daily email limit (200) reached; queued for tomorrow morning' });
  const page = await a.read('email-reputation');
  assert.equal(page.extra.rep.throttled, 1); assert.equal(page.extra.rep.capped, 1); assert.equal(page.extra.rep.level, 'act');
  const text = page.extra.rep.steps.join(' ');
  assert.match(text, /blocklist/); assert.match(text, /slowed or deferred/); assert.match(text, /daily limit/);
  const clean = await b.read('email-reputation');
  assert.deepEqual([clean.extra.rep.level, clean.extra.rep.throttled, clean.extra.rep.capped], ['ok', 0, 0]);
  const html = await a.b.get(`/crm/email-reputation?project=${a.projectId}&tab=checks`);
  assert.match(html.body, /LISTED/); assert.match(html.body, /data-checks/);
  assert.equal((await rep.act('email-reputation', { action: 'run-diagnostics' })).statusCode, 403);
});
test('mail loops: a message that is one of ours coming back is not filed or answered', async () => {
  const own = ['From: a@example.com', 'To: b@example.com', 'Subject: Hi', 'Message-ID: <rh.5.abc@example.com>', '', 'body'].join('\r\n');
  const r = await logParsed(parseEmail(own));
  assert.equal(r.routed, false); assert.match(r.reason, /mail loop/);
});

// ---------------- Google Postmaster Tools (D-A2-045) ----------------
test('Postmaster: off unless the server allows it; the owner\'s own OAuth credentials are sealed; only the two Google hosts are called; numbers show on the reputation page', async () => {
  const a = await tenant('a'); const b = await tenant('b'); const rep = await addUser(a, 'member', 'Riley Rep');
  const creds = { action: 'save-postmaster', domain: 'roof.example', client_id: 'client-id-123.apps.example', client_secret: 'client-secret-XYZ', refresh_token: 'refresh-token-ABC' };
  assert.equal((await a.act('email-reputation', creds)).statusCode, 409, 'off by default');
  assert.equal((await a.act('email-reputation', { action: 'check-postmaster' })).statusCode, 409);
  assert.equal((await a.read('email-reputation', '&tab=postmaster')).extra.pm.enabled, false);
  config.crm.postmasterEnabled = true;
  assert.equal((await rep.act('email-reputation', creds)).statusCode, 403);
  assert.equal((await a.act('email-reputation', { ...creds, client_secret: '' })).statusCode, 400);
  await a.must('email-reputation', creds);
  const row = await one('SELECT secret FROM crm_postmaster WHERE workspace_id=?', [a.workspaceId]);
  assert.ok(row.secret && !/refresh-token-ABC|client-secret-XYZ/.test(row.secret), 'sealed');
  const calls = [];
  dg.setPostmasterFetch(async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method || 'GET', body: String(opts.body || '') });
    if (String(url).startsWith('https://oauth2.googleapis.com/token')) return { ok: true, status: 200, json: async () => ({ access_token: 'ya29.fake' }) };
    return { ok: true, status: 200, json: async () => ({ trafficStats: [{ name: 'domains/roof.example/trafficStats/20261105', userReportedSpamRatio: 0.004, domainReputation: 'LOW', spfSuccessRatio: 0.99 }] }) };
  });
  const snap = await a.must('email-reputation', { action: 'check-postmaster' });
  assert.deepEqual([snap.spamRate, snap.reputation, snap.spfRate, snap.date], [0.4, 'low', 99, '2026-11-05']);
  assert.ok(calls.every((c) => c.url.startsWith('https://oauth2.googleapis.com/') || c.url.startsWith('https://gmailpostmastertools.googleapis.com/')), JSON.stringify(calls.map((c) => c.url)));
  assert.match(calls[0].body, /refresh_token=refresh-token-ABC/); assert.match(calls[1].url, /\/v1\/domains\/roof\.example\/trafficStats/);
  const page = JSON.stringify(await a.read('email-reputation', '&tab=postmaster'));
  assert.ok(!/refresh-token-ABC|client-secret-XYZ|ya29/.test(page), 'no secret reaches the page or API'); assert.match(page, /"spamRate":0.4/);
  const status = (await a.read('email-reputation')).extra.rep;
  assert.equal(status.level, 'act'); assert.match(status.steps.join(' '), /Google reports a spam rate of 0\.4%/);
  assert.equal((await b.read('email-reputation', '&tab=postmaster')).extra.pm.connected, false, 'another workspace is not connected');
  dg.setPostmasterFetch(async (url) => (String(url).startsWith('https://oauth2') ? { ok: true, status: 200, json: async () => ({ access_token: 'x' }) } : { ok: false, status: 403, json: async () => ({}) }));
  assert.equal((await a.act('email-reputation', { action: 'check-postmaster' })).statusCode, 404);
  assert.equal((await one('SELECT last_status FROM crm_postmaster WHERE workspace_id=?', [a.workspaceId])).last_status, 'error');
  await a.must('email-reputation', { action: 'disconnect-postmaster' });
  assert.equal((await a.read('email-reputation', '&tab=postmaster')).extra.pm.connected, false);
});

// ---------------- builder blocks and the block library (GHL-291) ----------------
test('builder: new block types work in a campaign through the page buttons; a block saved to the library can be added elsewhere; no cross-workspace or cross-project reach', async () => {
  const a = await tenant('a'); const b = await tenant('b'); const second = await secondProject(a); const rep = await addUser(a, 'member', 'Riley Rep');
  await a.must('campaigns', { action: 'save-campaign', name: 'Spring', channel: 'email', subject: 'Spring offers', blocks: JSON.stringify([{ type: 'heading', text: 'Hello', level: 1 }]) });
  const k = await one('SELECT id FROM crm_campaigns WHERE workspace_id=? AND project_id=?', [a.workspaceId, a.projectId]);
  const add = (payload) => a.act('campaigns', { action: 'add-block', target: 'campaign', campaign_id: k.id, ...payload });
  assert.equal((await add({ block_type: 'social', items: 'facebook | https://example.com/fb\ninstagram | https://example.com/ig' })).statusCode, 200);
  assert.equal((await add({ block_type: 'menu', items: 'Home | https://example.com' })).statusCode, 200);
  assert.equal((await add({ block_type: 'product', title: 'Roof check', price: 'Call for a quote', url: 'https://example.com/check', button_label: 'Book' })).statusCode, 200);
  assert.equal((await add({ block_type: 'columns', col_1_title: 'Repairs', col_1_text: 'Leaks fixed', col_2_title: 'Inspections', col_2_text: 'Free look', col_2_button: 'Book', col_2_url: 'https://example.com/book' })).statusCode, 200);
  assert.equal((await add({ block_type: 'video', url: 'https://youtu.be/abcdefghijk' })).statusCode, 200);
  assert.equal((await add({ block_type: 'social', items: 'facebook | javascript:alert(1)' })).statusCode, 400, 'script addresses are refused');
  assert.equal((await add({ block_type: 'columns', col_1_title: 'Only one', col_1_text: 'x' })).statusCode, 400);
  const row = await one('SELECT blocks FROM crm_campaigns WHERE id=?', [k.id]);
  assert.deepEqual(JSON.parse(row.blocks).map((x) => x.type), ['heading', 'social', 'menu', 'product', 'columns', 'video']);
  const prev = await a.b.get(`/crm/campaigns?project=${a.projectId}&edit=${k.id}`);
  assert.equal(prev.statusCode, 200); assert.match(prev.body, /Columns \(2 or 3\)/); assert.match(prev.body, /Save to library/);
  // save the product block (index 3) to the library, then add it to a second campaign
  assert.equal((await rep.act('email-system', { action: 'save-block', target: 'campaign', campaign_id: k.id, index: 3, name: 'Roof check card' })).statusCode, 403);
  const saved = await a.must('email-system', { action: 'save-block', target: 'campaign', campaign_id: k.id, index: 3, name: 'Roof check card' });
  assert.equal((await a.act('email-system', { action: 'save-block', target: 'campaign', campaign_id: k.id, index: 3, name: 'Roof check card' })).statusCode, 409);
  assert.equal((await a.act('email-system', { action: 'save-block', target: 'campaign', campaign_id: k.id, index: 99, name: 'Nothing' })).statusCode, 400);
  assert.equal((await b.act('email-system', { action: 'save-block', target: 'campaign', campaign_id: k.id, index: 0, name: 'Steal' })).statusCode, 404, 'another workspace\'s campaign');
  assert.deepEqual((await a.read('email-system', '&tab=blocks')).extra.blocks.map((x) => [x.name, x.type]), [['Roof check card', 'product']]);
  assert.equal((await b.read('email-system', '&tab=blocks')).extra.blocks.length, 0);
  assert.equal((await second.read('email-system', '&tab=blocks')).extra.blocks.length, 0, 'another project of the same workspace');
  await a.must('campaigns', { action: 'save-campaign', name: 'Summer', channel: 'email', subject: 'Summer', blocks: JSON.stringify([{ type: 'heading', text: 'Summer', level: 1 }]) });
  const k2 = await one('SELECT id FROM crm_campaigns WHERE workspace_id=? AND name=?', [a.workspaceId, 'Summer']);
  await a.must('email-system', { action: 'use-block', target: 'campaign', campaign_id: k2.id, saved_id: saved.id });
  assert.deepEqual(JSON.parse((await one('SELECT blocks FROM crm_campaigns WHERE id=?', [k2.id])).blocks).map((x) => x.type), ['heading', 'product']);
  assert.equal((await b.act('email-system', { action: 'use-block', target: 'campaign', campaign_id: k2.id, saved_id: saved.id })).statusCode, 404);
  const bk = await b.must('campaigns', { action: 'save-campaign', name: 'B camp', channel: 'email', subject: 'B' });
  assert.equal((await b.act('email-system', { action: 'use-block', target: 'campaign', campaign_id: bk.id, saved_id: saved.id })).statusCode, 404, 'a saved block of another workspace');
  assert.equal((await second.act('email-system', { action: 'use-block', target: 'campaign', campaign_id: k2.id, saved_id: saved.id })).statusCode, 404, 'the other project cannot use it either');
  assert.equal((await rep.act('email-system', { action: 'delete-block', saved_id: saved.id })).statusCode, 403);
  assert.equal((await b.act('email-system', { action: 'delete-block', saved_id: saved.id })).statusCode, 404);
  await a.must('email-system', { action: 'delete-block', saved_id: saved.id });
  assert.equal((await a.read('email-system', '&tab=blocks')).extra.blocks.length, 0);
});

// ---------------- brand kit extras (GHL-320) ----------------
test('brand board: a second logo, up to five fonts, and a draft kit made from a web page through the network guard', async () => {
  const a = await tenant('a'); const b = await tenant('b'); const rep = await addUser(a, 'member', 'Riley Rep');
  const board = await a.must('brand-boards', { action: 'save-board', title: 'Main', status: 'draft', logo_url: 'https://example.com/logo.png', logo2_url: 'https://example.com/mark.png', font_heading: 'Lora', font_body: 'Roboto', font_extra: 'Open Sans, Inter, Merriweather' });
  const shown = (await a.read('brand-boards')).extra.boards.find((x) => x.id === Number(board.id));
  assert.equal(shown.logo2, 'https://example.com/mark.png'); assert.deepEqual(shown.fonts.extra, ['Open Sans', 'Inter', 'Merriweather']);
  assert.equal((await a.act('brand-boards', { action: 'save-board', title: 'Too many', font_extra: 'A1, B2, C3, D4' })).statusCode, 400, 'five fonts in all');
  assert.equal((await a.act('brand-boards', { action: 'save-board', title: 'Bad logo', logo2_url: 'javascript:alert(1)' })).statusCode, 400);
  assert.equal((await a.act('brand-boards', { action: 'save-board', title: 'Bad font', font_extra: 'Bad<font>' })).statusCode, 400);
  const html = '<html><head><title>Roof Co</title><meta name="theme-color" content="#1f6feb"><style>a{color:#b42318} p{font-family:Lora,serif}</style></head><body><img src="/logo.svg" alt="logo"></body></html>';
  const made = await dg.boardFromSite(a.scope, { url: 'https://roof.example/' }, { fetchPage: async () => ({ html, finalUrl: 'https://roof.example/' }) });
  assert.equal(made.found.logo, true);
  const kit = (await a.read('brand-boards')).extra.boards.find((x) => x.id === made.id);
  assert.deepEqual([kit.status, kit.title, kit.logo.url, kit.colors.primary, kit.colors.secondary], ['draft', 'Roof Co', 'https://roof.example/logo.svg', '#1f6feb', '#b42318']);
  assert.equal(kit.isDefault, false, 'a kit made from a page is a draft; nothing styles emails until the owner activates it');
  // the page is read through the network guard: a private address is refused before any connection
  await assert.rejects(() => dg.boardFromSite(a.scope, { url: 'http://127.0.0.1:9/' }), (e) => e.statusCode === 502);
  await assert.rejects(() => dg.boardFromSite(a.scope, { url: 'http://169.254.169.254/latest/meta-data/' }), (e) => e.statusCode === 502);
  await assert.rejects(() => dg.boardFromSite(a.scope, { url: 'ftp://example.com/' }), (e) => e.statusCode === 400);
  assert.equal((await rep.act('brand-boards', { action: 'create-from-site', url: 'https://roof.example/' })).statusCode, 403);
  assert.equal((await b.read('brand-boards')).extra.boards.length, 0, 'another workspace sees none of it');
  assert.equal((await b.act('brand-boards', { action: 'save-board', board_id: board.id, title: 'Hijack' })).statusCode, 404);
});
