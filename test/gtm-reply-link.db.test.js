// GTM D6 — the campaign↔reply link (Dec 24, 2026).
// Until this build the loop was open: GTM sends are recorded in the
// gtm_draft_sends ledger (migration 927) and delivered as CRM messages,
// and replies land as inbound CRM messages in the same conversation —
// but nothing tied a reply back to the campaign + touch that caused
// it, so the measurement runner could only count hand-fed config
// replies. D6 closes it with a deterministic matcher:
//   a reply (inbound, received, not API-sourced) is attributed to the
//   GTM send in its conversation with the greatest sent_at at or
//   before the reply (tie-break: greatest message id) — the most
//   recent send the contact could be answering. The stamp is one row
//   in gtm_reply_links (migration 930), written exactly once; a reply
//   with no prior GTM send in its conversation stays unattributed.
// This suite pins:
//   (a) send → reply attributes to the right campaign/touch/message,
//       with the classifier label stored at stamp time;
//   (b) a reply with no prior send — and a reply after a message that
//       never actually sent (draft/blocked) — stays unattributed;
//   (c) most-recent-wins: replies before/after a second touch land on
//       the touch they answer, and with two campaigns in one
//       conversation the reply goes to the campaign whose send is
//       newest — a per-campaign attribution pass never stamps a reply
//       whose winning send belongs to another campaign;
//   (d) the measurement runner, given no config.replies, counts the
//       CRM-attributed replies (per campaign AND per touch) and the
//       CRM send count, and still proposes without touching status;
//   (e) attribution is idempotent, excludes API-sourced inbound (the
//       CRM campaign precedent), and never crosses tenants.
// Run with its own database (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_d6
//     node scripts/quiet.mjs -- node --test test/gtm-reply-link.db.test.js
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const gtm = await import('../src/gtm/store.js');
const runnerStore = await import('../src/gtm/runner-store.js');
const measureRunner = await import('../src/gtm/measure-runner.js');
const replyLink = await import('../src/gtm/reply-link.js');

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `d6-${seq}@example.com`, password: 'longenough123', workspaceName: `D6 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `d6-${seq}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId) };
}
const S = (t) => ({ workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId });

