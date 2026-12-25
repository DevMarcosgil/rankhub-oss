// Per-contact AI summary (KW Wave 1, F3). One summary per generation, kept
// as history in crm_contact_summaries (migration 934); the newest row is the
// current one. The summary is generated on the job queue
// (src/jobs/crm_contact_summary.js) through the workspace's own AI door
// (src/ai/llm.js runLlm), from THIS contact's records only: its notes,
// messages, record changes, tasks and opportunities. The prompts below are
// written for this product; nothing is generated until someone asks, and a
// failed or empty generation saves nothing.
import { q, one } from '../db.js';
import { fail } from './store.js';
import { runLlm } from '../ai/llm.js';

const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const day = (v) => (v ? new Date(v).toISOString().slice(0, 10) : '');

export const SUMMARY_SYSTEM = 'You write short internal briefings about one customer or lead for the person who runs the business. Use only the records provided below. If the records are thin, say plainly what is missing instead of guessing. Never invent dates, amounts, promises or conversations that are not in the records. Write in the third person, in plain language, as one short paragraph unless a second one is genuinely needed for the next step.';

// The records of exactly one contact, as plain text for the model, with the
// true totals of each kind alongside the (capped) excerpts.
export async function gatherSummarySources(scope, contactId) {
  const W = scope.workspaceId; const P = scope.projectId; const id = Number(contactId);
  const contact = await one('SELECT id, name, email, phone, company, source, city, state, description, created_at FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [id, W, P]);
  if (!contact) fail(404, 'Contact not found');
  const count = async (sql, args) => Number((await one(sql, args))?.n || 0);
  const [notes, messages, activities, tasks, deals] = await Promise.all([
    q('SELECT body, created_at FROM crm_notes WHERE workspace_id=? AND contact_id=? ORDER BY id DESC LIMIT 20', [W, id]),
    q(`SELECT m.direction, m.channel, m.subject, m.body, m.created_at FROM crm_messages m JOIN crm_conversations cv ON cv.id = m.conversation_id AND cv.workspace_id = m.workspace_id
       WHERE m.workspace_id=? AND m.project_id=? AND cv.contact_id=? AND m.status <> 'discarded' ORDER BY m.id DESC LIMIT 20`, [W, P, id]),
    q("SELECT action, detail, created_at FROM crm_activity WHERE workspace_id=? AND entity_id=? AND action LIKE 'contact.%' ORDER BY id DESC LIMIT 20", [W, id]),
    q('SELECT title, due_at, completed_at FROM crm_tasks WHERE workspace_id=? AND project_id=? AND contact_id=? ORDER BY id DESC LIMIT 20', [W, P, id]),
    q(`SELECT o.title, o.status, s.name AS stage FROM crm_opportunities o LEFT JOIN crm_stages s ON s.id = o.stage_id AND s.workspace_id = o.workspace_id
       WHERE o.workspace_id=? AND o.project_id=? AND o.contact_id=? ORDER BY o.id DESC LIMIT 10`, [W, P, id]),
  ]);
  const counts = {
    notes: await count('SELECT COUNT(*) AS n FROM crm_notes WHERE workspace_id=? AND contact_id=?', [W, id]),
    messages: await count(`SELECT COUNT(*) AS n FROM crm_messages m JOIN crm_conversations cv ON cv.id = m.conversation_id AND cv.workspace_id = m.workspace_id WHERE m.workspace_id=? AND m.project_id=? AND cv.contact_id=? AND m.status <> 'discarded'`, [W, P, id]),
    activities: await count("SELECT COUNT(*) AS n FROM crm_activity WHERE workspace_id=? AND entity_id=? AND action LIKE 'contact.%'", [W, id]),
    tasks: await count('SELECT COUNT(*) AS n FROM crm_tasks WHERE workspace_id=? AND project_id=? AND contact_id=?', [W, P, id]),
    opportunities: await count('SELECT COUNT(*) AS n FROM crm_opportunities WHERE workspace_id=? AND project_id=? AND contact_id=?', [W, P, id]),
  };
  const lines = [];
  lines.push(`Contact: ${contact.name}${contact.company ? ` (${contact.company})` : ''}${contact.city ? `, ${contact.city}${contact.state ? `, ${contact.state}` : ''}` : ''}. Source: ${contact.source || 'not recorded'}. On file since ${day(contact.created_at)}.`);
  if (contact.description) lines.push(`About: ${clip(contact.description, 400)}`);
  if (notes.length) { lines.push('', 'Notes (newest first):'); for (const n of notes) lines.push(`- [${day(n.created_at)}] ${clip(n.body, 300)}`); }
  if (messages.length) { lines.push('', 'Messages (newest first):'); for (const m of messages) lines.push(`- [${day(m.created_at)}] ${m.channel} ${m.direction}: ${m.subject ? `${clip(m.subject, 80)} — ` : ''}${clip(m.body, 240)}`); }
  if (activities.length) { lines.push('', 'Record changes (newest first):'); for (const a of activities) lines.push(`- [${day(a.created_at)}] ${a.action}${a.detail ? `: ${clip(a.detail, 160)}` : ''}`); }
  if (tasks.length) { lines.push('', 'Tasks:'); for (const t of tasks) lines.push(`- ${clip(t.title, 120)} (${t.completed_at ? 'done' : 'open'}${t.due_at ? `, due ${day(t.due_at)}` : ''})`); }
  if (deals.length) { lines.push('', 'Opportunities:'); for (const d of deals) lines.push(`- ${clip(d.title, 120)}${d.stage ? ` · ${d.stage}` : ''} · ${d.status || 'open'}`); }
  if (!notes.length && !messages.length && !tasks.length && !deals.length) lines.push('', 'There are no notes, messages, tasks or opportunities on this contact yet.');
  return { contact, counts, material: lines.join('\n') };
}

export function buildSummaryUser(material) {
  return `Write a briefing of at most 120 words about this contact, from the records below. Cover who they are, what has happened so far, and the most sensible next step if the records suggest one.\n\n${material}`;
}

// Generate and store a new summary row. Throws the AI door's own error when
// the workspace's AI is off or unconfigured — the caller (the job) records
// that as the job's failure, and nothing is saved.
export async function generateContactSummary(scope, contactId, { by = null } = {}) {
  const { contact, counts, material } = await gatherSummarySources(scope, contactId);
  const res = await runLlm(scope, { feature: 'contact-summary', system: SUMMARY_SYSTEM, user: buildSummaryUser(material), maxTokens: 600, ref: `contact:${contact.id}` });
  const body = String(res.text || '').trim();
  if (!body) fail(502, 'The model returned an empty summary. Nothing was saved.');
  const r = await q('INSERT INTO crm_contact_summaries (workspace_id, project_id, contact_id, body, source_counts, model, generated_by) VALUES (?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, contact.id, body, JSON.stringify(counts), String(res.model || '').slice(0, 80), by ?? scope.userId ?? null]);
  return summaryRow(await one('SELECT * FROM crm_contact_summaries WHERE id=? AND workspace_id=?', [Number(r.insertId), scope.workspaceId]));
}

const summaryRow = (row) => (row ? {
  id: Number(row.id), contact_id: Number(row.contact_id), body: row.body,
  source_counts: row.source_counts ? (typeof row.source_counts === 'string' ? JSON.parse(row.source_counts) : row.source_counts) : {},
  model: row.model || '', generated_by: row.generated_by ?? null, created_at: row.created_at,
} : null);

// The current summary for a contact (its newest generation), or null.
export async function latestSummary(scope, contactId) {
  const row = await one('SELECT * FROM crm_contact_summaries WHERE workspace_id=? AND project_id=? AND contact_id=? ORDER BY id DESC LIMIT 1',
    [scope.workspaceId, scope.projectId, Number(contactId)]);
  return summaryRow(row);
}

// Contacts whose summary is stale: no summary at all, or a note, message or
// record change landed after the newest summary was written.
export async function staleSummaryContacts(scope, { limit = 50 } = {}) {
  const lim = Math.min(200, Math.max(1, Number(limit) || 50));
  return q(`SELECT c.id FROM crm_contacts c
    LEFT JOIN (SELECT contact_id, MAX(created_at) AS at FROM crm_contact_summaries WHERE workspace_id=? AND project_id=? GROUP BY contact_id) ls ON ls.contact_id = c.id
    WHERE c.workspace_id=? AND c.project_id=? AND c.archived_at IS NULL AND c.deleted_at IS NULL AND c.merged_into_id IS NULL
      AND (ls.at IS NULL OR ls.at < GREATEST(
        COALESCE((SELECT MAX(n.created_at) FROM crm_notes n WHERE n.workspace_id = c.workspace_id AND n.contact_id = c.id), '1000-01-01'),
        COALESCE((SELECT MAX(a.created_at) FROM crm_activity a WHERE a.workspace_id = c.workspace_id AND a.entity_id = c.id), '1000-01-01'),
        COALESCE((SELECT MAX(m.created_at) FROM crm_messages m JOIN crm_conversations cv ON cv.id = m.conversation_id AND cv.workspace_id = m.workspace_id WHERE m.workspace_id = c.workspace_id AND cv.contact_id = c.id), '1000-01-01')
      ))
    ORDER BY c.id LIMIT ?`, [scope.workspaceId, scope.projectId, scope.workspaceId, scope.projectId, lim]);
}
