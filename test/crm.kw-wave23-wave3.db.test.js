// test/crm.kw-wave23-wave3.db.test.js - KW Wave 3 (F9-F12) proof.
// F9 direct mail: a 3-contact fixture (2 with full postal addresses, 1 without) freezes to
// exactly 2 pieces; the exported pack's rows match the frozen audience; nothing is sent.
// F10 social: scheduling from a campaign creates an approval-held draft in the social
// store — never a published post.
// F11 task categories: CHECK-THEN-BUILD verdict was HAVE — this file proves the existing
// machinery end to end (seeded types, custom type, assign, filter) instead of rebuilding it.
// F12 contact AI actions: with the model stubbed, each action sees only its own contact's
// facts; drafts land as draft messages; nothing is ever sent; held output saves nothing.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const mail = await import('../src/crm/mail-campaign.js');
const campSocial = await import('../src/crm/campaign-social.js');
const contactAi = await import('../src/crm/contact-ai-actions.js');
const tasksX = await import('../src/crm/tasks-extra.js');

before(() => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  return { workspaceId, projectId, userId, scope: { workspaceId, projectId, userId, role: 'owner' } };
}
async function contact(t, fields) {
  const r = await q(`INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, address_line1, address_line2, city, state, postal, country)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [t.workspaceId, t.projectId, fields.name || '', fields.email || '', fields.phone || '', fields.address_line1 || '', fields.address_line2 || '',
     fields.city || '', fields.state || '', fields.postal || '', fields.country || 'US']);
  return Number(r.insertId);
}

// ---------------- F9: direct mail ----------------

test('F9: freeze makes pieces only for reachable contacts; the pack matches the frozen audience', async () => {
  const t = await tenant('f9-pack@example.com');
  const ada = await contact(t, { name: 'Ada Roof', email: 'ada@example.com', address_line1: '12 Elm St', city: 'Richmond', state: 'KY', postal: '40475' });
  const bob = await contact(t, { name: 'Bob Shingle', email: 'bob@example.com', address_line1: '9 Oak Ave', address_line2: 'Apt 3', city: 'Lexington', state: 'KY', postal: '40502' });
  await contact(t, { name: 'Nozip Ned', email: 'ned@example.com', address_line1: '1 Pine Rd', city: 'Richmond', state: 'KY', postal: '' });

  const { id } = await mail.saveMailCampaign(t.scope, { name: 'Spring letters', body: 'Dear {{contact.first_name}}, your roof check is due.' });
  const preview = await mail.previewMailCampaign(t.scope, id);
  assert.equal(preview.eligible, 2);
  assert.equal(preview.excluded, 1);
  assert.match(preview.rows.find((r) => r.eligibility === 'excluded').reason, /ZIP/);

  // The pack cannot be downloaded before the export step.
  await assert.rejects(() => mail.mailPackCsv(t.scope, id), (e) => e.statusCode === 409);
  // Freeze needs an explicit confirm.
  await assert.rejects(() => mail.freezeMailCampaign(t.scope, { campaign_id: id }), (e) => e.statusCode === 400);

  const frozen = await mail.freezeMailCampaign(t.scope, { campaign_id: id, confirm: '1' });
  assert.equal(frozen.pieces, 2);
  const recipients = await q('SELECT contact_id, eligibility FROM crm_campaign_recipients WHERE campaign_id=? ORDER BY contact_id', [id]);
  assert.equal(recipients.length, 3); // the excluded contact is on the ledger too, with its reason
  const listed = await mail.listMailPieces(t.scope, id);
  assert.deepEqual(listed.counts, { queued: 2, exported: 0, mailed: 0 });
  assert.deepEqual(listed.pieces.map((p) => p.contact_id).sort(), [ada, bob].sort());

  const exp = await mail.exportMailPack(t.scope, { campaign_id: id, confirm: '1' });
  assert.equal(exp.exported, 2);
  const pack = await mail.mailPackCsv(t.scope, id);
  assert.equal(pack.count, 2);
  const lines = pack.csv.trim().split('\n');
  assert.equal(lines.length, 3); // header + exactly the 2 frozen pieces
  assert.match(pack.csv, /Ada Roof/);
  assert.match(pack.csv, /12 Elm St/);
  assert.match(pack.csv, /Dear Ada/); // merge fields filled per piece
  assert.match(pack.csv, /Dear Bob/);
  assert.ok(!pack.csv.includes('Nozip Ned'));

  const mailed = await mail.markMailed(t.scope, { campaign_id: id });
  assert.equal(mailed.mailed, 2);
  const after = await mail.listMailPieces(t.scope, id);
  assert.deepEqual(after.counts, { queued: 0, exported: 0, mailed: 2 });
});

test('F9: a mail campaign is invisible to another project', async () => {
  const t = await tenant('f9-owner@example.com');
  const other = await tenant('f9-other@example.com');
  await contact(t, { name: 'Ada Roof', address_line1: '12 Elm St', city: 'Richmond', state: 'KY', postal: '40475' });
  const { id } = await mail.saveMailCampaign(t.scope, { name: 'Letters', body: 'Hello.' });
  await assert.rejects(() => mail.previewMailCampaign(other.scope, id), (e) => e.statusCode === 404);
});

// ---------------- F10: social scheduling from a campaign ----------------

test('F10: scheduling from a campaign creates an approval-held draft, never a post', async () => {
  const t = await tenant('f10-social@example.com');
  const c = await q(`INSERT INTO crm_campaigns (workspace_id, project_id, name, channel, subject, body, status)
    VALUES (?,?,?,?,?,?, 'draft')`, [t.workspaceId, t.projectId, 'Spring push', 'email', 'Hi', 'Spring roof tune-ups are open.']);
  const campaignId = Number(c.insertId);
  const when = new Date(Date.now() + 3 * 86400000).toISOString();
  const out = await campSocial.scheduleFromCampaign(t.scope, { campaign_id: campaignId, channels: ['facebook'], scheduled_at: when });
  assert.equal(out.posts.length, 1);
  assert.equal(out.posts[0].ok, true, JSON.stringify(out.posts));
  const post = await one('SELECT * FROM social_posts WHERE id=?', [out.posts[0].id]);
  assert.equal(post.status, 'draft');
  assert.equal(post.approval_status, 'pending');
  assert.ok(post.planned_at, 'the intended time is kept as planned_at');
  assert.equal(post.published_at, null);
  const drafts = await campSocial.campaignSocialDrafts(t.scope, campaignId);
  assert.equal(drafts.length, 1);
  assert.equal(Number(drafts[0].id), Number(post.id));
});

// ---------------- F11: task categories (HAVE — verification only) ----------------

test('F11: task types seed, extend, assign and filter (existing machinery, verified)', async () => {
  const t = await tenant('f11-types@example.com');
  const cid = await contact(t, { name: 'Task Tina', email: 'tina@example.com' });
  const seeded = await tasksX.listTaskTypes(t.scope);
  assert.ok(seeded.some((x) => x.name === 'Call'), 'seeded defaults exist');
  const custom = await tasksX.createTaskType(t.scope, { name: 'Estimate visit' });
  await assert.rejects(() => tasksX.createTaskType(t.scope, { name: 'Estimate visit' }), (e) => e.statusCode === 409);
  const typed = await tasksX.createTaskFull(t.scope, { contact_id: cid, title: 'Measure the roof', task_type_id: custom.id });
  await tasksX.createTaskFull(t.scope, { contact_id: cid, title: 'Plain task' });
  const filtered = await tasksX.listTasksFull(t.scope, { status: 'all', type_id: custom.id });
  assert.equal(filtered.length, 1);
  assert.equal(Number(filtered[0].id), Number(typed.id));
  const all = await tasksX.listTasksFull(t.scope, { status: 'all', contact_id: cid });
  assert.equal(all.length, 2);
});

// ---------------- F12: contextual AI actions ----------------

function stub(text, seen) {
  return async ({ user }) => { seen.push(user); return { text, held: null }; };
}

test('F12: follow-up drafts into the contact conversation, from that contact only, and sends nothing', async () => {
  const t = await tenant('f12-follow@example.com');
  const a = await contact(t, { name: 'Carol Chimney', email: 'carol@example.com' });
  const b = await contact(t, { name: 'Other Oscar', email: 'oscar@example.com' });
  await q('INSERT INTO crm_notes (workspace_id, contact_id, body, actor_id) VALUES (?,?,?,?)', [t.workspaceId, a, 'Carol asked about the flashing repair quote.', t.userId]);
  await q('INSERT INTO crm_notes (workspace_id, contact_id, body, actor_id) VALUES (?,?,?,?)', [t.workspaceId, b, 'OSCAR-SECRET-NOTE about a different job entirely.', t.userId]);
  const seen = [];
  const r = await contactAi.runContactAction(t.scope, { contact_id: a, action: 'follow-up' }, { generate: stub('Hi Carol, checking in on the flashing repair.', seen) });
  assert.equal(r.status, 'drafted');
  assert.ok(seen[0].includes('flashing repair quote'), 'the model saw Carol\u2019s facts');
  assert.ok(!seen[0].includes('OSCAR-SECRET-NOTE'), 'the model never saw the other contact\u2019s facts');
  const msg = await one('SELECT * FROM crm_messages WHERE id=?', [r.message_id]);
  assert.equal(msg.status, 'draft');
  assert.equal(msg.direction, 'outbound');
  const conv = await one('SELECT contact_id FROM crm_conversations WHERE id=?', [msg.conversation_id]);
  assert.equal(Number(conv.contact_id), a);
  const sent = await one("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND status<>'draft'", [t.workspaceId]);
  assert.equal(Number(sent.n), 0);
});

test('F12: next-step and summarize return text and write no message; held output saves nothing', async () => {
  const t = await tenant('f12-text@example.com');
  const a = await contact(t, { name: 'Dan Gutter', email: 'dan@example.com' });
  const seen = [];
  const step = await contactAi.runContactAction(t.scope, { contact_id: a, action: 'next-step' }, { generate: stub('Call Dan about the open estimate.', seen) });
  assert.equal(step.status, 'ok');
  assert.match(step.text, /Call Dan/);
  const sum = await contactAi.runContactAction(t.scope, { contact_id: a, action: 'summarize' }, { generate: stub('Dan is a homeowner contact.', seen) });
  assert.equal(sum.status, 'ok');
  const held = await contactAi.runContactAction(t.scope, { contact_id: a, action: 'review-ask' },
    { generate: async () => ({ text: 'We are the #1 rated roofer, guaranteed!', held: ['unverifiable claim'] }) });
  assert.equal(held.status, 'held');
  const msgs = await one('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=?', [t.workspaceId]);
  assert.equal(Number(msgs.n), 0);
});
