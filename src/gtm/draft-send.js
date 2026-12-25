// GTM Phase 3 completion — the draft-send executor (Dec 24, 2026).
//
// The activation drafter (src/gtm/draft-runner.js) queues every touch
// as a Tier-2 approval with payload kind 'outreach-draft'. Until this
// module existed, approving one was a refused no-op: the approval
// executor only knew payload kinds 'tool' and 'email_send', and
// executionIdentity refused everything else with payload_mismatch —
// the 192 live drafts (#441-#632) could never be acted on.
//
// What executing a draft approval does now, and ONLY this:
//   1. Materializes the approved draft as a REAL CRM message
//      (crm_messages, byte-identical to the payload the owner
//      reviewed — no re-render, no signature pass) in 'draft' status,
//      on the contact's conversation, destination frozen from the
//      contact's current address. Exactly-once is the claim row in
//      gtm_draft_sends (migration 927), keyed by the approval's
//      entity_ref: re-executing the same approval, or approving a
//      drafter re-run's fresh approval for the same draft, reuses the
//      one message.
//   2. Attaches the message to the ONE Tier-3 batch send approval for
//      its campaign+touch (tool crm/email-out, kind 'email_send' with
//      a messages manifest — see executePayload in src/harness/
//      policy.js). The batch names the exact message set, each bound
//      by its email_digest; the owner decides the batch ONCE instead
//      of facing one Tier-3 send approval per contact. Appending to a
//      pending batch changes its payload, which changes its review
//      hash — an owner mid-review is told the approval changed and
//      must re-read it (validateReview), never silently bound to a
//      set they did not see.
//   3. NEVER sends. Delivery happens only when the owner decides the
//      batch, and then only through deliver() in src/crm/email-out.js
//      — eligibility() (suppression / opt-out / failed-address), the
//      DNC scrub, quiet hours, caps and the workspace switch all run
//      per message at send time, exactly as for any production send.
//      A contact with no email address therefore refuses cleanly at
//      the send gate (message 'blocked', reason recorded on the batch
//      result) instead of breaking draft execution or faking a send.
//
// Text-channel drafts (a contact with a phone but no email) also
// materialize — as SMS drafts — but queue no send: SMS sending is off
// platform-wide, and the honest state for the message is a CRM draft
// a human can see, not a queued send nothing can deliver.
//
// The launch-checklist draft the same runner queues executes as a
// recorded confirmation: approving it IS the human gate check it
// exists for; it creates nothing and sends nothing.
import { q, one } from '../db.js';
import crypto from 'node:crypto';
import { tx, activity } from '../crm/store.js';
import { normalizeAddress, touch } from '../crm/messaging.js';
import { emailAttachments } from '../crm/inbox-w21.js';
import { queueApproval, getApproval } from '../harness/policy.js';
import { emailDigest } from '../harness/approval-identity.js';

const BATCH_TOOL = 'crm/email-out';
const batchRef = (campaignId, touch) => `gtm-send:${campaignId}:${touch}`;

