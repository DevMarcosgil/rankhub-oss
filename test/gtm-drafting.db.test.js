// GTM Executors Phase 3 — DB half: the activation drafter's sandbox run.
// Two tagged contacts with completed enrichment claims, an assisted
// drafter on a Layer-4 item: 2 contacts x 3 touches + 1 checklist = 7
// pending Tier-2 approvals, exactly-once on re-run, mode refusals at
// run time, foreign-scope isolation, and zero sends proven two ways.
// Run with an own database per repo rule 12:
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_p3draft
//     node scripts/quiet.mjs -- node --test test/gtm-drafting.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const gtm = await import('../src/gtm/store.js');
const runners = await import('../src/gtm/runner-store.js');
const draftRunner = await import('../src/gtm/draft-runner.js');

const WS = 9901, P = 9902;
const S = { workspaceId: WS, projectId: P, userId: 7 };
const FOREIGN = { workspaceId: 7777, projectId: P, userId: 8 };
const TAG = 'draft-list';

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  await resetTables();
});
after(async () => { await closePool(); });

const throws = async (fn, status, pattern) => {
  try { await fn(); } catch (e) {
    assert.equal(e.statusCode, status, `expected ${status}, got ${e.statusCode}: ${e.message}`);
    if (pattern) assert.match(e.message, pattern);
    return;
  }
  assert.fail(`expected a ${status} error`);
};

async function seedContact({ name, email, company }) {
  const r = await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, company) VALUES (?,?,?,?,?,?)',
    [WS, P, name, email, '', company]);
  const id = Number(r.insertId);
  await q('INSERT INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [WS, id, TAG]);
  return id;
}

async function seedDoneClaim(contactId, claimKey, result) {
  await q("INSERT INTO gtm_enrich_claims (run_id, workspace_id, project_id, contact_id, claim_key, tier, source, status, cost_micro, result) VALUES (NULL,?,?,?,?,'dataforseo','dataforseo','done',3000,?)",
    [WS, P, contactId, claimKey, JSON.stringify(result)]);
}

let campaignId, itemId, runnerId, offerLine;
const contactIds = [];
test('setup: campaign + ICP, an assisted drafter on a Layer-4 item, two enriched contacts', async () => {
  // queueApproval reads the workspace's policy record, so the sandbox
  // workspace row itself has to exist (id 9901, this suite's scope).
  await q("INSERT INTO workspaces (id, name, slug, plan) VALUES (?, 'Draft WS', 'draft-ws-9901', 'internal')", [WS]);
  const { id } = await gtm.createCampaign(S, { name: 'Drafting Test' });
  campaignId = id;
  const saved = await gtm.saveIcp(S, id, { who: 'roofing company owners', pain: 'chasing storm leads by hand', outcome: 'a booked-out repair calendar', timeframe: '90 days', excluded: '' });
  offerLine = saved.offerLine;
  assert.match(offerLine, /We help roofing company owners/);
  const d = await gtm.campaignDetail(S, id);
  itemId = d.layers.find((l) => l.no === 4).items[0].id;
  const r = await runners.attachRunner(S, {
    itemId, runnerKey: 'activation-drafter', mode: 'assisted',
    config: { listTag: TAG, touches: 3, checklist: true },
  });
  runnerId = r.id;
  assert.equal(r.mode, 'assisted');
  const a = await seedContact({ name: 'Dana Miller', email: 'dana@miller.example', company: 'Miller Roofing' });
  const b = await seedContact({ name: 'Sam Ortiz', email: 'sam@ortiz.example', company: 'Ortiz Roofing' });
  contactIds.push(a, b);
  await seedDoneClaim(a, 'dana@miller.example', { website: 'https://millerroofing.example', rating: 4.8, reviews: 41 });
  await seedDoneClaim(b, 'sam@ortiz.example', { website: 'https://ortizroofing.example', rating: 4.9, reviews: 87 });
});

test('assisted without the owner tap refuses, and writes no run', async () => {
  await throws(() => draftRunner.runDrafter(S, { campaignId, itemId, confirm: false, actorId: 7 }), 400, /tap|confirm/i);
  const runs = await q('SELECT COUNT(*) AS n FROM gtm_runner_runs WHERE workspace_id = ? AND project_id = ?', [WS, P]);
  assert.equal(Number(runs[0].n), 0);
});

