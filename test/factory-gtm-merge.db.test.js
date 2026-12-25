// Factory × GTM merge (Dec 24, 2026) — DB half. Marcos: "Merge them
// into one thing rather than two." The GTM campaign stops being a
// separate system linked from the App Factory and becomes the LAUNCH
// STAGE of the factory item's own lineage:
//   (a) an idea taken through the pipeline reaches a launch stage whose
//       runners execute against the SAME record lineage — the campaign
//       row carries factory_idea_id/factory_spec_id (migration 932),
//       the idea row carries campaign_id back, its stage is 'launch',
//       and a runner run lands on that campaign. Launch is
//       exactly-once across the two stores: a second launch returns
//       the same campaign and creates nothing.
//   (b) a pre-merge campaign (the campaign #1 shape: no lineage) still
//       reads and operates through the merged surface — detail, gate,
//       book — with null lineage, and seed-launch still works.
//   (c) draft-send still materializes and batches under the merged
//       model: a draft approval for a LAUNCHED campaign executes into
//       one CRM message + the one Tier-3 batch for campaign+touch.
//   (d) both shells serve the merged app: the Classic tool page moved
//       to /apps/gtm-harness (the old /grow/gtm-harness GET 301s to
//       it, a POST there still answers in place), and the ROS page
//       renders the same campaign with its lineage.
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_test_merge \
//     node scripts/quiet.mjs -- node --test test/factory-gtm-merge.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

process.env.GTM_HARNESS = '1';
process.env.GTM_RUNNERS = '1';
process.env.ROS_FULL_SUITE = '1';
for (const flag of ['RUNTIME', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'DELEGATE', 'ORG']) process.env['HARNESS_' + flag] = '1';
process.env.HARNESS_SIGNING_KEY = 'factory-gtm-merge-lab';

// The factory store fixture: the Idea to Launch app's own SQLite schema
// (DDL verbatim from the Phase 6.1 fixture).
const DDL = `
CREATE TABLE ideas (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, pitch TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'explore', notes TEXT NOT NULL DEFAULT '', campaign_id INTEGER,
  sort INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE specs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, content TEXT NOT NULL,
  idea_id INTEGER, created_at INTEGER NOT NULL
);
CREATE TABLE items (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'todo', sort INTEGER NOT NULL DEFAULT 0,
  meta TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL
);`;

function fixtureDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-merge-fixture-'));
  const file = path.join(dir, 'app.db');
  const db = new DatabaseSync(file);
  db.exec(DDL);
  const ts = 1766534400000;
  db.prepare('INSERT INTO ideas (id,title,pitch,stage,notes,campaign_id,sort,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(2, 'Merge Widget', 'the merge proof idea', 'build', '', null, 2, ts);
  db.prepare('INSERT INTO specs (id,title,content,idea_id,created_at) VALUES (?,?,?,?,?)')
    .run(1, 'Merge Spec', 'build the widget', 2, ts);
  db.close();
  return file;
}
const FACTORY_FILE = fixtureDb();
process.env.FACTORY_DB_PATH = FACTORY_FILE;

