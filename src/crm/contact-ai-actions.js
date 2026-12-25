// src/crm/contact-ai-actions.js - KW Wave 3 F12: contextual AI actions on a contact record.
// KW puts one-click AI assists on the contact record; RankHub's AI lived in the AI Employee
// screens. These are RankHub's own four, written clean-room (no KW prompt text anywhere):
//   follow-up  -> draft a short follow-up email (stored as a DRAFT message, never sent)
//   review-ask -> draft a review request email   (stored as a DRAFT message, never sent)
//   next-step  -> suggest the next move           (text only, shown on the record)
//   summarize  -> summarize the relationship      (text only, shown on the record)
// The model only ever sees THIS contact's own record — notes, conversation history, tasks,
// opportunities and activity gathered here, scoped to workspace+project like every CRM
// read — and generation rides the normal metered AI path (runLlm: feature gate, brand
// gate, usage ledger). Brand-held output is refused, never drafted. A draft lands in the
// contact's email conversation with status 'draft', the exact shape campaign snapshots
// write, so sending it later goes through the Conversations send path and its gates
// (eligibility, DNC, quiet hours) like any other draft. Nothing in this module sends.
// Note on summarize: it returns the summary inline and stores nothing. The persistent
// per-contact summary store belongs to Wave 1's F3 (crm_contact_summaries); when both
// lanes land, summarize should write there instead of returning ephemeral text.
import { q, one } from '../db.js';
import { fail, idOf, tx, activity } from './store.js';
import { touch } from './messaging.js';
import { runLlm } from '../ai/llm.js';

export const ACTIONS = [
  { key: 'follow-up', label: 'Draft a follow-up', kind: 'draft', blurb: 'A short follow-up email from this contact’s history, saved as a draft.' },
  { key: 'review-ask', label: 'Draft a review ask', kind: 'draft', blurb: 'A review request email, saved as a draft. Sending follows the normal review gates.' },
  { key: 'next-step', label: 'Suggest next step', kind: 'text', blurb: 'One concrete next move, from what is open on this record.' },
  { key: 'summarize', label: 'Summarize this contact', kind: 'text', blurb: 'A short summary of the relationship so far, from this record only.' },
];
const BY_KEY = new Map(ACTIONS.map((a) => [a.key, a]));

const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };

// Everything the model may see: this contact's own facts, and nothing else's.
export async function contactFacts(scope, contactId) {
  const id = idOf(contactId, 'Contact');
  const c = await one('SELECT * FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Contact not found');
  const notes = await q('SELECT body, created_at FROM crm_notes WHERE workspace_id=? AND contact_id=? ORDER BY id DESC LIMIT 8', [scope.workspaceId, id]);
  const messages = await q(`SELECT m.direction, m.channel, m.subject, m.body, m.created_at FROM crm_messages m
    JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
    WHERE m.workspace_id=? AND m.project_id=? AND v.contact_id=? ORDER BY m.id DESC LIMIT 10`, [scope.workspaceId, scope.projectId, id]);
  const tasks = await q("SELECT title, completed_at, due_at FROM crm_tasks WHERE workspace_id=? AND project_id=? AND contact_id=? ORDER BY (completed_at IS NULL) DESC, due_at LIMIT 8", [scope.workspaceId, scope.projectId, id]);
  const deals = await q(`SELECT o.title, o.status, o.amount_cents, st.name AS stage_name FROM crm_opportunities o
    LEFT JOIN crm_stages st ON st.id=o.stage_id WHERE o.workspace_id=? AND o.project_id=? AND o.contact_id=? ORDER BY o.id DESC LIMIT 5`, [scope.workspaceId, scope.projectId, id]);
  const acts = await q('SELECT action, detail, created_at FROM crm_activity WHERE workspace_id=? AND project_id=? AND entity_id=? ORDER BY id DESC LIMIT 8', [scope.workspaceId, scope.projectId, id]);
  const lines = [
    `Contact: ${c.name || '(no name)'}${c.email ? ` <${c.email}>` : ''}${c.phone ? `, phone ${c.phone}` : ''}`,
    c.source ? `Lead source: ${c.source}` : null,
    `On file since: ${String(c.created_at || '').slice(0, 10)}`,
    notes.length ? `Notes (newest first):\n${notes.map((n) => `- ${clip(n.body, 300)}`).join('\n')}` : 'Notes: none',
    messages.length ? `Recent messages (newest first):\n${messages.map((m) => `- [${m.direction} ${m.channel}] ${clip(m.subject, 80)} ${clip(m.body, 240)}`).join('\n')}` : 'Messages: none',
    tasks.length ? `Tasks:\n${tasks.map((t) => `- ${t.title} (${t.completed_at ? 'done' : 'open'}${t.due_at ? `, due ${String(t.due_at).slice(0, 10)}` : ''})`).join('\n')}` : 'Tasks: none',
    deals.length ? `Opportunities:\n${deals.map((d) => `- ${d.title} — ${d.stage_name || d.status}, $${Math.round((d.amount_cents || 0) / 100)}`).join('\n')}` : 'Opportunities: none',
    acts.length ? `Recent activity:\n${acts.map((a) => `- ${a.action}${a.detail ? `: ${clip(a.detail, 120)}` : ''}`).join('\n')}` : null,
  ].filter(Boolean);
  return { contact: c, text: lines.join('\n'), counts: { notes: notes.length, messages: messages.length, tasks: tasks.length, deals: deals.length } };
}