// Claim + message in ONE transaction: if the process dies between
// execute and record, the retry finds either both or neither — never
// an orphan message the claim does not know about.
async function materializeMessage(scope, approval, payload, channel) {
  const msgChannel = channel === 'text' ? 'sms' : 'email';
  return tx(async (db) => {
    const claim = await db.get('SELECT * FROM gtm_draft_sends WHERE workspace_id = ? AND project_id = ? AND entity_ref = ? FOR UPDATE',
      [scope.workspaceId, scope.projectId, approval.entity_ref]);
    if (claim?.message_id) return { messageId: Number(claim.message_id), created: false };
    const contact = await db.get('SELECT id, email, phone FROM crm_contacts WHERE id = ? AND workspace_id = ? AND project_id = ? AND merged_into_id IS NULL',
      [Number(payload.contact_id) || 0, scope.workspaceId, scope.projectId]);
    if (!contact) {
      throw Object.assign(new Error(`The contact this draft was written for (contact #${payload.contact_id}) is no longer in this project. Nothing was created.`), { code: 'contact_gone' });
    }
    let conv = await db.get('SELECT * FROM crm_conversations WHERE project_id = ? AND contact_id = ? AND channel = ?', [scope.projectId, contact.id, msgChannel]);
    if (!conv) {
      const ins = await db.run('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)',
        [scope.workspaceId, scope.projectId, contact.id, msgChannel]);
      conv = { id: Number(ins.insertId), contact_id: contact.id, workspace_id: scope.workspaceId };
    }
    // The destination freezes from the contact's CURRENT address, the
    // same rule saveDraft applies to a composed draft. An address that
    // does not normalize freezes empty, and eligibility() refuses it
    // at the send gate with the reason on the message — the draft
    // still materializes, because "no email yet" is a state the owner
    // can fix on the contact, not a reason to lose the approved copy.
    const destination = normalizeAddress(msgChannel, msgChannel === 'email' ? contact.email : contact.phone);
    // Source 'campaign', deliberately NOT 'workflow': a workflow-sourced
    // message is gated by CRM_WORKFLOW_EMAIL_SEND (default off — it arms
    // the workflow builder's Send Email step), which would silently block
    // every GTM send behind an unrelated flag. 'campaign' keeps the
    // marketing treatment in deliver() (unsubscribe line + List-
    // Unsubscribe header) without that gate; these messages ARE a
    // campaign's touches.
    const ins = await db.run(
      "INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, created_by, source_type, source_name) VALUES (?,?,?,?,'outbound',?,?,?,'draft',?,?,?)",
      [scope.workspaceId, scope.projectId, conv.id, msgChannel, destination, String(payload.subject || ''), String(payload.body || ''), scope.userId, 'campaign', 'gtm-draft-send']);
    const messageId = Number(ins.insertId);
    if (claim) {
      await db.run('UPDATE gtm_draft_sends SET message_id = ?, approval_id = ? WHERE id = ? AND workspace_id = ? AND project_id = ?', [messageId, Number(approval.id), claim.id, scope.workspaceId, scope.projectId]);
    } else {
      await db.run('INSERT INTO gtm_draft_sends (workspace_id, project_id, entity_ref, approval_id, campaign_id, contact_id, touch, channel, message_id) VALUES (?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, approval.entity_ref, Number(approval.id), Number(payload.campaign_id) || 0, Number(contact.id), Number(payload.touch) || 1, channel, messageId]);
    }
    await touch(db, conv, messageId, String(payload.body || ''));
    await activity(db, scope, 'message.drafted', messageId,
      `GTM outreach draft materialized by approval #${approval.id} (campaign ${payload.campaign_id}, touch ${payload.touch})`);
    return { messageId, created: true };
  });
}

// The batch manifest entry for one message: identity + destination +
// the content digest deliver() will re-check at send time (a message
// edited after the batch was queued blocks itself with "Email changed
// since review" instead of sending unreviewed copy). The digest is
// computed over the row WITH its attachment manifest attached, exactly
// as deliver() computes it under HARNESS_POLICY — the same assumption
// the existing single-message email_send approvals already make (a
// digest queued under one policy-flag state and decided under the
// other mismatches there too).
async function messageEntry(scope, messageId) {
  const m = await one('SELECT m.*, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id = m.conversation_id AND v.workspace_id = m.workspace_id WHERE m.id = ? AND m.workspace_id = ?',
    [messageId, scope.workspaceId]);
  if (!m) return null;
  const files = await emailAttachments(scope.workspaceId, messageId).catch(() => []);
  m.attachment_manifest = files.map((f) => ({ name: f.filename, mime: f.contentType, hash: crypto.createHash('sha256').update(f.content).digest('hex') }));
  return {
    message_id: Number(m.id), contact_id: Number(m.contact_id),
    destination: m.destination || '', subject: m.subject || '',
    email_digest: emailDigest(m), preview: String(m.body || '').slice(0, 500),
  };
}

async function setClaimBatch(scope, entityRef, batchApprovalId) {
  await q('UPDATE gtm_draft_sends SET batch_approval_id = ? WHERE workspace_id = ? AND project_id = ? AND entity_ref = ?',
    [batchApprovalId, scope.workspaceId, scope.projectId, entityRef]);
}

async function pendingBatch(scope, entityRef) {
  const row = await one(`SELECT id FROM harness_approvals WHERE workspace_id = ? AND project_id <=> ? AND tool = ? AND action = 'send'
    AND entity_ref = ? AND status = 'pending' AND expires_at > UTC_TIMESTAMP(3) ORDER BY id DESC LIMIT 1`,
    [scope.workspaceId, scope.projectId, BATCH_TOOL, entityRef]);
  return row ? getApproval(scope.workspaceId, Number(row.id)) : null;
}

// Attach the message to its campaign+touch batch: append to the live
// pending batch when there is one; otherwise open a fresh batch and
// sweep in every materialized, still-unsent message of the same
// campaign+touch whose earlier batch died undecided (expired or
// rejected) — a message whose batch was EXECUTED already faced the
// send gate and is never re-batched.
async function attachToBatch(scope, approval, payload, messageId) {
  const ws = scope.workspaceId;
  const entityRef = batchRef(payload.campaign_id, payload.touch);
  const claim = await one('SELECT * FROM gtm_draft_sends WHERE workspace_id = ? AND project_id = ? AND entity_ref = ?',
    [ws, scope.projectId, approval.entity_ref]);

  if (claim?.batch_approval_id) {
    const prior = await getApproval(ws, Number(claim.batch_approval_id));
    if (prior && prior.status === 'pending') {
      return { approvalId: prior.id, size: (prior.payload?.messages || []).length, already: true };
    }
    if (prior && prior.status === 'executed') {
      return { approvalId: prior.id, size: (prior.payload?.messages || []).length, already: true, delivered: true };
    }
    // expired / rejected: fall through — the message never faced the
    // send gate, so it joins the next batch for this touch.
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    const batch = await pendingBatch(scope, entityRef);
    if (!batch) break;
    const messages = Array.isArray(batch.payload?.messages) ? batch.payload.messages : [];
    if (messages.some((e) => Number(e.message_id) === Number(messageId))) {
      await setClaimBatch(scope, approval.entity_ref, batch.id);
      return { approvalId: batch.id, size: messages.length, already: true };
    }
    const entry = await messageEntry(scope, messageId);
    if (!entry) return { approvalId: batch.id, size: messages.length, already: true };
    const next = { ...batch.payload, messages: [...messages, entry] };
    const upd = await q("UPDATE harness_approvals SET payload_json = ? WHERE id = ? AND workspace_id = ? AND status = 'pending'",
      [JSON.stringify(next), batch.id, ws]);
    if (upd.affectedRows) {
      await setClaimBatch(scope, approval.entity_ref, batch.id);
      return { approvalId: batch.id, size: messages.length + 1 };
    }
    // The batch was decided concurrently; loop and re-read.
  }

  // No live batch: open one, sweeping this touch's unbatched drafts.
  const rows = await q(`SELECT c.entity_ref, c.message_id, c.batch_approval_id FROM gtm_draft_sends c
    JOIN crm_messages m ON m.id = c.message_id AND m.workspace_id = c.workspace_id
    WHERE c.workspace_id = ? AND c.project_id = ? AND c.campaign_id = ? AND c.touch = ? AND c.channel = 'email'
      AND m.status IN ('draft', 'blocked') ORDER BY c.id`,
    [ws, scope.projectId, Number(payload.campaign_id) || 0, Number(payload.touch) || 1]);
  const entries = [];
  const sweptRefs = [];
  for (const r of rows) {
    if (r.batch_approval_id) {
      const prior = await getApproval(ws, Number(r.batch_approval_id));
      if (prior && (prior.status === 'pending' || prior.status === 'executed')) continue;
    }
    const entry = await messageEntry(scope, Number(r.message_id));
    if (entry) { entries.push(entry); sweptRefs.push(r.entity_ref); }
  }
  if (!entries.length) return { approvalId: claim?.batch_approval_id ?? null, size: 0 };
  const batch = await queueApproval(ws, {
    projectId: scope.projectId,
    tool: BATCH_TOOL,
    action: 'send',
    entityRef,
    payload: {
      kind: 'email_send', batch: true, via: 'gtm_draft_send',
      campaign_id: Number(payload.campaign_id) || 0, touch: Number(payload.touch) || 1,
      channel: 'email', project_id: scope.projectId, messages: entries,
    },
    requester: { kind: 'channel', channel: 'email', via: 'gtm_draft_send', user_id: scope.userId },
    tier: 3,
    reason: `GTM send batch: campaign #${payload.campaign_id}, touch ${payload.touch} — ${entries.length} owner-approved draft(s) wait for the send decision. Approving delivers each through the full send gate (eligibility, DNC scrub, quiet hours, caps); a contact the gate refuses is blocked per-message and does not stop the batch.`,
    facts: [
      `GTM draft-send batch — campaign #${payload.campaign_id}, touch ${payload.touch} of the sequence`,
      `${entries.length} message(s) in this batch`,
      'Delivery re-checks eligibility, suppression, quiet hours and caps per message at send time',
    ],
  });
  for (const ref of sweptRefs) await setClaimBatch(scope, ref, batch.id);
  return { approvalId: batch.id, size: entries.length };
}

// The approval executor for payload kinds 'outreach-draft' and
// 'launch-checklist', called from executePayload (src/harness/
// policy.js) after the owner's decision has claimed the approval.
export async function executeDraftApproval(workspaceId, approval, { decidedBy } = {}) {
  const payload = approval.payload || {};
  if (payload.kind === 'launch-checklist') {
    return { status: 200, body: { state: 'checklist_confirmed', title: payload.title || null, items: Array.isArray(payload.items) ? payload.items.length : 0 } };
  }
  if (payload.kind !== 'outreach-draft') {
    throw Object.assign(new Error(`Draft-send execution does not handle payload kind '${payload.kind || 'none'}'.`), { code: 'unsupported_draft_kind' });
  }
  const scope = {
    workspaceId: Number(workspaceId),
    projectId: approval.project_id == null ? null : Number(approval.project_id),
    userId: decidedBy?.user_id ?? null,
  };
  const channel = payload.channel === 'text' ? 'text' : 'email';
  const { messageId, created } = await materializeMessage(scope, approval, payload, channel);
  if (channel !== 'email') {
    return { status: 200, body: { state: 'message_created', message_id: messageId, created, channel, note: 'Text channel: SMS sending is off platform-wide, so the message waits as a CRM draft — no send was queued.' } };
  }
  const batch = await attachToBatch(scope, approval, payload, messageId);
  return { status: 200, body: { state: 'message_queued_for_send', message_id: messageId, created, batch_approval_id: batch.approvalId, batch_size: batch.size } };
}
