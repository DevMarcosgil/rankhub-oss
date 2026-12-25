// test/r13-crm.dns.test.js — r13 CRM track (2026-10-06), GHL #97: the sending-domain check on /crm/email-settings.
// SPF, DKIM (common provider selectors at <selector>._domainkey.<domain>) and DMARC by public DNS TXT lookups (faked
// here: no network), pass/fail per check and the record to add for each failing one. $0 and nothing is sent: the email
// transport is never called. The stored result always fits its VARCHAR(1000) column as whole JSON.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const out = await import('../src/crm/email-out.js');

let app;
const calls = [];
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); out.setTransport(async (m) => { calls.push(m); return { sent: true }; }, { configured: true }); });
after(async () => { out.setTransport(null); out.setResolveTxt(null); await app?.close(); await closePool(); });
beforeEach(resetTables);

const notFound = () => Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
// A fake resolver: records per name; anything else is NXDOMAIN.
const fake = (records) => async (name) => { if (records[name]) return records[name]; throw notFound(); };

async function owner() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'dns-owner@example.com', password: 'longenough123', workspaceName: 'WS dns' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'MGR', 'dns.example']);
  const b = createBrowser(app, { cookie: `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}` });
  await out.saveEmailSettings({ workspaceId, projectId: p.insertId, userId }, { sender_email: 'news@mgr-example.com' });
  return { workspaceId, projectId: p.insertId, b };
}

test('all three pass: DKIM found at a common selector, nothing to add', async () => {
  const t = await owner();
  const r = await out.checkSenderDns(t.workspaceId, { resolveTxt: fake({
    'mgr-example.com': [['v=spf1 include:_spf.google.com ~all']],
    '_dmarc.mgr-example.com': [['v=DMARC1; p=quarantine; rua=mailto:d@mgr-example.com']],
    'google._domainkey.mgr-example.com': [['v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA', 'more']],
  }) });
  assert.equal(r.spf, 'pass'); assert.equal(r.dmarc, 'pass'); assert.equal(r.dkim, 'pass');
  assert.equal(r.dkim_selector, 'google');
  assert.equal(r.dmarc_policy, 'quarantine');
  assert.deepEqual(r.advice, { spf: '', dmarc: '', dkim: '' });
  assert.equal(calls.length, 0, 'nothing sent');
});

test('all three fail: each shows the record to add; the provider include follows the SMTP host', async () => {
  const t = await owner();
  const r = await out.checkSenderDns(t.workspaceId, { resolveTxt: fake({ 'mgr-example.com': [['google-site-verification=abc']] }) });
  assert.equal(r.spf, 'missing'); assert.equal(r.dmarc, 'missing'); assert.equal(r.dkim, 'missing');
  assert.match(r.advice.spf, /^TXT {2}mgr-example\.com {2}"v=spf1 include:<your email provider> ~all"$/);
  assert.equal(r.advice.dmarc, 'TXT  _dmarc.mgr-example.com  "v=DMARC1; p=none; rua=mailto:dmarc@mgr-example.com"');
  assert.match(r.advice.dkim, /<selector>\._domainkey\.mgr-example\.com/);
  assert.match(r.advice.dkim, /google, selector1, selector2/);
  assert.match(out.dnsAdvice(r, { smtpHost: 'smtp.gmail.com' }).spf, /include:_spf\.google\.com/);
  assert.match(out.dnsAdvice(r, { smtpHost: 'smtp.office365.com' }).spf, /include:spf\.protection\.outlook\.com/);
  // A record that is not a DKIM key (no v=DKIM1 / p=) does not count.
  const r2 = await out.checkSenderDns(t.workspaceId, { resolveTxt: fake({ 'selector1._domainkey.mgr-example.com': [['hello world']] }) });
  assert.equal(r2.dkim, 'missing');
  assert.equal(calls.length, 0);
});

test('the page: owner runs the check, the table shows pass/fail and the record to add; long records still store whole JSON', async () => {
  const t = await owner();
  const long = 'v=spf1 ' + Array.from({ length: 60 }, (_, i) => `include:spf${i}.example.net`).join(' ') + ' ~all';
  out.setResolveTxt(fake({
    'mgr-example.com': [[long]],
    '_dmarc.mgr-example.com': [['v=DMARC1; p=none; ' + 'x'.repeat(600)]],
    'selector2._domainkey.mgr-example.com': [['v=DKIM1; k=rsa; p=' + 'A'.repeat(900)]],
  }));
  const r = await t.b.post(`/crm/email-settings?project=${t.projectId}`, { action: 'check-dns' });
  assert.equal(r.statusCode, 303, r.body);
  const row = await one('SELECT dns_result FROM crm_workspace_settings WHERE workspace_id=?', [t.workspaceId]);
  assert.ok(row.dns_result.length <= 1000);
  const stored = JSON.parse(row.dns_result);
  assert.equal(stored.dkim, 'pass'); assert.equal(stored.dkim_selector, 'selector2'); assert.equal(stored.spf, 'pass');
  const page = await t.b.get(`/crm/email-settings?project=${t.projectId}`);
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /data-dns-check/);
  assert.match(page.body, /Record to add/);
  assert.match(page.body, /DKIM \(&lt;selector&gt;\._domainkey\.mgr-example\.com\)/);
  assert.match(page.body, /selector selector2/);
  assert.match(page.body, /Check SPF and DMARC, plus DKIM/);
  // Now everything missing: the page shows the DMARC record to add.
  out.setResolveTxt(fake({}));
  await t.b.post(`/crm/email-settings?project=${t.projectId}`, { action: 'check-dns' });
  const page2 = await t.b.get(`/crm/email-settings?project=${t.projectId}`);
  assert.ok(page2.body.includes('TXT  _dmarc.mgr-example.com  &#34;v=DMARC1; p=none; rua=mailto:dmarc@mgr-example.com&#34;') || page2.body.includes('TXT  _dmarc.mgr-example.com  &quot;v=DMARC1; p=none; rua=mailto:dmarc@mgr-example.com&quot;'), 'DMARC record to add');
  assert.equal(calls.length, 0, 'the check never sends anything');
  out.setResolveTxt(null);
});
