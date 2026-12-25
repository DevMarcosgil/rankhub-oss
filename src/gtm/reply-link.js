// GTM D6 — the campaign↔reply link (Dec 24, 2026).
//
// The send side of the link already existed: the draft-send executor
// records every materialized GTM message in gtm_draft_sends (migration
// 927) with its campaign, touch and contact, and deliver() stamps the
// CRM message 'sent' with sent_at when it actually goes out. The reply
// side also already existed: an inbound email (or a staff/API-logged
// inbound) lands as a crm_messages row, direction 'inbound', in the
// contact's one conversation for that channel — the same conversation
// the outbound lives in, because crm_conversations is unique per
// (project, contact, channel). What was missing is the join between
// them. This module is that join, and it is deliberately a pure
// function of the records: no text matching, no fuzzy guessing.
//
// THE ATTRIBUTION RULE. A reply R is attributed to the GTM send S in
// R's conversation with the greatest sent_at at or before R's
// created_at (tie-break: greatest message id) — the most recent send
// the contact could be answering. Only messages that really sent
// count (status 'sent', sent_at stamped); a materialized draft or a
// blocked message earns no replies. API-sourced inbound rows are
// excluded (source_type 'api'): staff/API-logged entries are not
// organic replies — the same exclusion the CRM's own campaign reply
// detection uses (src/crm/campaign-run.js). A reply with no prior GTM
// send in its conversation stays unattributed; there are no false
// positives by construction.
//
// The stamp is one row in gtm_reply_links (migration 930) carrying the
// winning send's campaign_id, touch and message id, plus the reply
// classifier's label computed at stamp time. The UNIQUE key on
// reply_message_id makes stamping exactly-once: re-running the
// matcher — for one campaign or for all — never duplicates and never
// moves a link. The first stamp is final, because which send preceded
// the reply is a historical fact.
//
// Attribution NEVER sends anything and never touches a message, a
// campaign status, eligibility or the DNC path: it only reads
// crm_messages / gtm_draft_sends and writes gtm_reply_links.
import { q } from '../db.js';
import { classifyReply, LABELS } from './reply-classifier.js';

const ids = (s) => [s.workspaceId, s.projectId];
const zeroCounts = () => Object.fromEntries(LABELS.map((l) => [l, 0]));

// Stamp every not-yet-linked reply in scope whose winning send belongs
// to `campaignId` (or to any campaign when campaignId is null).
// Returns { considered, stamped } — candidate replies examined, and
// links newly written by this pass.
export async function attributeReplies(s, { campaignId = null } = {}) {
  // Candidate replies: organic inbound rows in a conversation that
  // holds at least one SENT GTM message of the requested campaign (or
  // of any campaign). The winner subquery then considers EVERY
  // campaign's sends in that conversation, so a per-campaign pass can
  // never claim a reply whose most recent prior send belongs to a
  // different campaign sharing the conversation.
  const campFilter = campaignId == null ? '' : `AND EXISTS (
      SELECT 1 FROM gtm_draft_sends dx JOIN crm_messages mx ON mx.id = dx.message_id AND mx.workspace_id = dx.workspace_id
      WHERE dx.workspace_id = r.workspace_id AND dx.project_id = r.project_id AND dx.campaign_id = ?
        AND mx.conversation_id = r.conversation_id AND mx.status = 'sent' AND mx.sent_at IS NOT NULL)`;
  const rows = await q(`SELECT r.id AS reply_id, r.body AS body,
      (SELECT ds.message_id FROM gtm_draft_sends ds
         JOIN crm_messages sm ON sm.id = ds.message_id AND sm.workspace_id = ds.workspace_id
        WHERE ds.workspace_id = r.workspace_id AND ds.project_id = r.project_id
          AND sm.conversation_id = r.conversation_id
          AND sm.status = 'sent' AND sm.sent_at IS NOT NULL AND sm.sent_at <= r.created_at
        ORDER BY sm.sent_at DESC, sm.id DESC LIMIT 1) AS winner_message_id
    FROM crm_messages r
    WHERE r.workspace_id = ? AND r.project_id = ?
      AND r.direction = 'inbound' AND r.status = 'received'
      AND COALESCE(r.source_type, '') <> 'api'
      ${campFilter}
    ORDER BY r.id`, [...ids(s), ...(campaignId == null ? [] : [Number(campaignId)])]);

  let stamped = 0;
  for (const row of rows) {
    if (row.winner_message_id == null) continue; // no GTM send precedes this reply
    const win = await q('SELECT campaign_id, contact_id, touch FROM gtm_draft_sends WHERE workspace_id = ? AND project_id = ? AND message_id = ?',
      [...ids(s), Number(row.winner_message_id)]);
    if (!win.length) continue;
    const w = win[0];
    if (campaignId != null && Number(w.campaign_id) !== Number(campaignId)) continue; // newest send is another campaign's
    const label = classifyReply(row.body).label;
    const ins = await q(`INSERT IGNORE INTO gtm_reply_links
      (workspace_id, project_id, campaign_id, contact_id, touch, sent_message_id, reply_message_id, label)
      VALUES (?,?,?,?,?,?,?,?)`,
      [...ids(s), Number(w.campaign_id), Number(w.contact_id), Number(w.touch) || 1, Number(row.winner_message_id), Number(row.reply_id), label]);
    if (ins.affectedRows) stamped += 1;
  }
  return { considered: rows.length, stamped };
}

// The campaign's reply accounting, read from the link table: how many
// messages really sent (ledger rows whose message reached 'sent'),
// and the attributed replies — totals, per-label counts, and the same
// breakdown per touch. `replies` carries { label, text } rows in stamp
// order, the shape src/gtm/measure.js consumes.
export async function campaignReplyStats(s, campaignId) {
  const cid = Number(campaignId);
  const sentRow = await q(`SELECT COUNT(*) AS n FROM gtm_draft_sends ds
    JOIN crm_messages m ON m.id = ds.message_id AND m.workspace_id = ds.workspace_id
    WHERE ds.workspace_id = ? AND ds.project_id = ? AND ds.campaign_id = ? AND m.status = 'sent'`,
    [...ids(s), cid]);
  const rows = await q(`SELECT l.touch, l.label, l.reply_message_id, m.body
    FROM gtm_reply_links l
    JOIN crm_messages m ON m.id = l.reply_message_id AND m.workspace_id = l.workspace_id
    WHERE l.workspace_id = ? AND l.project_id = ? AND l.campaign_id = ? ORDER BY l.id`,
    [...ids(s), cid]);
  const counts = zeroCounts();
  const byTouch = {};
  const replies = [];
  for (const r of rows) {
    const label = LABELS.includes(r.label) ? r.label : 'other';
    counts[label] += 1;
    const t = Number(r.touch) || 1;
    (byTouch[t] ||= { counts: zeroCounts(), totalReplies: 0 });
    byTouch[t].counts[label] += 1;
    byTouch[t].totalReplies += 1;
    replies.push({ message_id: Number(r.reply_message_id), touch: t, label, text: String(r.body || '') });
  }
  return { sends: Number(sentRow[0]?.n) || 0, totalReplies: rows.length, counts, byTouch, replies };
}
