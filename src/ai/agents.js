// Agent Studio: configurable agents (instructions + a short allow-list of tools) that a person, a workflow or the test button runs.
//
// The tool list below is FIXED in code and is the only thing an agent can ever do. Every tool is scoped to the workspace and
// project of the request (the model supplies a contact id at most, and it is checked against that scope). No tool sends a
// message, posts, charges, deletes or reaches another workspace: the strongest ones add an internal note, a task or a tag, or
// save a DRAFT in a conversation that still has to go through the normal send gates. The save form refuses any tool name that
// is not in this list.
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity, addNote, createTaskTx, setTags } from '../crm/store.js';
import * as messaging from '../crm/messaging.js';
import * as kb from './knowledge.js';
import { runToolLoop } from './llm.js';
import { brandHits } from './text.js';

export const MAX_STEPS = 6;

const cid = (scope, ctx, v) => idOf(v ?? ctx.contactId, 'Contact');
async function ownContact(scope, id) {
  const c = await one('SELECT id, name, email, phone, company, source, created_at FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [id, scope.workspaceId, scope.projectId]);
  if (!c) throw new Error('No such contact in this project');
  return c;
}
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const S = (description) => ({ type: 'string', description });
const N = (description) => ({ type: 'integer', description });

// key -> { label, effect, what, build(scope, ctx) -> { description, input_schema, run } }
export const AGENT_TOOLS = {
  search_knowledge: { label: 'Search the knowledge base', effect: 'read', what: 'Finds passages in this project\'s knowledge base.',
    build: (scope) => ({ description: 'Search the business knowledge base for facts. Use before answering a question about the business.', input_schema: schema({ query: S('What to look for') }, ['query']),
      run: async ({ query }) => { const r = await kb.search(scope, query, { limit: 4, origin: 'agent' }); return r.hits.length ? kb.contextBlock(r.hits) : 'Nothing found in the knowledge base.'; } }) },
  get_contact: { label: 'Look up a contact', effect: 'read', what: 'Name, phone, email, company, source and tags of one contact in this project.',
    build: (scope, ctx) => ({ description: 'Get the contact\'s details.', input_schema: schema({ contact_id: N('Contact id; omit to use the contact this run is about') }),
      run: async ({ contact_id }) => { const c = await ownContact(scope, cid(scope, ctx, contact_id)); const tags = (await q('SELECT tag FROM crm_contact_tags WHERE contact_id=? AND workspace_id=?', [c.id, scope.workspaceId])).map((t) => t.tag); return { ...c, tags }; } }) },
  recent_messages: { label: 'Read recent messages', effect: 'read', what: 'The last messages with one contact, any channel.',
    build: (scope, ctx) => ({ description: 'Read the most recent messages with the contact.', input_schema: schema({ contact_id: N('Contact id; omit to use the current contact') }),
      run: async ({ contact_id }) => { const c = await ownContact(scope, cid(scope, ctx, contact_id));
        const rows = await q(`SELECT m.direction, m.channel, m.body, m.created_at FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id
          WHERE m.workspace_id=? AND v.project_id=? AND v.contact_id=? AND m.direction IN ('inbound','outbound') AND m.status NOT IN ('discarded','draft','blocked') ORDER BY m.id DESC LIMIT 8`, [scope.workspaceId, scope.projectId, c.id]);
        return rows.reverse().map((m) => `${m.direction === 'inbound' ? 'Customer' : 'Business'} (${m.channel}): ${String(m.body).slice(0, 500)}`).join('\n') || 'No messages yet.'; } }) },
  open_times: { label: 'See open appointment times', effect: 'read', what: 'The next open times on one calendar of this project.',
    build: (scope) => ({ description: 'List the next open appointment times on a calendar.', input_schema: schema({ calendar_id: N('Calendar id') }, ['calendar_id']),
      run: async ({ calendar_id }) => {
        const cal = await one('SELECT * FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [idOf(calendar_id, 'Calendar'), scope.workspaceId, scope.projectId]);
        if (!cal) throw new Error('No such calendar in this project');
        const { availability } = await import('../crm/calendar.js'); const out = [];
        for (let d = 0; d < 5 && out.length < 6; d++) {
          const date = new Intl.DateTimeFormat('en-CA', { timeZone: cal.timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + d * 86400000));
          const a = await availability(cal, date); for (const it of a.items.slice(0, 2)) if (out.length < 6) out.push(`${date} ${it.label}`);
        }
        return out.length ? out.join('\n') : 'No open times in the next five days.'; } }) },
  add_note: { label: 'Add a contact note', effect: 'internal write', what: 'Adds an internal note to a contact. Customers never see notes.',
    build: (scope, ctx) => ({ description: 'Add an internal note to the contact.', input_schema: schema({ note: S('The note'), contact_id: N('Contact id; omit for the current contact') }, ['note']),
      run: async ({ note, contact_id }) => { const c = await ownContact(scope, cid(scope, ctx, contact_id)); await addNote(scope, { contact_id: c.id, body: str(note, { max: 2000, min: 1, label: 'Note' }) }); return 'Note added.'; } }) },
  create_task: { label: 'Create a follow-up task', effect: 'internal write', what: 'Creates a task on a contact for the team.',
    build: (scope, ctx) => ({ description: 'Create a follow-up task for the team.', input_schema: schema({ title: S('Short task title'), due_date: S('YYYY-MM-DD, optional'), contact_id: N('Contact id; omit for the current contact') }, ['title']),
      run: async ({ title, due_date, contact_id }) => { const c = await ownContact(scope, cid(scope, ctx, contact_id)); await createTaskTx(scope, { contact_id: c.id, title: str(title, { max: 160, min: 1, label: 'Title' }), due_date }); return 'Task created.'; } }) },
  add_tag: { label: 'Add a tag', effect: 'internal write', what: 'Adds one tag to a contact.',
    build: (scope, ctx) => ({ description: 'Add a tag to the contact.', input_schema: schema({ tag: S('Tag, up to 50 characters'), contact_id: N('Contact id; omit for the current contact') }, ['tag']),
      run: async ({ tag, contact_id }) => { const c = await ownContact(scope, cid(scope, ctx, contact_id)); const have = (await q('SELECT tag FROM crm_contact_tags WHERE contact_id=? AND workspace_id=?', [c.id, scope.workspaceId])).map((t) => t.tag); await setTags(scope, { contact_id: c.id, tags: [...have, str(tag, { max: 50, min: 1, label: 'Tag' })] }); return 'Tag added.'; } }) },
  draft_message: { label: 'Save a message DRAFT', effect: 'draft only', what: 'Saves a reply as a draft in the contact\'s conversation. It is not sent; a person (or auto-send under the usual consent and sending rules) decides.',
    build: (scope, ctx) => ({ description: 'Save a draft message to the contact. It will not be sent.', input_schema: schema({ channel: { type: 'string', enum: ['sms', 'email'] }, body: S('The message text'), subject: S('Email subject, for email only'), contact_id: N('Contact id; omit for the current contact') }, ['channel', 'body']),
      run: async ({ channel, body, subject, contact_id }) => {
        const c = await ownContact(scope, cid(scope, ctx, contact_id));
        const text = str(body, { max: 4000, min: 1, label: 'Message' });
        const hits = brandHits(text); if (hits.length) throw new Error(`Draft refused by the brand check (${hits.map((h) => h.kind).join(', ')}). Rewrite it without that language.`);
        const conv = await messaging.openConversation(scope, { contact_id: c.id, channel });
        const d = await messaging.saveDraft(scope, { conversation_id: conv.id, body: text, subject: channel === 'email' ? str(subject || 'Following up', { max: 200, label: 'Subject' }) : '' });
        return `Draft ${d.id} saved. It has not been sent.`; } }) },
};
export const TOOL_KEYS = Object.keys(AGENT_TOOLS);
export function actionsCatalog() { return TOOL_KEYS.map((k) => ({ key: k, label: AGENT_TOOLS[k].label, effect: AGENT_TOOLS[k].effect, what: AGENT_TOOLS[k].what })); }
export function buildTools(scope, keys, ctx = {}) {
  return keys.filter((k) => AGENT_TOOLS[k]).map((k) => { const t = AGENT_TOOLS[k].build(scope, ctx); return { name: k, description: t.description, input_schema: t.input_schema, run: t.run }; });
}

// ---------- agents ----------
const csv = (v) => [...new Set((Array.isArray(v) ? v : String(v ?? '').split(',')).map((s) => String(s).trim()).filter(Boolean))];
const flag = (v) => ['1', 'true', 'on', 1, true].includes(v) ? 1 : 0;
const shape = (a) => ({ ...a, tools: csv(a.tools), use_kb: Number(a.use_kb), max_steps: Number(a.max_steps), version: Number(a.version) });
export async function listAgents(scope, { archived = false } = {}) {
  const rows = await q(`SELECT a.*, (SELECT COUNT(*) FROM crm_ai_agent_runs r WHERE r.agent_id=a.id AND r.workspace_id=a.workspace_id) AS runs FROM crm_ai_agents a WHERE a.workspace_id=? AND a.project_id=? AND a.archived_at IS ${archived ? 'NOT NULL' : 'NULL'} ORDER BY a.id DESC LIMIT 100`, [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ ...shape(r), runs: Number(r.runs) }));
}
export async function readAgent(scope, id, { lock = false, db = null } = {}) {
  const sql = `SELECT * FROM crm_ai_agents WHERE id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`; const args = [idOf(id, 'Agent'), scope.workspaceId, scope.projectId];
  const a = db ? await db.get(sql, args) : await one(sql, args);
  if (!a) fail(404, 'Agent not found');
  return shape(a);
}
function checkTools(raw) {
  const tools = csv(raw);
  const bad = tools.filter((t) => !AGENT_TOOLS[t]);
  if (bad.length) fail(400, `Unknown tool ${bad[0].slice(0, 40)}. Agents can use only: ${TOOL_KEYS.join(', ')}`);
  return tools;
}
export async function saveAgent(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Name' });
  const instructions = str(input.instructions, { max: 4000, min: 10, label: 'Instructions' });
  const tools = checkTools(input.tools);
  const maxSteps = input.max_steps === undefined || input.max_steps === '' ? 4 : Number(input.max_steps);
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > MAX_STEPS) fail(400, `Steps per run must be 1 to ${MAX_STEPS}`);
  const useKb = input.use_kb === undefined ? 1 : flag(input.use_kb);
  return tx(async (db) => {
    if (input.agent_id) {
      const a = await readAgent(scope, input.agent_id, { lock: true, db });
      const changed = a.instructions !== instructions || a.tools.join(',') !== tools.join(',') || a.use_kb !== useKb || a.max_steps !== maxSteps;
      // A change after publishing sends the agent back to draft: the new version needs its own test run.
      await db.run("UPDATE crm_ai_agents SET name=?, instructions=?, tools=?, use_kb=?, max_steps=?, version=version+?, status=IF(?, 'draft', status), updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?",
        [name, instructions, tools.join(','), useKb, maxSteps, changed ? 1 : 0, changed ? 1 : 0, a.id, scope.workspaceId, scope.projectId]);
      await activity(db, scope, 'ai.agent.updated', a.id, name);
      return { id: a.id };
    }
    const n = await db.get('SELECT COUNT(*) AS n FROM crm_ai_agents WHERE workspace_id=? AND project_id=? AND archived_at IS NULL', [scope.workspaceId, scope.projectId]);
    if (Number(n.n) >= 50) fail(400, 'Use up to 50 agents per project');
    const r = await db.run('INSERT INTO crm_ai_agents (workspace_id, project_id, name, instructions, tools, use_kb, max_steps, created_by) VALUES (?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, instructions, tools.join(','), useKb, maxSteps, scope.userId ?? null]);
    await activity(db, scope, 'ai.agent.created', r.insertId, name);
    return { id: r.insertId };
  });
}
export async function archiveAgent(scope, input) {
  const r = await q("UPDATE crm_ai_agents SET archived_at=CURRENT_TIMESTAMP(3), status='draft' WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL", [idOf(input.agent_id, 'Agent'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Agent not found');
  return { ok: true };
}
export async function publishAgent(scope, input) {
  const a = await readAgent(scope, input.agent_id);
  if (input.unpublish !== undefined && flag(input.unpublish)) { await q("UPDATE crm_ai_agents SET status='draft' WHERE id=? AND workspace_id=? AND project_id=?", [a.id, scope.workspaceId, scope.projectId]); return { status: 'draft' }; }
  const t = await one("SELECT id FROM crm_ai_agent_runs WHERE agent_id=? AND workspace_id=? AND project_id=? AND trigger_kind='test' AND status='ok' AND created_at>=?", [a.id, scope.workspaceId, scope.projectId, a.updated_at]);
  if (!t) fail(409, 'Run a test with this version of the agent first. Publishing needs one test run that finished.');
  await q("UPDATE crm_ai_agents SET status='published' WHERE id=? AND workspace_id=? AND project_id=?", [a.id, scope.workspaceId, scope.projectId]);
  return { status: 'published' };
}
export async function listRuns(scope, agentId) {
  return q('SELECT id, trigger_kind, contact_id, input, output, steps, status, error, input_tokens, output_tokens, created_at FROM crm_ai_agent_runs WHERE workspace_id=? AND project_id=? AND agent_id=? ORDER BY id DESC LIMIT 30', [scope.workspaceId, scope.projectId, idOf(agentId, 'Agent')]);
}

/**
 * runAgent(scope, agentId, { input, contactId, trigger }) -> { run_id, text, steps, status }
 * trigger 'test' may run a draft agent; 'manual' and 'workflow' need it published.
 */
export async function runAgent(scope, agentId, { input, contactId = null, trigger = 'manual', onlyTools = null } = {}) {
  const a = await readAgent(scope, agentId);
  if (a.archived_at) fail(404, 'Agent not found');
  if (trigger !== 'test' && a.status !== 'published') fail(409, 'Publish the agent before running it. Draft agents can only be tested.');
  const text = str(input, { max: 4000, min: 1, label: 'Message to the agent' });
  let contact = null;
  if (contactId) contact = await ownContact(scope, idOf(contactId, 'Contact')).catch(() => fail(404, 'Contact not found'));
  const base = a.use_kb && !a.tools.includes('search_knowledge') ? ['search_knowledge', ...a.tools] : a.tools;
  const keys = onlyTools ? base.filter((k) => onlyTools.includes(k)) : base;
  const ctx = { contactId: contact?.id ?? null };
  const system = `${a.instructions}\n\nYou are an assistant agent inside a small business's CRM. You may only use the tools you were given; you cannot send messages, post, charge or delete anything. Be brief. If something cannot be done with your tools, say so.${contact ? `\nThe run is about the contact "${contact.name}" (id ${contact.id}).` : ''}`;
  let out; let status = 'ok'; let error = '';
  try { out = await runToolLoop(scope, { feature: 'agent', system, user: text, tools: buildTools(scope, keys, ctx), maxSteps: a.max_steps, ref: `agent:${a.id}` }); }
  catch (e) {
    if (!e.crm || ![402, 409, 503].includes(e.statusCode)) { status = 'error'; error = String(e.message).slice(0, 200); out = { text: '', steps: [], usage: { input: 0, output: 0 } }; } else throw e;
  }
  const held = brandHits(out.text);
  if (held.length) { status = 'held'; error = `Held by the brand check (${held.map((h) => h.kind).join(', ')})`; out.text = ''; }
  const r = await q('INSERT INTO crm_ai_agent_runs (workspace_id, project_id, agent_id, contact_id, trigger_kind, input, output, steps, status, error, input_tokens, output_tokens, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, a.id, contact?.id ?? null, trigger, text, out.text, JSON.stringify(out.steps || []).slice(0, 60000), status, error, out.usage?.input ?? 0, out.usage?.output ?? 0, scope.userId ?? null]);
  return { run_id: r.insertId, text: out.text, steps: out.steps || [], status, error, note: out.note || '' };
}
