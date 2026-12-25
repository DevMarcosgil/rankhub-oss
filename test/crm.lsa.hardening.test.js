// test/crm.lsa.hardening.test.js: review of the live Google LSA Gmail sync (#145), before it is turned on.
//   1. the sender is the From header's real address (never its display name), and a Google DKIM pass when the
//      Authentication-Results / ARC header is there; anything else is dropped and only counted;
//   2. one lead that fails (a 409 from createContact) is recorded without PII, skipped next time, listed as
//      "needs attention", and the Gmail cursor is still saved;
//   3. the sync pages through every message oldest-first and moves the cursor only past what it processed;
//   4. a project's Gmail sync needs its own LSA Customer ID (one account = one project), so no lead lands twice;
//   5. a follow-up with no conversation creates the lead; later messages of that conversation attach to it;
//   6. "Disconnect Gmail" drops the stored grant and stops the job, with no call to Google's /revoke.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { load } from 'cheerio';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client-id';
process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test-client-secret';
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'lsa');
const fx = (name) => JSON.parse(fs.readFileSync(path.join(FIX, name), 'utf8'));
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const parse = await import('../src/crm/lsa-parse.js');
const lsa = await import('../src/crm/lsa.js');
const google = await import('../src/integrations/google.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app.close(); await closePool(); });
beforeEach(resetTables);

const ACCOUNT = '000-000-0002'; // call.json, message-reply.json, message-request-anonymous.json
async function scopeFor(email, domain = 'acmeroofing.example') {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', domain]);
  return { workspaceId, projectId: p.insertId, userId, role: 'owner' };
}
const count = async (sql, args = []) => Number((await one(sql, args)).n);
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
const withGmail = (s) => google.saveConnector(s.workspaceId, { refresh_token: 'r', access_token: 'tok', expires_at: Date.now() + 3600000, scope: `${google.scopesFor().join(' ')} ${lsa.GMAIL_SCOPE}` });

// A call notice with its own call time, so each one is its own lead.
const callText = (day, minute) => fx('call.json').text.replace('10/01/2026 at 5:13 PM', `10/${String(day).padStart(2, '0')}/2026 at 5:${String(minute).padStart(2, '0')} PM`);
// A fake Gmail mailbox: list honours after:/newer_than: and pages (newest first, like Gmail); get returns format=full.
function mailbox(msgs, { pageSize = 100, failGet = new Set() } = {}) {
  const calls = [];
  const http = async (url) => {
    calls.push(url);
    const u = new URL(url);
    if (u.pathname.endsWith('/messages')) {
      const qs = u.searchParams.get('q') || '';
      const after = /after:(\d+)/.exec(qs); const newer = /newer_than:(\d+)d/.exec(qs);
      const min = after ? Number(after[1]) * 1000 : newer ? Date.now() - Number(newer[1]) * 86400000 : 0;
      const all = msgs.filter(m => m.ms > min).sort((a, b) => b.ms - a.ms);
      const start = Number(u.searchParams.get('pageToken') || 0);
      const size = Math.min(pageSize, Number(u.searchParams.get('maxResults') || 100));
      const page = all.slice(start, start + size);
      return { ok: true, json: async () => ({ messages: page.map(m => ({ id: m.id })), ...(start + size < all.length ? { nextPageToken: String(start + size) } : {}) }) };
    }
    const id = decodeURIComponent(u.pathname.split('/').pop());
    if (failGet.has(id)) { failGet.delete(id); return { ok: false, status: 503, json: async () => ({ error: { message: 'backend error' } }) }; }
    const m = msgs.find(x => x.id === id);
    // Gmail stamps every message its MX accepts with its own Authentication-Results at the top; a test message that
    // names its own headers (or noAuth) replaces that stamp.
    const stamp = m.headers || m.noAuth ? [] : [{ name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@google.com header.s=20230601; spf=pass' }];
    const headers = [...stamp, { name: 'From', value: m.from }, { name: 'Subject', value: m.subject }, ...(m.headers || [])];
    return { ok: true, json: async () => ({ id: m.id, internalDate: String(m.ms), payload: { mimeType: 'multipart/alternative', headers, parts: [{ mimeType: 'text/plain', body: { data: Buffer.from(m.text).toString('base64url') } }] } }) };
  };
  return { http, calls };
}
const callMsg = (id, ms, day, minute, extra = {}) => ({ id, ms, from: 'Google Local Services <localservices-noreply@google.com>', subject: 'New call from a potential customer', text: callText(day, minute), ...extra });

// ---------- 1. sender ----------
test('1 sender: only the real address counts, never the display name; awexpress needs customer-request-<digits>', () => {
  assert.equal(parse.senderAddress('Google <LocalServices-NoReply@google.com>'), 'localservices-noreply@google.com');
  assert.equal(parse.senderAddress('localservices-noreply@google.com'), 'localservices-noreply@google.com');
  for (const good of ['localservices-noreply@google.com', 'Google Local Services <localservices-noreply@google.com>', '"Jo via LSA" <customer-request-5550001111@awexpress.google.com>']) {
    assert.equal(parse.isLsaSender(good), true, good);
  }
  for (const bad of [
    '"localservices-noreply@google.com" <evil@example.com>',
    'localservices-noreply@google.com <evil@example.com>',
    'customer-request-1@awexpress.google.com <evil@example.com>',
    'evil@example.com (localservices-noreply@google.com)',
    'evil@example.com, Google <localservices-noreply@google.com>',
    'customer-request-abc@awexpress.google.com', 'someone@awexpress.google.com',
    'customer-request-1@awexpress.google.com.evil.com', 'localservices-noreply@google.com.evil.com',
    'localservices-noreply@google.com@evil.com', '', 'not an address',
  ]) assert.equal(parse.isLsaSender(bad), false, bad);
  // The parser itself no longer takes a display name: a Gmail message whose real sender is someone else is not a lead.
  assert.equal(parse.parseLsaEmail({ ...fx('call.json'), from: '"localservices-noreply@google.com" <evil@example.com>' }), null);
  assert.equal(parse.parseLsaEmail({ ...fx('message-request.json'), from: '"x" <customer-request-1@awexpress.google.com.evil.com>' }), null);
  assert.equal(parse.parseLsaEmail(fx('call.json')).kind, 'phone', 'the real sender still parses');
});

test('1 sender: Authentication-Results / ARC, when present, must show dkim=pass for google.com', () => {
  const v = (headers) => parse.verifyLsaSender({ from: 'localservices-noreply@google.com', headers });
  // Review of #147: no authentication header at all fails (Gmail stamps every message its MX accepts).
  assert.equal(v([]), false, 'no authentication header: the From line alone proves nothing');
  assert.equal(parse.verifyLsaSender({ from: 'localservices-noreply@google.com' }), false, 'no headers at all');
  assert.equal(v([{ name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.d=google.com header.s=20230601 header.b=abc; spf=pass' }]), true);
  assert.equal(v([{ name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@google.com header.s=20230601; spf=pass' }]), true, 'Gmail writes header.i');
  assert.equal(v([{ name: 'Authentication-Results', value: 'mx.google.com; dkim=fail header.d=google.com; spf=pass' }]), false);
  assert.equal(v([{ name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.d=evil-google.com; spf=pass' }]), false);
  assert.equal(v([{ name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.d=google.com.evil.com' }]), false);
  assert.equal(v([{ name: 'Authentication-Results', value: 'mx.google.com; spf=pass smtp.mailfrom=google.com' }]), false, 'no DKIM result at all');
  // Gmail's own (topmost) result decides; a forged one further down cannot rescue a failure.
  assert.equal(v([{ name: 'Authentication-Results', value: 'mx.google.com; dkim=fail header.d=google.com' }, { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.d=google.com' }]), false);
  assert.equal(v([{ name: 'ARC-Authentication-Results', value: 'i=1; mx.google.com; dkim=pass header.i=@google.com' }]), true);
  assert.equal(v([{ name: 'ARC-Authentication-Results', value: 'i=1; mx.google.com; dkim=none' }]), false);
  assert.equal(parse.verifyLsaSender({ from: '"localservices-noreply@google.com" <evil@example.com>', headers: [{ name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.d=google.com' }] }), false);
  // Review of #147: adversarial shapes.
  const pass = { name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@google.com' };
  // A sender's forged "pass" below Gmail's own result never counts, and neither does a forged ARC result below it.
  assert.equal(v([{ name: 'Authentication-Results', value: 'mx.google.com; dkim=none' }, { name: 'ARC-Authentication-Results', value: 'i=1; mx.google.com; dkim=pass header.i=@google.com' }, pass]), false);
  // Two From lines (Gmail reads the last into input.from): refused whatever either says.
  assert.equal(parse.verifyLsaSender({ from: 'localservices-noreply@google.com', headers: [pass, { name: 'From', value: 'evil@example.com' }, { name: 'from', value: 'localservices-noreply@google.com' }] }), false);
  assert.equal(parse.verifyLsaSender({ from: 'localservices-noreply@google.com', headers: [pass, { name: 'From', value: 'localservices-noreply@google.com' }] }), true, 'one From line');
  // Upper-case domain and local part: the same address.
  assert.equal(parse.verifyLsaSender({ from: 'Google <LOCALSERVICES-NOREPLY@GOOGLE.COM>', headers: [{ name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.d=GOOGLE.COM' }] }), true);
  // Lookalike DKIM domains and identities.
  for (const bad of ['header.d=evilgoogle.com', 'header.d=google.com.evil.com', 'header.i=@google.com.evil.com', 'header.i=google.com@evil.com', 'header.i=@evilgoogle.com', 'header.d=google.co'])
    assert.equal(v([{ name: 'Authentication-Results', value: `mx.google.com; dkim=pass ${bad}` }]), false, bad);
  // Encoded-word display names and comments: only the address counts; a comment makes the header unreadable.
  assert.equal(parse.isLsaSender('=?UTF-8?B?bG9jYWxzZXJ2aWNlcy1ub3JlcGx5QGdvb2dsZS5jb20=?= <evil@example.com>'), false);
  assert.equal(parse.isLsaSender('=?UTF-8?Q?Google?= <localservices-noreply@google.com>'), true);
  assert.equal(parse.isLsaSender('localservices-noreply(comment)@google.com'), false);
  assert.equal(parse.isLsaSender('localservices-noreply@google.com (Google)'), false);
  assert.equal(parse.isLsaSender('<localservices-noreply@google.com> evil@example.com'), false);
});

test('1 sender: the Gmail sync drops spoofed or unsigned mail silently and records only a count', async () => {
  const s = await scopeFor('spoof@example.com');
  await lsa.saveLsaSettings(s, { enabled: '1', customer_ids: ACCOUNT });
  await withGmail(s);
  const now = Date.now();
  const { http } = mailbox([
    callMsg('real', now - 5000, 1, 1, { headers: [{ name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@google.com; spf=pass' }] }),
    callMsg('display', now - 4000, 2, 2, { from: '"localservices-noreply@google.com" <attacker@example.com>' }),
    callMsg('nodkim', now - 3000, 3, 3, { headers: [{ name: 'Authentication-Results', value: 'mx.google.com; dkim=fail header.d=google.com; spf=softfail' }] }),
    callMsg('otherd', now - 2000, 4, 4, { headers: [{ name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.d=example.com' }] }),
    // Review of #147: the right From address with no authentication header (not delivered by Gmail's MX) is dropped.
    callMsg('noauth', now - 1000, 5, 5, { noAuth: true }),
  ]);
  const r = await lsa.syncLsaGmail(s, { http });
  assert.equal(r.created, 1); assert.equal(r.rejected_sender, 4);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_opportunities WHERE project_id=?', [s.projectId]), 1);
  const st = (await lsa.lsaSettings(s.workspaceId, s.projectId)).sync;
  assert.match(st.last_result, /4 not from Google/);
  assert.doesNotMatch(JSON.stringify(st), /attacker/);
});

// ---------- 2. one bad lead ----------
test('2 one failing lead: recorded without PII, the rest imported, skipped next time, listed as needs attention, cursor saved', async () => {
  const s = await scopeFor('fail@example.com');
  // A deleted contact still owns the email: createContact refuses the booking lead's email with a 409.
  const gone = await crm.createContactTx(s, { name: 'Old Casey', email: 'casey.example@rankhub-fixtures.com' });
  await q('UPDATE crm_contacts SET deleted_at=NOW() WHERE id=?', [gone.id]);
  const leads = [parse.parseLsaEmail(fx('booking-assumed.json')), parse.parseLsaEmail(fx('call.json'))];
  const out = await lsa.importLsaLeads(s, leads);
  assert.equal(out.failed, 1); assert.equal(out.created, 1);
  const row = await one('SELECT * FROM crm_lsa_leads WHERE project_id=? AND lead_id=?', [s.projectId, leads[0].lead_id]);
  assert.ok(row.failed_reason, 'the failure is recorded'); assert.equal(row.contact_id, null);
  assert.doesNotMatch(row.failed_reason, /casey|example|555/i, 'no PII in the reason');
  const again = await lsa.importLsaLeads(s, leads);
  assert.equal(again.failed, 0); assert.equal(again.duplicates, 2, 'a failed lead is skipped next time');
  const owner = createBrowser(app, { cookie: `rh_session=${session(s.userId, s.workspaceId)}` });
  const page = await owner.get(`/crm/lsa?project=${s.projectId}`);
  assert.match(page.body, /Needs attention/); assert.ok(page.body.includes(leads[0].lead_id));
  assert.doesNotMatch(page.body, /casey\.example@rankhub-fixtures\.com/);
});

test('2 one failing lead in the Gmail sync: the run finishes and the cursor is saved', async () => {
  const s = await scopeFor('fail2@example.com');
  await lsa.saveLsaSettings(s, { enabled: '1', customer_ids: '000-000-0001' });
  await withGmail(s);
  const b = fx('booking-assumed.json');
  const gone = await crm.createContactTx(s, { name: 'Old Casey', email: 'casey.example@rankhub-fixtures.com' });
  await q('UPDATE crm_contacts SET deleted_at=NOW() WHERE id=?', [gone.id]);
  const now = Date.now();
  const m = fx('message-request.json');
  const { http } = mailbox([
    { id: 'b1', ms: now - 9000, from: b.from, subject: b.subject, text: b.text },
    { id: 'm1', ms: now - 8000, from: m.from, subject: m.subject, text: m.text },
  ]);
  const r = await lsa.syncLsaGmail(s, { http });
  assert.equal(r.failed, 1); assert.equal(r.created, 1);
  assert.equal(Number((await lsa.lsaSettings(s.workspaceId, s.projectId)).sync.through_ms), now - 8000);
});

// ---------- 3. backlog ----------
test('3 backlog: every message is read oldest-first in batches; the cursor moves only past processed mail', async () => {
  const s = await scopeFor('backlog@example.com');
  await lsa.saveLsaSettings(s, { enabled: '1', customer_ids: ACCOUNT });
  await withGmail(s);
  const day = 86400000; const now = Date.now();
  const msgs = [1, 2, 3, 4, 5].map((k) => callMsg(`c${k}`, now - (60 - k * 10) * day + 1000, k, k)); // 50, 40, 30, 20, 10 days old
  const failGet = new Set(['c4']);
  const box = mailbox(msgs, { pageSize: 2, failGet });
  const r1 = await lsa.syncLsaGmail(s, { http: box.http, maxMessages: 2 });
  assert.equal(r1.created, 2);
  let st = (await lsa.lsaSettings(s.workspaceId, s.projectId)).sync;
  assert.equal(Number(st.through_ms), msgs[1].ms, 'the cursor sits on the newest message processed, not the newest in the box');
  const r2 = await lsa.syncLsaGmail(s, { http: box.http, maxMessages: 2 }); // c3 ok, c4 fails to load
  assert.equal(r2.created, 1);
  st = (await lsa.lsaSettings(s.workspaceId, s.projectId)).sync;
  assert.equal(Number(st.through_ms), msgs[2].ms, 'a message that did not load is not passed');
  const r3 = await lsa.syncLsaGmail(s, { http: box.http, maxMessages: 2 });
  assert.equal(r3.created, 2);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_lsa_leads WHERE project_id=?', [s.projectId]), 5, 'nothing older was skipped');
  const r4 = await lsa.syncLsaGmail(s, { http: box.http, maxMessages: 2 });
  assert.equal(r4.created, 0); assert.equal(r4.emails, 0, 'the overlap re-reads nothing already processed');
});

test('3 backlog: the first 60-day backfill pages past one listing page', async () => {
  const s = await scopeFor('backfill@example.com');
  await lsa.saveLsaSettings(s, { enabled: '1', customer_ids: ACCOUNT });
  await withGmail(s);
  const now = Date.now();
  const msgs = Array.from({ length: 7 }, (_, k) => callMsg(`b${k}`, now - (k + 1) * 3 * 86400000, k + 1, 10 + k));
  const box = mailbox(msgs, { pageSize: 3 });
  const r = await lsa.syncLsaGmail(s, { http: box.http });
  assert.equal(r.created, 7);
  assert.ok(box.calls.filter(c => c.includes('/messages?')).length >= 3, 'paged through the listing');
});

// ---------- 4. one account, one project ----------
test('4 duplicates: the Gmail sync needs a Customer ID; one ID belongs to one project; the page explains it', async () => {
  const s = await scopeFor('dup@example.com');
  const p2 = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [s.workspaceId, 'Realty', 'acmeproperty.example'])).insertId;
  await assert.rejects(lsa.saveLsaSettings(s, { enabled: '1' }), (e) => e.statusCode === 400 && /Customer ID/.test(e.message));
  await lsa.saveLsaSettings(s, { enabled: '1', customer_ids: ACCOUNT });
  await assert.rejects(lsa.saveLsaSettings({ ...s, projectId: p2 }, { enabled: '1', customer_ids: ACCOUNT }), (e) => e.statusCode === 409);
  await lsa.saveLsaSettings({ ...s, projectId: p2 }, { enabled: '0', customer_ids: '' });
  // A project switched on before this rule (no IDs): the sync does nothing for it and it is never queued.
  await q("INSERT INTO field_workspace_kv (workspace_id, k, v) VALUES (?,?,'1') ON DUPLICATE KEY UPDATE v='1'", [s.workspaceId, `lsa.project.${p2}`]);
  await withGmail(s);
  const http = async () => { throw new Error('network must not be called'); };
  assert.deepEqual(await lsa.syncLsaGmail({ ...s, projectId: p2 }, { http }), { skipped: 'needs_customer_id' });
  assert.equal(await lsa.ensureLsaSyncJobs(), 1, 'only the project with its own Customer ID');
  const owner = createBrowser(app, { cookie: `rh_session=${session(s.userId, s.workspaceId)}` });
  const page = await owner.get(`/crm/lsa?project=${p2}`);
  assert.match(page.body, /Each LSA account goes to exactly one project/);
  assert.match(load(page.body)('[role="alert"]').text(), /Add this project's LSA Customer ID/);
});

// ---------- 5. orphan follow-ups ----------
test('5 follow-up with no conversation: creates the lead; the next follow-up and the late first message attach to it', async () => {
  const s = await scopeFor('orphan@example.com');
  const reply = parse.parseLsaEmail(fx('message-reply.json'));
  const r1 = await lsa.upsertLsaLead(s, reply);
  assert.equal(r1.status, 'created', 'no conversation yet: the follow-up becomes the lead');
  const reply2 = parse.parseLsaEmail({ ...fx('message-reply.json'), text: fx('message-reply.json').text.replace('Is this still available', 'Can you call me back') });
  assert.notEqual(reply2.lead_id, reply.lead_id);
  const r2 = await lsa.upsertLsaLead(s, reply2);
  assert.equal(r2.status, 'note'); assert.equal(r2.contact_id, r1.contact_id); assert.equal(r2.opportunity_id, r1.opportunity_id);
  const first = await lsa.upsertLsaLead(s, parse.parseLsaEmail(fx('message-request-anonymous.json')));
  assert.equal(first.status, 'note', 'the conversation exists: the first message attaches'); assert.equal(first.contact_id, r1.contact_id);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_contacts WHERE project_id=?', [s.projectId]), 1);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_opportunities WHERE project_id=?', [s.projectId]), 1);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_notes WHERE contact_id=?', [r1.contact_id]), 3);
});

test('5 follow-up in an imported conversation: a note on that lead, no new contact or deal', async () => {
  const s = await scopeFor('attach@example.com');
  const first = await lsa.upsertLsaLead(s, parse.parseLsaEmail(fx('message-request-anonymous.json')));
  const r = await lsa.upsertLsaLead(s, parse.parseLsaEmail(fx('message-reply.json')));
  assert.equal(r.status, 'note'); assert.equal(r.contact_id, first.contact_id);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_opportunities WHERE project_id=?', [s.projectId]), 1);
});

// ---------- 6. disconnect ----------
test('6 Gmail scope: the page shows it is still granted with LSA off; Disconnect Gmail drops it and stops the job, no /revoke', async () => {
  const s = await scopeFor('scope@example.com');
  await lsa.saveLsaSettings(s, { enabled: '1', customer_ids: ACCOUNT });
  await withGmail(s);
  assert.equal(await lsa.ensureLsaSyncJobs(), 1);
  await lsa.saveLsaSettings(s, { enabled: '0', customer_ids: ACCOUNT });
  const owner = createBrowser(app, { cookie: `rh_session=${session(s.userId, s.workspaceId)}` });
  let page = await owner.get(`/crm/lsa?project=${s.projectId}`);
  assert.match(page.body, /Gmail access is still granted/); assert.match(page.body, /Disconnect Gmail/);
  const seen = []; const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, ...rest) => { seen.push(String(url)); return realFetch(url, ...rest); };
  try {
    const res = await owner.post(`/crm/lsa?project=${s.projectId}`, { action: 'disconnect-gmail' });
    assert.equal(res.statusCode, 303);
  } finally { globalThis.fetch = realFetch; }
  assert.equal(seen.filter(u => /revoke/.test(u)).length, 0, 'never calls Google /revoke');
  const c = await google.getConnector(s.workspaceId);
  assert.equal(lsa.hasGmailScope(c), false); assert.equal(c.refresh_token, 'r', 'Analytics / Search Console keep working');
  assert.equal(await count(`SELECT COUNT(*) AS n FROM jobs WHERE type='${lsa.LSA_SYNC_JOB}' AND state IN ('queued','running')`), 0, 'the queued sync is stopped');
  assert.equal(await lsa.gmailState(s.workspaceId), 'needs_gmail');
  page = await owner.get(`/crm/lsa?project=${s.projectId}`);
  assert.doesNotMatch(page.body, /Gmail access is still granted/);
  await lsa.saveLsaSettings(s, { enabled: '1', customer_ids: ACCOUNT });
  const http = async () => { throw new Error('network must not be called'); };
  assert.deepEqual(await lsa.syncLsaGmail(s, { http }), { skipped: 'needs_gmail' });
  assert.equal(await lsa.ensureLsaSyncJobs(), 0);
});

test('6 Gmail scope: reconnecting Google with LSA off does not store a Gmail grant Google hands back', async () => {
  const s = await scopeFor('reconnect@example.com');
  await withGmail(s);
  await lsa.dropGmailGrant(s.workspaceId);
  assert.equal(lsa.hasGmailScope(await google.getConnector(s.workspaceId)), false);
  // include_granted_scopes: Google returns the earlier Gmail grant with a plain Analytics reconnect. Not stored.
  const scope = `${google.scopesFor().join(' ')} ${lsa.GMAIL_SCOPE}`;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'a2', refresh_token: 'r2', expires_in: 3600, scope }), { status: 200, headers: { 'content-type': 'application/json' } });
    if (/revoke/.test(u)) throw new Error('revoke must not be called');
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const owner = createBrowser(app, { cookie: `rh_session=${session(s.userId, s.workspaceId)}` });
    const go = await owner.get('/connect/google');
    const state = new URL(go.headers.location).searchParams.get('state');
    const cb = await owner.get(`/connect/google/callback?code=x&state=${encodeURIComponent(state)}`);
    assert.ok([302, 303].includes(cb.statusCode), `callback redirects (${cb.statusCode})`);
  } finally { globalThis.fetch = realFetch; }
  const c = await google.getConnector(s.workspaceId);
  assert.equal(c.refresh_token, 'r2'); assert.equal(lsa.hasGmailScope(c), false);
});

// ---------- review of #147 ----------
test('#147 disconnect with LSA still on: the sync is turned off, and a later plain reconnect does not restore Gmail', async () => {
  const s = await scopeFor('disc-on@example.com');
  await lsa.saveLsaSettings(s, { enabled: '1', customer_ids: ACCOUNT });
  await withGmail(s);
  const owner = createBrowser(app, { cookie: `rh_session=${session(s.userId, s.workspaceId)}` });
  const scope = `${google.scopesFor().join(' ')} ${lsa.GMAIL_SCOPE}`;
  const realFetch = globalThis.fetch; const urls = [];
  globalThis.fetch = async (url) => {
    const u = String(url); urls.push(u);
    if (/revoke/.test(u)) throw new Error('revoke must not be called');
    if (u.includes('oauth2.googleapis.com/token')) return new Response(JSON.stringify({ access_token: 'a2', refresh_token: 'r2', expires_in: 3600, scope }), { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    let page = await owner.get(`/crm/lsa?project=${s.projectId}`);
    const off = await owner.post(`/crm/lsa?project=${s.projectId}`, { action: 'disconnect-gmail' });
    assert.ok([302, 303].includes(off.statusCode), `disconnect redirects (${off.statusCode})`);
    assert.equal(lsa.hasGmailScope(await google.getConnector(s.workspaceId)), false);
    assert.equal((await lsa.lsaSettings(s.workspaceId, s.projectId)).enabled, false, 'Disconnect stops the sync for every project');
    assert.equal(await lsa.workspaceWantsGmail(s.workspaceId), false);
    // A plain Analytics reconnect: Google hands the old Gmail grant back (include_granted_scopes); it is not kept.
    const go = await owner.get('/connect/google');
    const state = new URL(go.headers.location).searchParams.get('state');
    await owner.get(`/connect/google/callback?code=x&state=${encodeURIComponent(state)}`);
    page = await owner.get(`/crm/lsa?project=${s.projectId}`);
    assert.doesNotMatch(page.body, /Gmail access is still granted/);
  } finally { globalThis.fetch = realFetch; }
  const c = await google.getConnector(s.workspaceId);
  assert.equal(c.refresh_token, 'r2', 'Analytics / Search Console keep their refresh token');
  assert.equal(lsa.hasGmailScope(c), false);
  assert.ok(google.scopesFor().every(x => String(c.scope).split(' ').includes(x)), 'the Analytics / Search Console scopes stay');
  assert.equal(urls.filter(u => /revoke/.test(u)).length, 0);
});

test('#147 Customer IDs: two projects saving the same ID at the same moment, exactly one gets it', async () => {
  const s = await scopeFor('race@example.com');
  const pids = [s.projectId];
  for (let i = 0; i < 3; i++) pids.push((await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [s.workspaceId, `P${i}`, `p${i}.example.com`])).insertId);
  const results = await Promise.allSettled(pids.map(pid => lsa.saveLsaSettings({ ...s, projectId: pid }, { enabled: '1', customer_ids: ACCOUNT })));
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1, 'one project holds the ID');
  assert.ok(results.filter(r => r.status === 'rejected').every(r => r.reason.statusCode === 409));
  const holders = await q("SELECT k FROM field_workspace_kv WHERE workspace_id=? AND k LIKE 'lsa_ids.project.%' AND v LIKE ?", [s.workspaceId, `%${ACCOUNT}%`]);
  assert.equal(holders.length, 1);
  // The check and the write run under the workspace's lock: a save waits while another holds it (the interleaving
  // above is timing-dependent, this is not).
  const { withAdvisoryLock } = await import('../src/db.js');
  const loser = pids.find(pid => pid !== Number(holders[0].k.split('.').pop()));
  let releasedAt = 0;
  const held = withAdvisoryLock(`lsa_ids:${s.workspaceId}`, async () => { await new Promise(r => setTimeout(r, 400)); releasedAt = Date.now(); });
  await new Promise(r => setTimeout(r, 100));
  await lsa.saveLsaSettings({ ...s, projectId: loser }, { enabled: '0', customer_ids: '000-000-0003' });
  const savedAt = Date.now();
  assert.equal((await held).acquired, true);
  assert.ok(releasedAt && savedAt >= releasedAt, 'the save waited for the lock');
});

test('#147 poison: an unreadable message and one deleted after the search never stall the sync', async () => {
  const s = await scopeFor('poison@example.com');
  await lsa.saveLsaSettings(s, { enabled: '1', customer_ids: ACCOUNT });
  await withGmail(s);
  const now = Date.now();
  const good = callMsg('good', now - 1000, 7, 7);
  const ids = ['gone', 'bad', 'good']; // oldest first
  let gets = 0;
  const http = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/messages')) return { ok: true, json: async () => ({ messages: [...ids].reverse().map(id => ({ id })) }) };
    gets++;
    const id = decodeURIComponent(u.pathname.split('/').pop());
    if (id === 'gone') return { ok: false, status: 404, json: async () => ({ error: { message: 'Requested entity was not found.' } }) };
    if (id === 'bad') return { ok: true, json: async () => ({ id: 'bad', internalDate: String(now - 2000), payload: { headers: [null, { name: 'From' }], parts: 'not a list' } }) };
    return { ok: true, json: async () => ({ id: 'good', internalDate: String(good.ms), payload: { mimeType: 'text/plain', headers: [{ name: 'Authentication-Results', value: 'mx.google.com; dkim=pass header.i=@google.com' }, { name: 'From', value: good.from }, { name: 'Subject', value: good.subject }], body: { data: Buffer.from(good.text).toString('base64url') } } }) };
  };
  const r = await lsa.syncLsaGmail(s, { http });
  assert.equal(r.created, 1); assert.equal(r.remaining, 0); assert.equal(r.error, undefined);
  assert.equal(Number((await lsa.lsaSettings(s.workspaceId, s.projectId)).sync.through_ms), good.ms, 'the cursor passed all three');
  gets = 0;
  const r2 = await lsa.syncLsaGmail(s, { http });
  assert.equal(r2.created, 0); assert.equal(gets, 1, 'only the deleted one is asked for again (Gmail lists it; it is gone)');
});