let messagesBefore;
test('the run: 2 contacts x 3 touches + checklist = 7 pending Tier-2 approvals with citations', async () => {
  messagesBefore = Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id = ? AND project_id = ?', [WS, P]))?.n) || 0;
  const out = await draftRunner.runDrafter(S, { campaignId, itemId, confirm: true, actorId: 7 });
  assert.ok(out.runId > 0);
  assert.equal(out.created, 7);
  assert.equal(out.skippedDone, 0);
  assert.equal(out.approvalIds.length, 7);

  const rows = await q("SELECT * FROM harness_approvals WHERE workspace_id = ? AND project_id = ? AND tool = 'gtm-harness' AND action = 'draft-send' AND status = 'pending'", [WS, P]);
  assert.equal(rows.length, 7);
  for (const row of rows) assert.equal(Number(row.tier), 2, 'every draft is a Tier-2 approval');

  const drafts = await draftRunner.listCampaignDrafts(S, campaignId);
  assert.equal(drafts.length, 7);
  const outreach = drafts.filter((x) => x.payload.kind === 'outreach-draft');
  const checklist = drafts.filter((x) => x.payload.kind === 'launch-checklist');
  assert.equal(outreach.length, 6);
  assert.equal(checklist.length, 1);
  assert.equal(checklist[0].entityRef, `gtm-draft:${campaignId}:checklist`);
  assert.match(checklist[0].payload.title, /Drafting Test/);
  assert.ok(checklist[0].payload.items.some((i) => /DNC/i.test(i)));

  const byKey = new Map(outreach.map((x) => [x.entityRef, x]));
  const patterns = { 1: 'small-ask', 2: 'pain-bump', 3: 'direct-close' };
  for (const cid of contactIds) {
    for (const touch of [1, 2, 3]) {
      const d = byKey.get(`gtm-draft:${campaignId}:${cid}:${touch}`);
      assert.ok(d, `draft exists for contact ${cid} touch ${touch}`);
      assert.equal(d.payload.touch, touch);
      assert.equal(d.payload.contact_id, cid);
      assert.equal(d.payload.channel, 'email');
      assert.equal(d.payload.citations.pattern, patterns[touch]);
      assert.ok(d.payload.body.includes(offerLine), 'offer line verbatim in the queued payload');
      assert.doesNotMatch(`${d.payload.subject} ${d.payload.body}`, /undefined|null|\{\{|\$\s?\d/);
    }
  }
  const dana1 = byKey.get(`gtm-draft:${campaignId}:${contactIds[0]}:1`);
  assert.deepEqual(dana1.payload.citations.enrichmentFields, ['website', 'rating', 'reviews']);
  assert.match(dana1.payload.body, /millerroofing\.example/);

  const run = await one('SELECT * FROM gtm_runner_runs WHERE id = ?', [out.runId]);
  assert.equal(run.runner_key, 'activation-drafter');
  assert.equal(run.status, 'done');
  assert.equal(Number(run.processed), 7);
  assert.equal(Number(run.cost_micro), 0);
  const detail = typeof run.detail === 'string' ? JSON.parse(run.detail) : run.detail;
  assert.equal(detail.contacts, 2);
  assert.equal(detail.touches, 3);
  assert.equal(detail.approvals.length, 7);
});

test('zero sends: the message table is untouched by the run', async () => {
  const after = Number((await one('SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id = ? AND project_id = ?', [WS, P]))?.n) || 0;
  assert.equal(after, messagesBefore);
});

test('exactly-once: the re-run creates nothing and counts all 7 as skipped_done', async () => {
  const out = await draftRunner.runDrafter(S, { campaignId, itemId, confirm: true, actorId: 7 });
  assert.equal(out.created, 0);
  assert.equal(out.skippedDone, 7);
  assert.deepEqual(out.approvalIds, []);
  const drafts = await draftRunner.listCampaignDrafts(S, campaignId);
  assert.equal(drafts.length, 7, 'still exactly 7 pending drafts — no duplicates');
});

test('mode refusals at run: auto and manual attachments both refuse with the reason', async () => {
  await runners.setRunnerMode(S, runnerId, 'auto');
  await throws(() => draftRunner.runDrafter(S, { campaignId, itemId, confirm: true, actorId: 7 }), 400, /assisted/);
  await runners.setRunnerMode(S, runnerId, 'manual');
  await throws(() => draftRunner.runDrafter(S, { campaignId, itemId, confirm: true, actorId: 7 }), 400, /assisted|manual/);
  await runners.setRunnerMode(S, runnerId, 'assisted');
});

test('foreign scope: sees no drafts, and its run 404s', async () => {
  assert.deepEqual(await draftRunner.listCampaignDrafts(FOREIGN, campaignId), []);
  await throws(() => draftRunner.runDrafter(FOREIGN, { campaignId, itemId, confirm: true, actorId: 8 }), 404);
});

test('no send path: neither drafting module names a send token', async () => {
  const banned = ['sendText', 'deliverText', 'crm_messages', 'eligibility('];
  for (const f of ['drafting.js', 'draft-runner.js']) {
    const src = await readFile(new URL(`../src/gtm/${f}`, import.meta.url), 'utf8');
    for (const token of banned) assert.ok(!src.includes(token), `${f} must not contain ${token}`);
  }
});