async function contact(t, email) {
  const r = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, company) VALUES (?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, 'Dana Miller', email, '', 'Miller Roofing']);
  return Number(r.insertId);
}
async function conv(t, contactId) {
  const r = await q('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)',
    [t.workspaceId, t.projectId, contactId, 'email']);
  return Number(r.insertId);
}
// A GTM send, exactly as production leaves it: the draft-send ledger
// row (migration 927) + the CRM message deliver() sent (status 'sent',
// sent_at stamped). status/sentAt are parameters so a test can also
// seed a message that never went out.
let refSeq = 0;
async function gtmSend(t, { convId, contactId, campaignId, touch = 1, at, status = 'sent' }) {
  const sentAt = status === 'sent' ? at : null;
  const r = await q(`INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, sent_at, created_at, source_type, source_name)
    VALUES (?,?,?,'email','outbound',?,'A small ask','The offer line.',?,?,?,'campaign','gtm-draft-send')`,
    [t.workspaceId, t.projectId, convId, 'dana@miller.example', status, sentAt, at]);
  const messageId = Number(r.insertId);
  refSeq += 1;
  await q('INSERT INTO gtm_draft_sends (workspace_id, project_id, entity_ref, approval_id, campaign_id, contact_id, touch, channel, message_id) VALUES (?,?,?,?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, `gtm-draft:${campaignId}:${contactId}:${touch}:${refSeq}`, 1, campaignId, contactId, touch, 'email', messageId]);
  return messageId;
}
async function inbound(t, { convId, body, at, sourceType = '' }) {
  const r = await q(`INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, subject, body, status, created_at, source_type)
    VALUES (?,?,?,'email','inbound','Re: A small ask',?,'received',?,?)`,
    [t.workspaceId, t.projectId, convId, body, at, sourceType]);
  return Number(r.insertId);
}
const linksOf = (t) => q('SELECT * FROM gtm_reply_links WHERE workspace_id = ? AND project_id = ? ORDER BY id', [t.workspaceId, t.projectId]);

const T0 = '2026-12-20 10:00:00.000';
const T1 = '2026-12-20 11:00:00.000';
const T2 = '2026-12-21 10:00:00.000';
const T3 = '2026-12-21 12:00:00.000';
const T4 = '2026-12-22 09:00:00.000';

// ---------------- (a) the basic link ----------------

test('(a) a reply after a send attributes to that campaign, touch and message, label stored', async () => {
  const t = await tenant();
  const cid = await contact(t, 'dana@miller.example');
  const cv = await conv(t, cid);
  const sentId = await gtmSend(t, { convId: cv, contactId: cid, campaignId: 501, touch: 2, at: T0 });
  const replyId = await inbound(t, { convId: cv, body: "Sounds good — let's talk this week.", at: T1 });

  const out = await replyLink.attributeReplies(S(t), { campaignId: 501 });
  assert.equal(out.stamped, 1);
  const links = await linksOf(t);
  assert.equal(links.length, 1);
  assert.equal(Number(links[0].campaign_id), 501);
  assert.equal(Number(links[0].touch), 2);
  assert.equal(Number(links[0].contact_id), cid);
  assert.equal(Number(links[0].sent_message_id), sentId);
  assert.equal(Number(links[0].reply_message_id), replyId);
  assert.equal(links[0].label, 'positive', 'the classifier label is stored at stamp time');

  const stats = await replyLink.campaignReplyStats(S(t), 501);
  assert.equal(stats.sends, 1);
  assert.equal(stats.totalReplies, 1);
  assert.equal(stats.counts.positive, 1);
  assert.equal(stats.byTouch[2].totalReplies, 1);
  assert.equal(stats.byTouch[2].counts.positive, 1);
});

// ---------------- (b) no send, no link ----------------

test('(b) replies with no prior GTM send — or only an unsent draft — stay unattributed', async () => {
  const t = await tenant();
  const cid = await contact(t, 'dana@miller.example');
  const cv = await conv(t, cid);
  await inbound(t, { convId: cv, body: 'Who is this?', at: T0 }); // before anything was sent
  await gtmSend(t, { convId: cv, contactId: cid, campaignId: 502, touch: 1, at: T1, status: 'draft' }); // materialized, never sent
  await inbound(t, { convId: cv, body: 'Interested, tell me more', at: T2 }); // after a draft only

  const out = await replyLink.attributeReplies(S(t), { campaignId: 502 });
  assert.equal(out.stamped, 0, 'a draft that never sent earns no replies');
  assert.equal((await linksOf(t)).length, 0);
  const stats = await replyLink.campaignReplyStats(S(t), 502);
  assert.equal(stats.sends, 0, 'an unsent message is not a send');
  assert.equal(stats.totalReplies, 0);
});

// ---------------- (c) most recent send wins ----------------

test('(c) replies land on the most recent prior touch of the conversation', async () => {
  const t = await tenant();
  const cid = await contact(t, 'dana@miller.example');
  const cv = await conv(t, cid);
  const s1 = await gtmSend(t, { convId: cv, contactId: cid, campaignId: 503, touch: 1, at: T0 });
  const r1 = await inbound(t, { convId: cv, body: 'What does it cost?', at: T1 });
  const s2 = await gtmSend(t, { convId: cv, contactId: cid, campaignId: 503, touch: 2, at: T2 });
  const r2 = await inbound(t, { convId: cv, body: 'Not interested, thanks', at: T3 });

  await replyLink.attributeReplies(S(t), { campaignId: 503 });
  const links = await linksOf(t);
  assert.equal(links.length, 2);
  const byReply = new Map(links.map((l) => [Number(l.reply_message_id), l]));
  assert.equal(Number(byReply.get(r1).touch), 1, 'the reply before touch 2 answers touch 1');
  assert.equal(Number(byReply.get(r1).sent_message_id), s1);
  assert.equal(Number(byReply.get(r2).touch), 2);
  assert.equal(Number(byReply.get(r2).sent_message_id), s2);
  assert.equal(byReply.get(r2).label, 'negative');
  const stats = await replyLink.campaignReplyStats(S(t), 503);
  assert.equal(stats.sends, 2);
  assert.equal(stats.byTouch[1].counts.question, 1);
  assert.equal(stats.byTouch[2].counts.negative, 1);
});

test('(c2) two campaigns, one conversation: the reply goes to the newest send, whichever pass runs', async () => {
  const t = await tenant();
  const cid = await contact(t, 'dana@miller.example');
  const cv = await conv(t, cid);
  await gtmSend(t, { convId: cv, contactId: cid, campaignId: 504, touch: 1, at: T0 });
  const bSend = await gtmSend(t, { convId: cv, contactId: cid, campaignId: 505, touch: 1, at: T2 });
  const r = await inbound(t, { convId: cv, body: 'Yes, set up a call', at: T3 });

  const aOut = await replyLink.attributeReplies(S(t), { campaignId: 504 });
  assert.equal(aOut.stamped, 0, "campaign A's pass must not claim a reply whose winning send is B's");
  assert.equal((await linksOf(t)).length, 0);
  const bOut = await replyLink.attributeReplies(S(t), { campaignId: 505 });
  assert.equal(bOut.stamped, 1);
  const links = await linksOf(t);
  assert.equal(Number(links[0].campaign_id), 505);
  assert.equal(Number(links[0].sent_message_id), bSend);
  assert.equal(Number(links[0].reply_message_id), r);
  const aStats = await replyLink.campaignReplyStats(S(t), 504);
  assert.equal(aStats.totalReplies, 0);
  assert.equal(aStats.sends, 1, 'A still counts its own send');
});

// ---------------- (d) the measurement runner reads CRM ----------------

const golden = JSON.parse(readFileSync(new URL('./fixtures/gtm-reply-golden.json', import.meta.url), 'utf8'));
const pick = (label, n) => golden.filter((c) => c.label === label).slice(0, n).map((c) => c.text);

test('(d) a measurement run with no config.replies counts CRM-attributed replies per campaign and touch', async () => {
  const t = await tenant();
  const s = S(t);
  const { id: campaignId } = await gtm.createCampaign(s, { name: 'D6 Measure' });
  await q('UPDATE gtm_campaigns SET reply_rate_target = 0.05 WHERE id = ?', [campaignId]);
  const detail = await gtm.campaignDetail(s, campaignId);
  const itemId = detail.layers.flatMap((l) => l.items).map((i) => i.id)[0];
  assert.ok(itemId, 'campaign has a checklist item for the runner');

  // 25 contacts, one touch-1 send each, one reply each — the golden
  // mix: 5 positive, 7 question, 5 negative, 3 stop, 2 wrong-person,
  // 3 other. Positive rate 5/25 = 0.20 against a 0.05 target.
  const texts = [...pick('positive', 5), ...pick('question', 7), ...pick('negative', 5), ...pick('stop', 3), ...pick('wrong-person', 2), ...pick('other', 3)];
  assert.equal(texts.length, 25);
  for (let i = 0; i < texts.length; i++) {
    const cid = await contact(t, `c${i}@example.com`);
    const cv = await conv(t, cid);
    await gtmSend(t, { convId: cv, contactId: cid, campaignId, touch: 1, at: T0 });
    await inbound(t, { convId: cv, body: texts[i], at: T1 });
  }

  const runner = await runnerStore.attachRunner(s, { itemId, runnerKey: 'measurement-verdicts', mode: 'auto', config: {} });
  const statusBefore = (await q('SELECT status FROM gtm_campaigns WHERE id = ?', [campaignId]))[0].status;
  const out = await measureRunner.runMeasurementForRunner(s, { runnerId: runner.id });
  assert.equal(out.run.status, 'done');
  assert.equal(out.run.processed, 25);
  assert.equal(out.rates.counts.positive, 5);
  assert.equal(out.rates.counts.stop, 3);
  assert.equal(out.rates.totalReplies, 25);
  assert.equal(out.rates.positiveReplyRate, 5 / 25);
  assert.equal(out.rates.positivePerSend, 5 / 25, 'sends came from the CRM ledger: 25 sent messages');
  assert.equal(out.proposal.verdict, 'graduate');
  assert.equal(out.run.detail.source, 'crm', 'the run records that its replies came from the CRM, not config');
  assert.equal(out.run.detail.sends, 25);
  assert.equal(out.run.detail.byTouch[1].totalReplies, 25);
  assert.equal(out.run.detail.byTouch[1].counts.positive, 5);
  assert.equal(out.run.detail.byTouch[1].counts.question, 7);
  const statusAfter = (await q('SELECT status FROM gtm_campaigns WHERE id = ?', [campaignId]))[0].status;
  assert.equal(statusAfter, statusBefore, 'a proposal never changes campaign status');
  assert.equal((await linksOf(t)).length, 25, 'the run stamped every reply exactly once');
});

// ---------------- (e) idempotency, API exclusion, tenant scope ----------------

test('(e) re-runs stamp nothing twice, API-sourced inbound is excluded, tenants never cross', async () => {
  const t = await tenant();
  const cid = await contact(t, 'dana@miller.example');
  const cv = await conv(t, cid);
  await gtmSend(t, { convId: cv, contactId: cid, campaignId: 506, touch: 1, at: T0 });
  await inbound(t, { convId: cv, body: 'Sounds good', at: T1 });
  await inbound(t, { convId: cv, body: 'Logged through the API by staff', at: T2, sourceType: 'api' });

  const first = await replyLink.attributeReplies(S(t), { campaignId: 506 });
  assert.equal(first.stamped, 1, 'only the organic reply is stamped');
  const second = await replyLink.attributeReplies(S(t), { campaignId: 506 });
  assert.equal(second.stamped, 0, 'a re-run is a no-op');
  const all = await replyLink.attributeReplies(S(t), {});
  assert.equal(all.stamped, 0, 'the all-campaigns pass is also idempotent');
  assert.equal((await linksOf(t)).length, 1);

  // Another tenant with the same shape: untouched by this tenant's runs.
  const t2 = await tenant();
  const cid2 = await contact(t2, 'dana@miller.example');
  const cv2 = await conv(t2, cid2);
  await gtmSend(t2, { convId: cv2, contactId: cid2, campaignId: 506, touch: 1, at: T0 });
  await inbound(t2, { convId: cv2, body: 'Sounds good', at: T1 });
  await replyLink.attributeReplies(S(t), { campaignId: 506 });
  assert.equal((await linksOf(t2)).length, 0, "tenant 1's pass never stamps tenant 2's replies");
  const own = await replyLink.attributeReplies(S(t2), { campaignId: 506 });
  assert.equal(own.stamped, 1);
});