function insertIdea(id, title, stage) {
  const db = new DatabaseSync(FACTORY_FILE);
  db.prepare('INSERT INTO ideas (id,title,pitch,stage,notes,campaign_id,sort,created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(id, title, 'pitch', stage, '', null, id, 1766534400000);
  db.close();
}

const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const gtm = await import('../src/gtm/store.js');
const runners = await import('../src/gtm/runner-store.js');
const { runWatcher } = await import('../src/gtm/watcher.js');
const factory = await import('../src/apps/factory-store.js');
const factoryDb = await import('../src/apps/factory-db-store.js');
const { launchIdea } = await import('../src/gtm/launch.js');
const P = await import('../src/harness/policy.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');

before(async () => { assert.ok(ok, 'test DB unavailable'); await resetTables(); });
after(async () => { await closePool(); });

// ------------------------------------------------------------ (a) lineage
const S = { workspaceId: 9901, projectId: 9902, userId: 7 };
let launchedCampaignId;

test('migration 932: gtm_campaigns carries the factory lineage columns', async () => {
  const cols = (await q("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'gtm_campaigns'")).map((r) => r.c);
  assert.ok(cols.includes('factory_idea_id'), 'factory_idea_id missing');
  assert.ok(cols.includes('factory_spec_id'), 'factory_spec_id missing');
});

test('(a) launch: an idea reaches its launch stage — one lineage, both directions', async () => {
  const out = await launchIdea(S, { ideaId: 2, specId: 1 });
  assert.equal(out.created, true);
  launchedCampaignId = out.campaignId;
  assert.ok(Number.isInteger(launchedCampaignId) && launchedCampaignId > 0);

  const row = await one('SELECT factory_idea_id, factory_spec_id, name FROM gtm_campaigns WHERE id = ?', [launchedCampaignId]);
  assert.equal(Number(row.factory_idea_id), 2, 'the campaign row names its parent idea');
  assert.equal(Number(row.factory_spec_id), 1, 'the campaign row names its parent spec');
  assert.equal(row.name, 'Merge Widget', 'the campaign takes the idea title by default');

  const idea = factory.getIdea(2);
  assert.equal(idea.campaign_id, launchedCampaignId, 'the idea row points back at the same campaign');
  assert.equal(idea.stage, 'launch', "the idea's stage IS the launch stage now");

  const detail = await gtm.campaignDetail(S, launchedCampaignId);
  assert.equal(detail.campaign.factoryIdeaId, 2);
  assert.equal(detail.campaign.factorySpecId, 1);
  assert.deepEqual(detail.layers.map((l) => l.name), ['Foundation', 'Data', 'Orchestration', 'Activation', 'Measurement']);
});

test('(a2) launch is exactly-once across the two stores', async () => {
  const again = await launchIdea(S, { ideaId: 2, specId: 1 });
  assert.equal(again.created, false);
  assert.equal(again.campaignId, launchedCampaignId);
  const rows = await q('SELECT id FROM gtm_campaigns WHERE workspace_id = ? AND project_id = ? AND factory_idea_id = 2', [S.workspaceId, S.projectId]);
  assert.equal(rows.length, 1, 'no second campaign was minted for the same idea');
});

test('(a3) a runner executes against the launched lineage', async () => {
  const d = await gtm.campaignDetail(S, launchedCampaignId);
  const itemId = d.layers[2].items[0].id;
  await runners.attachRunner(S, { itemId, runnerKey: 'signal-watcher', mode: 'auto' });
  const out = await runWatcher(S, {
    campaignId: launchedCampaignId, itemId,
    events: [{ type: 'funding', title: 'Merge Widget raises a round', source: 'news-wire', observed_at: new Date().toISOString().slice(0, 10), external_id: 'merge-fw-1' }],
  });
  assert.equal(out.created, 1, `the watcher run lands on the launched campaign: ${JSON.stringify(out)}`);
  const sigs = await q('SELECT id FROM gtm_signals WHERE campaign_id = ? AND signal_key IS NOT NULL', [launchedCampaignId]);
  assert.equal(sigs.length, 1);
});

// ------------------------------------------------- (b) pre-merge campaigns
test('(b) a pre-merge campaign (no lineage) still reads and operates', async () => {
  const { id } = await gtm.createCampaign(S, { name: 'Finish RankHub — HarnessBiz Launch (legacy shape)' });
  const detail = await gtm.campaignDetail(S, id);
  assert.equal(detail.campaign.factoryIdeaId, null);
  assert.equal(detail.campaign.factorySpecId, null);
  for (const item of detail.layers[0].items) await gtm.toggleItem(S, item.id, true);
  const after1 = await gtm.campaignDetail(S, id);
  assert.equal(after1.layers[0].state, 'passed');
  assert.equal(after1.layers[1].state, 'open');
  const book = await gtm.campaignBook(S);
  assert.ok(book.campaigns.some((c) => c.id === id), 'the legacy campaign is on the merged book');
  const launched = book.campaigns.find((c) => c.id === launchedCampaignId);
  assert.ok(launched && launched.factoryIdeaId === 2, 'the launched campaign is on the same book, lineage intact');
});

// ------------------------------------------------------- (c) draft-send
let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `merge-${seq}@example.com`, password: 'longenough123', workspaceName: `Merge Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Merge Roofing', `merge-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}

test('(c) draft-send materializes + batches for a launched (merged-lineage) campaign', async () => {
  const t = await tenant();
  insertIdea(101, 'Draft Widget', 'build');
  const scope = { workspaceId: t.workspaceId, projectId: t.projectId, userId: t.userId };
  const { campaignId, created } = await launchIdea(scope, { ideaId: 101 });
  assert.equal(created, true);

  const cid = Number((await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, company) VALUES (?,?,?,?,?,?)',
    [t.workspaceId, t.projectId, 'Dana Miller', 'dana@miller.example', '', 'Miller Roofing'])).insertId);
  const draft = await P.queueApproval(t.workspaceId, {
    projectId: t.projectId, tool: 'gtm-harness', action: 'draft-send',
    entityRef: `gtm-draft:${campaignId}:${cid}:1`,
    payload: { kind: 'outreach-draft', campaign_id: campaignId, contact_id: cid, touch: 1, channel: 'email', subject: 'A small ask', body: 'Dana — a short opener.', citations: { pattern: 'small-ask', enrichmentFields: [] } },
    requester: { runner: 'activation-drafter', user_id: t.userId },
    tier: 2, reason: 'merge proof draft', facts: [`campaign: ${campaignId}`],
  });
  const done = await P.executeApproval(t.workspaceId, draft.id, {
    auth: { user: t.user, workspace: t.workspace, kind: 'session' },
    projectId: t.projectId, reviewHash: draft.review_hash,
  });
  assert.equal(done.approval.status, 'executed');
  const msgs = await q('SELECT * FROM crm_messages WHERE workspace_id = ? AND project_id = ?', [t.workspaceId, t.projectId]);
  assert.equal(msgs.length, 1, 'exactly one CRM message materialized');
  assert.equal(msgs[0].status, 'draft');
  const claims = await q('SELECT * FROM gtm_draft_sends WHERE workspace_id = ? AND project_id = ?', [t.workspaceId, t.projectId]);
  assert.equal(claims.length, 1);
  assert.equal(Number(claims[0].campaign_id), campaignId, 'the claim ledger ties the message to the launched campaign');
  const batch = await P.getApproval(t.workspaceId, Number(claims[0].batch_approval_id));
  assert.ok(batch && batch.status === 'pending' && Number(batch.tier) === 3, 'the Tier-3 batch exists for the merged campaign');
  assert.equal(batch.entity_ref, `gtm-send:${campaignId}:1`);
});

