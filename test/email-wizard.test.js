// Connect Email wizard (EMAIL_WIZARD): the three sending paths, OAuth connect with mocked Google/Microsoft,
// the gate chain still ruling OAuth sends, the honest managed state, and the arm switch that stays off until
// the owner taps it on. Needs MariaDB on its own database; nothing reaches a real network.
import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import { createBrowser, dbAvailable, resetTables } from './helpers.js';

process.env.ROS_FULL_SUITE = '1';
process.env.EMAIL_WIZARD = '1';
process.env.EMAIL_OAUTH_GOOGLE_CLIENT_ID = 'google-client-id';
process.env.EMAIL_OAUTH_GOOGLE_CLIENT_SECRET = 'google-client-secret';
// Microsoft intentionally NOT configured in this process: its card must say so honestly.
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const oauth = await import('../src/crm/email-oauth.js');
const out = await import('../src/crm/email-out.js');
const msg = await import('../src/crm/messaging.js');
const store = await import('../src/crm/store.js');
const prov = await import('../src/crm/email-providers.js');

let app, owner, browser, projectId, calls;
const page = (extra = '') => `/ros/settings/email-wizard?project=${projectId}${extra}`;
const scope = () => ({ workspaceId: owner.workspaceId, projectId, userId: owner.userId, role: 'owner' });

// A fake for every Google endpoint the wizard touches. Records calls; the token from the code exchange is
// already stale (expires_in 0) so the first send must refresh it.
function fakeGoogle() {
  calls = [];
  oauth.setOAuthHttp(async (url, opts = {}) => {
    calls.push({ url, opts });
    const json = (obj, status = 200) => ({ ok: status < 300, status, json: async () => obj, text: async () => JSON.stringify(obj) });
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const body = new URLSearchParams(opts.body);
      if (body.get('grant_type') === 'refresh_token') return json({ access_token: 'ya29.refreshed', expires_in: 3600 });
      return json({ access_token: 'ya29.stale', refresh_token: 'rt-google-1', expires_in: 0 });
    }
    if (url.startsWith('https://openidconnect.googleapis.com/v1/userinfo')) return json({ email: 'owner@gmail.example' });
    if (url.startsWith('https://gmail.googleapis.com/gmail/v1/users/me/messages/send')) return json({ id: 'gm-1', threadId: 'th-1' });
    throw new Error('unexpected url ' + url);
  });
}
const gmailSends = () => calls.filter((c) => c.url.includes('messages/send'));
const rawOf = (call) => Buffer.from(JSON.parse(call.opts.body).raw, 'base64url').toString('utf8');

before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { oauth.setOAuthHttp(null); out.setTransport(null); await app?.close(); await closePool(); });
// resetTables wipes the fixtures too, so the owner/workspace/project are rebuilt after every reset.
beforeEach(async () => {
  await resetTables();
  owner = await createWorkspaceWithOwner({ name: 'Wiz', email: 'wizard@example.com', password: 'owner-secret-123', workspaceName: 'Wizard WS' });
  await setWorkspaceApps(owner.workspaceId, APP_KEYS);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [owner.workspaceId, 'Wizard Project', 'wizard.example.com']);
  projectId = Number(p.insertId);
  browser = createBrowser(app, { cookie: 'rh_session=' + signSession({ uid: owner.userId, wid: owner.workspaceId, sv: 0, exp: Date.now() + 3600000 }) });
  fakeGoogle();
  out.setTransport(async () => ({ sent: false, reason: 'smtp must not be used in this test' }), { configured: false });
});

