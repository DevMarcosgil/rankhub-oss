// test/crm.email-w23.browser.test.js — W2.3 in a real Chrome: the contact's topic preferences page and the sender confirmation page work as a person would use
// them, a click on a campaign link lands on the stored address, and the new pages fit a 390 px phone with no sideways scroll. Needs MariaDB and Chrome;
// skips without Chrome. Fixture data only; the email transport is a fake.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const msg = await import('../src/crm/messaging.js');
const out = await import('../src/crm/email-out.js');
const w23 = await import('../src/crm/email-w23.js');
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

async function boot({ width = 1280, mobile = false } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: 'w23@example.com', password: 'longenough123', workspaceName: 'W23 Co' });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', 'w23.example.com']);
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

test('the topic preferences page, the sender confirmation page and a campaign link work in a browser, and the new pages fit a 390 px phone with no sideways scroll', { skip }, async () => {
  const t = await boot({ width: 390, mobile: true });
  try {
    await q(`INSERT INTO crm_workspace_settings (workspace_id, outbound_email, quiet_start, quiet_end, track_opens, sender_email) VALUES (?,1,'00:00','00:00',0,'office@roof.example')`, [t.workspaceId]);
    const offers = await w23.saveTopic(t.scope, { name: 'Seasonal offers', description: 'Twice a year' });
    const news = await w23.saveTopic(t.scope, { name: 'Company news' });
    const c = await crm.createContactTx(t.scope, { name: 'Amy Adams', email: 'amy@example.com' });
    await msg.setConsent(t.scope, { contact_id: c.id, channel: 'email', status: 'granted', source: 'Test form' });
    const conv = await msg.openConversation(t.scope, { contact_id: c.id, channel: 'email' });
    const camp = await msg.saveCampaign(t.scope, { name: 'Fall', channel: 'email', subject: 'Gutters', body: 'Hi' });
    const token = crypto.randomBytes(16).toString('hex');
    const m = await q(`INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, campaign_id, sent_at, click_token, link_urls, provider_message_id)
      VALUES (?,?,?,'email','outbound','amy@example.com','Gutters','Hi','sent',?,DATE_SUB(NOW(), INTERVAL 1 HOUR),?,?,?)`,
    [t.workspaceId, t.projectId, conv.id, camp.id, token, JSON.stringify(['https://example.com/offer']), `rh.7001.${crypto.randomBytes(6).toString('hex')}@roof.example`]);
    const messageId = Number(m.insertId);

    // the contact's own preferences page: untick one topic, save, and the choice is stored
    let r = await t.phone.open(`${t.base}/prefs/${w23.prefToken(messageId)}`);
    assert.equal(r.overflow, false, `prefs: sideways scroll ${JSON.stringify(r.offenders)}`);
    assert.match(await t.phone.evaluate('document.body.innerText'), /Seasonal offers/);
    await t.phone.evaluate(`document.querySelector('input[name="keep"][value="${offers.id}"]').click()`);
    await t.phone.evaluate(`document.querySelector('form[action^="/prefs/"] button').click()`);
    await waitFor(t.phone, `!!document.querySelector('[data-saved]')`, (v) => v === true);
    assert.deepEqual((await q('SELECT topic_id FROM crm_topic_optouts WHERE workspace_id=?', [t.workspaceId])).map((x) => Number(x.topic_id)), [Number(offers.id)]);
    assert.equal(await t.phone.evaluate(`document.querySelector('input[name="keep"][value="${news.id}"]').checked`), true, 'the other topic stays ticked');

    // the sender confirmation page: opening it confirms nothing, the button does
    await w23.requestSenderVerification(t.scope, { address: 'office@roof.example' }, { send: async (ws, mail) => { t.mail = mail; return { sent: true }; } });
    const vtoken = /\/vs\/([A-Za-z0-9_-]+)/.exec(t.mail.text)[1];
    r = await t.phone.open(`${t.base}/vs/${vtoken}`);
    assert.equal(r.overflow, false);
    assert.equal((await one('SELECT verified_at FROM crm_sender_verifications WHERE workspace_id=?', [t.workspaceId])).verified_at, null);
    await t.phone.evaluate(`document.querySelector('form[action^="/vs/"] button').click()`);
    await waitFor(t.phone, `document.body.innerText`, (v) => /is confirmed/.test(v));
    assert.ok((await w23.verifiedSet(t.workspaceId)).has('office@roof.example'));

    // a campaign link lands on the stored address and is counted on that link
    const hit = await fetch(`${t.base}/k/${token}/0?url=https://evil.example/`, { redirect: 'manual', headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36' } });
    assert.equal(hit.status, 302); assert.equal(hit.headers.get('location'), 'https://example.com/offer', 'only the stored address, never one from the query');
    const row = await waitFor_db(`SELECT clicks FROM crm_email_link_clicks WHERE message_id=? AND link_index=0`, [messageId]);
    assert.equal(Number(row[0].clicks), 1);

    // the new pages and the editor fit the phone
    for (const path of ['email-stats', `email-stats?campaign=${camp.id}`, `email-stats?campaign=${camp.id}&tab=links`, `email-stats?campaign=${camp.id}&tab=contacts&metric=sent`, `email-stats?campaign=${camp.id}&tab=tagging`,
      'email-trust', 'email-trust?tab=sender', 'email-trust?tab=types', 'email-trust?tab=topics', 'email-trust?tab=webhooks', 'email-system', 'email-system?tab=blocks',
      'email-reputation', 'email-reputation?tab=checks', 'email-reputation?tab=postmaster', 'brand-boards', `campaigns?edit=${camp.id}`]) {
      r = await t.phone.open(`${t.base}/crm/${path}${path.includes('?') ? '&' : '?'}project=${t.projectId}`);
      assert.equal(r.overflow, false, `${path}: sideways scroll ${JSON.stringify(r.offenders)}`);
    }
  } finally { await t.done(); }
});
async function waitFor_db(sql, args, ms = 8000) {
  const end = Date.now() + ms; let v = [];
  while (Date.now() < end) { v = await q(sql, args); if (v.length) return v; await sleep(150); }
  return v;
}