// ------------------------------------------------------------ (d) shells
test('(d) both shells serve the merged app; the old Classic URL moves, the POST answers in place', async () => {
  const app = await buildApp({ logger: false });
  try {
    const user = await createWorkspaceWithOwner({ email: 'merge-shells@example.org', password: 'test-password-123', workspaceName: 'Merge Shells Co' });
    await setWorkspaceApps(user.workspaceId, APP_KEYS);
    const project = Number((await q("INSERT INTO projects (workspace_id,name,domain) VALUES (?,?, '')", [user.workspaceId, 'Merge HQ'])).insertId);
    const cookie = 'rh_session=' + signSession({ uid: user.userId, wid: user.workspaceId, sv: 0, exp: Date.now() + 3600000 });
    const browser = createBrowser(app, { cookie });

    insertIdea(102, 'Shell Widget', 'build');
    const { campaignId } = await launchIdea({ workspaceId: user.workspaceId, projectId: project, userId: user.userId }, { ideaId: 102 });

    const moved = await browser.get('/grow/gtm-harness?project=' + project);
    assert.equal(moved.statusCode, 301, `the old Classic URL redirects, got ${moved.statusCode}`);
    assert.ok(String(moved.headers.location || '').startsWith('/apps/gtm-harness'), `redirect target is the merged home: ${moved.headers.location}`);

    const inPlace = await browser.post('/grow/gtm-harness?project=' + project, { action: 'seed-launch', run: '1' });
    assert.equal(inPlace.statusCode, 200, 'a POST on the old URL still answers in place (saved forms do not break)');

    const classic = await browser.get('/apps/gtm-harness?project=' + project + '&campaign_id=' + campaignId);
    assert.equal(classic.statusCode, 200, String(classic.body).slice(0, 200));
    assert.match(String(classic.body), /Shell Widget/);
    assert.match(String(classic.body), /Launch stage of Idea #102/, 'the Classic campaign page names its factory lineage');

    const ros = await browser.get('/ros/grow/gtm-harness?project=' + project + '&campaign=' + campaignId);
    assert.equal(ros.statusCode, 200, String(ros.body).slice(0, 200));
    assert.match(String(ros.body), /Shell Widget/);
    assert.match(String(ros.body), /Launch stage of Idea #102/, 'the ROS page names the same lineage');
  } finally {
    await app.close();
  }
});

// ------------------------------------------------- (e) DB-store launch
// The factory-db landing (migration 931) made the server-side DB store
// the production backend. Launch must work against THAT store shape too:
// the tool resolves its backend per call and hands launchIdea the
// resolved store — this test builds the adapter exactly as
// src/tools/apps-factory.js storeFor does for the db backend.
test('(e) launch against the DB factory store (migration 931 shape)', async () => {
  const scope = { workspaceId: S.workspaceId, projectId: S.projectId };
  const ins = await q(
    "INSERT INTO factory_ideas (workspace_id, project_id, source_id, title, pitch, stage, notes, campaign_id, sort) VALUES (?,?,NULL,'DB Widget','the db-store proof idea','build','',NULL,9)",
    [S.workspaceId, S.projectId]);
  const ideaId = Number(ins.insertId);
  const dbStore = {
    getIdea: (id) => factoryDb.getIdea(scope, id),
    setIdeaCampaign: (id, campaignId) => factoryDb.setIdeaCampaign(scope, id, campaignId),
    setIdeaStage: (id, stage) => factoryDb.setIdeaStage(scope, id, stage),
  };

  const out = await launchIdea(S, { ideaId }, dbStore);
  assert.equal(out.created, true, 'first DB-store launch creates the campaign');
  const row = await one('SELECT factory_idea_id FROM gtm_campaigns WHERE id = ?', [out.campaignId]);
  assert.equal(Number(row.factory_idea_id), ideaId, 'the campaign row names its DB-store parent idea');
  const ideaRow = await one('SELECT campaign_id, stage FROM factory_ideas WHERE id = ?', [ideaId]);
  assert.equal(Number(ideaRow.campaign_id), out.campaignId, 'the DB idea row points back at the campaign');
  assert.equal(ideaRow.stage, 'launch', "the DB idea's stage advanced to 'launch'");

  const again = await launchIdea(S, { ideaId }, dbStore);
  assert.equal(again.created, false, 'a second DB-store launch creates nothing');
  assert.equal(again.campaignId, out.campaignId, 'exactly-once holds on the DB backend too');
});