// Walk the real connect flow in the browser: wizard page -> Google dialog -> callback -> provider saved.
async function connectGoogle() {
  const start = await browser.get(page().replace('/email-wizard?', '/email-wizard/connect/google?'));
  assert.equal(start.statusCode, 302, start.body.slice(0, 200));
  const dialog = new URL(start.headers.location);
  assert.equal(dialog.origin + dialog.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(dialog.searchParams.get('scope'), 'https://www.googleapis.com/auth/gmail.send openid email');
  assert.equal(dialog.searchParams.get('client_id'), 'google-client-id');
  const cb = await browser.get(`/email-wizard/callback/google?code=fake-code&state=${encodeURIComponent(dialog.searchParams.get('state'))}`);
  assert.equal(cb.statusCode, 303, cb.body.slice(0, 200));
  assert.match(cb.headers.location, /connected=google/);
  return (await prov.listProviders(scope()))[0];
}

test('step 1: three plain cards, Google ready, Microsoft honestly not configured, advanced link to the existing form', async () => {
  const res = await browser.get(page());
  assert.equal(res.statusCode, 200, res.body.slice(0, 250));
  assert.match(res.body, /My Gmail \/ Google Workspace/);
  assert.match(res.body, /My Outlook \/ Microsoft 365/);
  assert.match(res.body, /RankHub sends for me/);
  assert.match(load(res.body)('#step1').text(), /isn't set up on this server yet/); // the Microsoft card, no dead button
  assert.match(res.body, /\/crm\/email-delivery\?project=/); // Advanced (SMTP / Mailgun)
  assert.match(res.body, /Outbound email is off/);
});

test('owner-only: an admin gets 403, the wrong project gets 404, a raw POST without CSRF gets 403', async () => {
  await q("UPDATE users SET role='admin' WHERE id=?", [owner.userId]);
  try { assert.equal((await browser.get(page())).statusCode, 403); } finally { await q("UPDATE users SET role='owner' WHERE id=?", [owner.userId]); }
  assert.equal((await browser.get(`/ros/settings/email-wizard?project=${projectId + 999}`)).statusCode, 404);
  const raw = await app.inject({ url: page(), method: 'POST', payload: { action: 'arm', confirm: '1' }, headers: { cookie: browser.cookie() } });
  assert.equal(raw.statusCode, 403);
  assert.equal(Number((await out.emailSettings(owner.workspaceId)).outbound_email), 0);
});

test('google connect: code exchange saves a sealed provider; the tokens never sit in the row in plain text', async () => {
  const row = await connectGoogle();
  assert.equal(row.kind, 'google');
  assert.equal(row.username, 'owner@gmail.example');
  assert.equal(row.from_email, 'owner@gmail.example');
  const raw = await one('SELECT secret FROM crm_email_providers WHERE id=?', [row.id]);
  assert.ok(!raw.secret.includes('ya29.stale') && !raw.secret.includes('rt-google-1'), 'secret column holds no plain token');
  const tokens = oauth.openOAuthTokens(await prov.providerRow(owner.workspaceId, row.id));
  assert.equal(tokens.access_token, 'ya29.stale');
  assert.equal(tokens.refresh_token, 'rt-google-1');
  const html = await browser.get(page());
  assert.match(html.body, /Connected as owner@gmail\.example/);
});

test('microsoft connect refuses honestly while the server has no app keys', async () => {
  assert.equal(oauth.oauthReady('microsoft'), false);
  const res = await browser.get(page().replace('/email-wizard?', '/email-wizard/connect/microsoft?'));
  assert.equal(res.statusCode, 303);
  const html = await browser.get(page('&error=' + encodeURIComponent('x')));
  assert.equal(html.statusCode, 200);
  assert.equal((await prov.listProviders(scope())).length, 0, 'nothing was saved');
});

test('managed path: honest while the server mailbox is unset; the form saves the name and reply-to only', async () => {
  const res = await browser.get(page());
  assert.match(load(res.body)('#step1').text(), /Managed sending isn't enabled on this server yet/);
  const save = await browser.post(page(), { action: 'managed', display_name: 'Acme Roofing', reply_to: 'office@acme.example' });
  assert.equal(save.statusCode, 303, save.body.slice(0, 200));
  const s = await out.emailSettings(owner.workspaceId);
  assert.equal(s.sender_name, 'Acme Roofing');
  assert.equal(s.reply_to, 'office@acme.example');
  assert.equal(Number(s.outbound_email), 0, 'saving the managed form never arms sending');
});

test('gate chain: a CRM email stays blocked while the switch is off, then sends through Google once armed (with a token refresh)', async () => {
  await connectGoogle();
  await q(`INSERT INTO crm_workspace_settings (workspace_id, quiet_start, quiet_end, quiet_tz, outbound_email, sender_email, sender_name)
    VALUES (?, '00:00', '00:00', 'America/New_York', 0, 'owner@gmail.example', 'Acme')
    ON DUPLICATE KEY UPDATE quiet_start='00:00', quiet_end='00:00', outbound_email=0, sender_email='owner@gmail.example'`, [owner.workspaceId]);
  const c = await store.createContactTx(scope(), { name: 'Pat Customer', email: 'pat@customer.example' });
  await msg.setConsent(scope(), { contact_id: c.id, channel: 'email', status: 'granted', source: 'Signed form' });
  const conv = await msg.openConversation(scope(), { contact_id: c.id, channel: 'email' });
  const draft = await msg.saveDraft(scope(), { conversation_id: conv.id, subject: 'Your invoice', body: 'Hello from the shop' });

  const blocked = await out.deliver(owner.workspaceId, draft.id, { projectId });
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.reason, /Outbound email is off/);
  assert.equal(gmailSends().length, 0, 'nothing reached Google while the switch was off');

  const arm = await browser.post(page(), { action: 'arm', confirm: '1' });
  assert.equal(arm.statusCode, 303, arm.body.slice(0, 200));
  assert.equal(Number((await out.emailSettings(owner.workspaceId)).outbound_email), 1);
  assert.ok(await one("SELECT id FROM crm_activity WHERE workspace_id=? AND action='email.switch'", [owner.workspaceId]), 'the flip is activity-logged');

  const sent = await out.deliver(owner.workspaceId, draft.id, { projectId });
  assert.equal(sent.status, 'sent', JSON.stringify(sent));
  assert.equal(gmailSends().length, 1);
  const raw = rawOf(gmailSends()[0]);
  assert.match(raw, /Subject: Your invoice/);
  assert.match(raw, /To: pat@customer\.example/);
  const refresh = calls.find((c) => c.url.includes('oauth2.googleapis.com/token') && new URLSearchParams(c.opts.body).get('grant_type') === 'refresh_token');
  assert.ok(refresh, 'the stale token was refreshed before sending');
  const row = (await prov.listProviders(scope()))[0];
  assert.equal(oauth.openOAuthTokens(await prov.providerRow(owner.workspaceId, row.id)).access_token, 'ya29.refreshed', 'the refreshed token was sealed back');
});

test('arm switch: no flip without an explicit confirm', async () => {
  const res = await browser.post(page(), { action: 'arm' });
  assert.equal(res.statusCode, 303);
  assert.equal(Number((await out.emailSettings(owner.workspaceId)).outbound_email), 0);
});

test('test send goes to the signed-in owner only, whatever the form says', async () => {
  await connectGoogle();
  const res = await browser.post(page(), { action: 'test', to: 'someoneelse@example.com' });
  assert.equal(res.statusCode, 303, res.body.slice(0, 200));
  assert.equal(gmailSends().length, 1);
  const raw = rawOf(gmailSends()[0]);
  assert.match(raw, /To: wizard@example\.com/);
  assert.ok(!raw.includes('someoneelse@example.com'));
});

test('dns step: the existing checker runs and the page explains it in plain words', async () => {
  await q(`INSERT INTO crm_workspace_settings (workspace_id, sender_email) VALUES (?, 'owner@gmail.example')
    ON DUPLICATE KEY UPDATE sender_email='owner@gmail.example'`, [owner.workspaceId]);
  out.setResolveTxt(async (name) => {
    if (name === 'gmail.example') return [['v=spf1 include:_spf.google.com ~all']];
    if (name === '_dmarc.gmail.example') return [['v=DMARC1; p=none']];
    return [];
  });
  const res = await browser.post(page(), { action: 'dns' });
  assert.equal(res.statusCode, 303, res.body.slice(0, 200));
  const html = await browser.get(page());
  assert.match(html.body, /SPF: OK/);
  assert.match(html.body, /DMARC: OK/);
  assert.match(html.body, /DKIM: missing/);
  out.setResolveTxt(null);
});

test('microsoft send: Graph sendMail shape, no refresh while the token is fresh', async () => {
  const saved = await oauth.saveOAuthProvider(scope(), 'microsoft', 'owner@outlook.example', { access_token: 'ms-token-1', refresh_token: 'ms-rt', expires_at: Date.now() + 3600000 });
  const seen = [];
  oauth.setOAuthHttp(async (url, opts = {}) => { seen.push({ url, opts }); return { ok: true, status: 202, json: async () => ({}), text: async () => '' }; });
  const row = await prov.providerRow(owner.workspaceId, saved.id);
  const r = await prov.sendVia({ type: 'provider', provider: row }, { to: 'pat@customer.example', subject: 'Hi there', text: 'Body text', from: 'owner@outlook.example' }, async () => ({ sent: false, reason: 'smtp must not be used' }));
  assert.equal(r.sent, true, JSON.stringify(r));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://graph.microsoft.com/v1.0/me/sendMail');
  const payload = JSON.parse(seen[0].opts.body);
  assert.equal(payload.message.subject, 'Hi there');
  assert.deepEqual(payload.message.toRecipients, [{ emailAddress: { address: 'pat@customer.example' } }]);
  assert.equal(payload.message.body.content, 'Body text');
});
