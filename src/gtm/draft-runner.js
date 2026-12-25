// GTM Executors Phase 3 — the activation drafter (store). For each
// contact on the runner's list it composes the multi-touch sequence
// from the campaign ICP + offer line and the contact's enrichment, and
// queues every touch as a Tier-2 approval draft. Drafts only: this
// runner queues paper for the owner's tap and does nothing else — the
// exactly-once key is the approval's entity_ref, so a re-run counts the
// drafts already pending instead of duplicating them. Runs are
// recorded in gtm_runner_runs the same way the waterfall records them.
import { q, one } from '../db.js';
import { fail, idOf } from '../crm/store.js';
import { queueApproval } from '../harness/policy.js';
import { modeAllowedFor, canExecute } from './runners.js';
import * as gtmStore from './store.js';
import * as runnerStore from './runner-store.js';
import { listContacts } from './waterfall.js';
import { composeDraft, composeChecklistDraft } from './drafting.js';

const RUNNER_KEY = 'activation-drafter';
const ids = (s) => [s.workspaceId, s.projectId];
const json = (v, fallback) => { try { return v == null ? fallback : typeof v === 'string' ? JSON.parse(v) : v; } catch { return fallback; } };

// A contact's enrichment is its latest completed claim's result — the
// waterfall's ledger is the record of what is known about the contact.
async function latestEnrichment(s, contactId) {
  const row = await one(
    "SELECT result FROM gtm_enrich_claims WHERE workspace_id = ? AND project_id = ? AND contact_id = ? AND status = 'done' ORDER BY id DESC LIMIT 1",
    [...ids(s), contactId],
  );
  return json(row?.result, {}) || {};
}

async function pendingDraft(s, entityRef) {
  return one(
    "SELECT id FROM harness_approvals WHERE workspace_id = ? AND project_id = ? AND tool = 'gtm-harness' AND action = 'draft-send' AND entity_ref = ? AND status = 'pending'",
    [...ids(s), entityRef],
  );
}

export async function runDrafter(s, { campaignId, itemId, confirm = false, actorId = null } = {}) {
  // The campaign loads first so a foreign or missing campaign 404s the
  // store's way before any runner state is read.
  const detail = await gtmStore.campaignDetail(s, idOf(campaignId, 'Campaign'));
  const campaign = detail.campaign;
  const runners = await runnerStore.runnersForCampaign(s, campaign.id);
  const runner = runners.find((r) => r.itemId === Number(itemId) && r.runnerKey === RUNNER_KEY);
  if (!runner) fail(404, 'No activation drafter is attached to that step.');
  const modeGate = modeAllowedFor(RUNNER_KEY, runner.mode);
  if (!modeGate.ok) fail(400, modeGate.reason);
  const execGate = canExecute(runner.mode, { confirm });
  if (!execGate.ok) fail(400, execGate.reason);

  const cfg = runner.config || {};
  const touches = Math.max(1, Math.min(6, Number(cfg.touches) || 3));
  const contacts = await listContacts(s, cfg.listTag);
  const run = await runnerStore.startRun(s, { runnerId: runner.id, mode: runner.mode });

  let created = 0;
  let skippedDone = 0;
  const approvalIds = [];

  const queue = async (entityRef, payload, reason, facts) => {
    if (await pendingDraft(s, entityRef)) { skippedDone += 1; return; }
    const approval = await queueApproval(s.workspaceId, {
      projectId: s.projectId,
      tool: 'gtm-harness',
      action: 'draft-send',
      entityRef,
      payload,
      requester: { runner: RUNNER_KEY, user_id: actorId },
      tier: 2,
      reason,
      facts,
    });
    created += 1;
    approvalIds.push(Number(approval.id));
  };

  for (const contact of contacts) {
    const enrichment = await latestEnrichment(s, contact.id);
    const channel = cfg.channel === 'text' ? 'text' : 'email';
    for (let touch = 1; touch <= touches; touch++) {
      const draft = composeDraft({ contact, enrichment, icp: campaign.icp, offerLine: campaign.offerLine, touch, touches });
      await queue(
        `gtm-draft:${campaign.id}:${contact.id}:${touch}`,
        {
          kind: 'outreach-draft', campaign_id: campaign.id, contact_id: Number(contact.id),
          touch, channel, subject: draft.subject, body: draft.body, citations: draft.citations,
        },
        `Activation draft, touch ${touch} of ${touches}, for campaign #${campaign.id} — drafted by the runner; a human approves before anything is sent.`,
        [`pattern: ${draft.citations.pattern}`, `contact: ${contact.id}`, `touch: ${touch} of ${touches}`],
      );
    }
  }

  if (cfg.checklist) {
    const checklist = composeChecklistDraft({
      campaign, icp: campaign.icp, offerLine: campaign.offerLine,
      items: Array.isArray(cfg.checklistItems) ? cfg.checklistItems : [],
    });
    await queue(
      `gtm-draft:${campaign.id}:checklist`,
      { kind: 'launch-checklist', title: checklist.title, items: checklist.items },
      `Launch checklist draft for campaign #${campaign.id} — the gates a human confirms before the first touch goes out.`,
      [`campaign: ${campaign.id}`, 'kind: launch-checklist'],
    );
  }

  await runnerStore.finishRun(s, run.id, {
    status: 'done', processed: created, skippedDone, costMicro: 0,
    detail: { approvals: approvalIds, contacts: contacts.length, touches },
  });
  return { runId: run.id, created, skippedDone, approvalIds };
}

// The campaign's pending drafts, newest first, payload parsed — what
// both shells render as "drafts awaiting approval".
export async function listCampaignDrafts(s, campaignId) {
  const cid = idOf(campaignId, 'Campaign');
  const rows = await q(
    `SELECT * FROM harness_approvals
     WHERE workspace_id = ? AND project_id = ? AND tool = 'gtm-harness' AND action = 'draft-send'
       AND status = 'pending' AND entity_ref LIKE ?
     ORDER BY id DESC`,
    [...ids(s), `gtm-draft:${cid}:%`],
  );
  return rows.map((r) => ({
    id: Number(r.id), entityRef: r.entity_ref, tier: Number(r.tier), status: r.status,
    payload: json(r.payload_json, null), requester: json(r.requester_json, {}),
    createdAt: r.created_at,
  }));
}