const SYSTEM = 'You help the owner of a local service business write to and think about one customer at a time. '
  + 'Use only the facts in the record given to you. Never invent prices, dates, promises, reviews, or work that is not in the record. '
  + 'Write plainly and briefly, the way a person would.';

function promptFor(action, facts) {
  const first = String(facts.contact.name || 'there').trim().split(/\s+/)[0] || 'there';
  switch (action) {
    case 'follow-up':
      return `Write a short follow-up email (under 90 words) to ${first}, based only on this record. Reference the most recent real thread or open item if there is one; if there is nothing open, simply check in. End with one clear, easy next step for them. No subject line, no placeholders.\n\nRECORD:\n${facts.text}`;
    case 'review-ask':
      return `Write a short email (under 70 words) asking ${first} for an online review, based only on this record. Thank them for the specific work or interaction the record shows; if the record shows no completed work, ask about their experience so far instead. Keep it warm and unpressured. No subject line, no link, no placeholders.\n\nRECORD:\n${facts.text}`;
    case 'next-step':
      return `From this record alone, name the single most useful next step the business owner should take with this contact, and why, in at most three short sentences. Ground it in something concrete in the record (an open task, an unanswered message, a stalled opportunity). If nothing is open, say so and suggest the lightest useful touch.\n\nRECORD:\n${facts.text}`;
    case 'summarize':
      return `Summarize this contact for the business owner in at most five short sentences: who they are, how the relationship started, what has happened, and what is still open. Use only the record; where the record is silent, say nothing.\n\nRECORD:\n${facts.text}`;
    default: fail(400, 'Unknown action');
  }
}

const SUBJECTS = { 'follow-up': 'Following up', 'review-ask': 'How did we do?' };

// deps.generate is injectable so tests can stand in for the model; production uses runLlm.
export async function runContactAction(scope, input, deps = {}) {
  const def = BY_KEY.get(String(input.action || ''));
  if (!def) fail(400, 'Unknown action');
  const facts = await contactFacts(scope, input.contact_id);
  const generate = deps.generate || (async ({ system, user, ref }) =>
    runLlm(scope, { feature: 'conversation', system, user, maxTokens: 500, brandFacing: true, ref }));
  const out = await generate({ system: SYSTEM, user: promptFor(def.key, facts), ref: `contact-ai:${def.key}:${facts.contact.id}` });
  if (out?.held?.length) return { status: 'held', action: def.key, reason: 'The draft was held by the brand/claims gate. Nothing was saved.' };
  const text = String(out?.text || '').trim();
  if (!text) return { status: 'held', action: def.key, reason: 'The model returned nothing. Nothing was saved.' };
  if (def.kind === 'text') return { status: 'ok', action: def.key, aiAction: true, text };
  const messageId = await tx(async (db) => {
    let conv = await db.get("SELECT * FROM crm_conversations WHERE workspace_id=? AND project_id=? AND contact_id=? AND channel='email' ORDER BY id DESC LIMIT 1",
      [scope.workspaceId, scope.projectId, facts.contact.id]);
    if (!conv) {
      const r = await db.run('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)',
        [scope.workspaceId, scope.projectId, facts.contact.id, 'email']);
      conv = await db.get('SELECT * FROM crm_conversations WHERE id=? AND workspace_id=? AND project_id=?', [r.insertId, scope.workspaceId, scope.projectId]);
    }
    const r = await db.run(`INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, campaign_id, created_by)
      VALUES (?,?,?,?,'outbound',?,?,?, 'draft', NULL, ?)`,
      [scope.workspaceId, scope.projectId, conv.id, 'email', facts.contact.email || '', SUBJECTS[def.key], text, scope.userId ?? null]);
    await touch(db, conv, r.insertId, text);
    await activity(db, scope, 'contact.ai_draft', facts.contact.id, `${def.label} drafted by AI`);
    return Number(r.insertId);
  });
  return { status: 'drafted', action: def.key, aiAction: true, message_id: messageId, text };
}
