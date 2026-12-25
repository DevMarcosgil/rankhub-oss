// Ask AI: the owner asks a question in plain words and the model answers from the workspace's OWN records through a fixed set
// of read-only lookups. Every lookup is scoped by workspace and project in SQL (the model supplies at most a search word or a
// small number), money is formatted by code, not by the model, and it is left out entirely for a login without money.view.
// Dashboard summary (the Dashboard's AI row) uses the same figures. Nothing here writes to the CRM.
import { q, one } from '../db.js';
import { str } from '../crm/store.js';
import * as rpt from '../crm/reporting.js';
import * as kb from './knowledge.js';
import { runToolLoop, runLlm } from './llm.js';

const usd = (cents) => `$${(Number(cents || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
const lim = (v, d = 10) => Math.max(1, Math.min(25, Math.floor(Number(v)) || d));
const day = (v) => (v instanceof Date ? v.toISOString() : String(v ?? '')).slice(0, 10);

// Figures for the Dashboard summary and the dashboard_figures lookup. Money only when allowed.
export function figures(d, moneyOk) {
  const f = {
    window_days: d.days,
    new_contacts: d.newContacts,
    open_opportunities: d.openDeals.count,
    won_deals: d.won.count,
    lost_deals: d.lost,
    win_rate_percent: d.winRate,
    appointments: { confirmed: d.appointments.confirmed, showed: d.appointments.showed, no_show: d.appointments.noshow, cancelled: d.appointments.cancelled, show_rate_percent: d.appointments.showRate },
    overdue_tasks: d.overdueTasks,
    unread_conversations: d.unread,
    reviews: d.reviews,
    contacts_by_source: d.sources.slice(0, 8),
  };
  if (moneyOk) Object.assign(f, { open_pipeline_value: usd(d.openDeals.cents), won_value: usd(d.won.cents), invoices_owed: usd(d.owedCents), payments_recorded: usd(d.collectedCents) });
  return f;
}

export function askTools(scope, { moneyOk = false } = {}) {
  const W = scope.workspaceId; const P = scope.projectId;
  const tools = [
    { name: 'dashboard_figures', description: 'The CRM headline figures for a time window: new contacts, pipeline, wins, appointments, tasks, reviews.', input_schema: schema({ range: { type: 'string', enum: ['1m', '6m', '1y', '2y', 'all'] } }),
      run: async ({ range }) => figures(await rpt.dashboard(scope, ['1m', '6m', '1y', '2y', 'all'].includes(range) ? range : '6m'), moneyOk) },
    { name: 'find_contacts', description: 'Find contacts by part of a name, email, phone or company.', input_schema: schema({ query: { type: 'string' }, limit: { type: 'integer' } }, ['query']),
      run: async ({ query, limit }) => {
        const like = `%${String(query || '').trim().slice(0, 60).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
        return q("SELECT id, name, email, phone, company, source, created_at FROM crm_contacts WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND merged_into_id IS NULL AND deleted_at IS NULL AND (name LIKE ? OR email LIKE ? OR phone LIKE ? OR company LIKE ?) ORDER BY id DESC LIMIT ?", [W, P, like, like, like, like, lim(limit)]); } },
    { name: 'open_opportunities', description: 'Open opportunities (leads and quotes) with their stage' + (moneyOk ? ' and value' : '') + '.', input_schema: schema({ limit: { type: 'integer' } }),
      run: async ({ limit }) => (await q("SELECT o.id, o.title, o.amount_cents, s.name AS stage, c.name AS contact, o.created_at FROM crm_opportunities o JOIN crm_stages s ON s.id=o.stage_id AND s.workspace_id=o.workspace_id JOIN crm_contacts c ON c.id=o.contact_id AND c.workspace_id=o.workspace_id WHERE o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL AND o.status='open' ORDER BY o.id DESC LIMIT ?", [W, P, lim(limit)]))
        .map((r) => ({ id: r.id, title: r.title, stage: r.stage, contact: r.contact, ...(moneyOk ? { value: usd(r.amount_cents) } : {}), created: day(r.created_at) })) },
    { name: 'overdue_tasks', description: 'Open tasks whose due date has passed.', input_schema: schema({ limit: { type: 'integer' } }),
      run: async ({ limit }) => (await q("SELECT t.id, t.title, t.due_at, c.name AS contact FROM crm_tasks t JOIN crm_contacts c ON c.id=t.contact_id AND c.workspace_id=t.workspace_id WHERE t.workspace_id=? AND t.project_id=? AND t.completed_at IS NULL AND t.due_at < NOW() ORDER BY t.due_at LIMIT ?", [W, P, lim(limit)])).map((r) => ({ id: r.id, title: r.title, contact: r.contact, due: day(r.due_at) })) },
    { name: 'recent_reviews', description: 'The newest customer reviews with rating and text.', input_schema: schema({ limit: { type: 'integer' } }),
      run: async ({ limit }) => (await q("SELECT rating, author, source, body, reviewed_at FROM crm_reviews WHERE workspace_id=? AND project_id=? AND spam_status<>'spam' ORDER BY reviewed_at DESC, id DESC LIMIT ?", [W, P, lim(limit)])).map((r) => ({ rating: r.rating, author: r.author, source: r.source, text: String(r.body || '').slice(0, 400), date: day(r.reviewed_at) })) },
    { name: 'upcoming_appointments', description: 'Confirmed appointments from now on.', input_schema: schema({ limit: { type: 'integer' } }),
      run: async ({ limit }) => (await q("SELECT a.title, a.start_ms, c.name AS contact FROM crm_appointments a JOIN crm_contacts c ON c.id=a.contact_id AND c.workspace_id=a.workspace_id WHERE a.workspace_id=? AND a.project_id=? AND a.status='confirmed' AND a.start_ms>=? ORDER BY a.start_ms LIMIT ?", [W, P, Date.now(), lim(limit)])).map((r) => ({ title: r.title, contact: r.contact, start: new Date(Number(r.start_ms)).toISOString() })) },
    { name: 'waiting_conversations', description: 'Open conversations where the customer wrote last and nobody has answered.', input_schema: schema({ limit: { type: 'integer' } }),
      run: async ({ limit }) => (await q(`SELECT v.id, v.channel, v.last_preview, v.last_message_at, c.name AS contact FROM crm_conversations v JOIN crm_contacts c ON c.id=v.contact_id AND c.workspace_id=v.workspace_id
        JOIN crm_messages m ON m.id=(SELECT MAX(m2.id) FROM crm_messages m2 WHERE m2.conversation_id=v.id AND m2.workspace_id=v.workspace_id AND m2.direction IN ('inbound','outbound') AND m2.status<>'discarded') AND m.workspace_id=v.workspace_id
        WHERE v.workspace_id=? AND v.project_id=? AND v.status='open' AND m.direction='inbound' ORDER BY v.last_message_at DESC LIMIT ?`, [W, P, lim(limit)])).map((r) => ({ contact: r.contact, channel: r.channel, preview: r.last_preview, at: day(r.last_message_at) })) },
    { name: 'search_knowledge', description: 'Search the business knowledge base.', input_schema: schema({ query: { type: 'string' } }, ['query']),
      run: async ({ query }) => { const r = await kb.search(scope, query, { limit: 4, origin: 'ask' }); return r.hits.length ? kb.contextBlock(r.hits) : 'Nothing found in the knowledge base.'; } },
  ];
  if (moneyOk) tools.splice(4, 0, { name: 'unpaid_invoices', description: 'Issued invoices that still have a balance.', input_schema: schema({ limit: { type: 'integer' } }),
    run: async ({ limit }) => (await q("SELECT d.number, d.due_date, d.total_cents, d.paid_cents, d.credited_cents, c.name AS contact FROM crm_documents d JOIN crm_contacts c ON c.id=d.contact_id AND c.workspace_id=d.workspace_id WHERE d.workspace_id=? AND d.project_id=? AND d.kind='invoice' AND d.status IN ('issued','partial') ORDER BY d.due_date LIMIT ?", [W, P, lim(limit)]))
      .map((r) => ({ number: r.number, contact: r.contact, due: day(r.due_date), owed: usd(Number(r.total_cents) - Number(r.paid_cents) - Number(r.credited_cents || 0)) })) });
  return tools;
}

export async function askWorkspace(scope, question, { moneyOk = false } = {}) {
  const text = str(question, { max: 600, min: 3, label: 'Question' });
  const out = await runToolLoop(scope, { feature: 'ask', maxSteps: 5, maxTokens: 700, tools: askTools(scope, { moneyOk }), user: text, ref: 'ask',
    system: 'You answer questions from the owner of a small business about their own CRM records. Use the tools to look things up, and answer only from what the tools return. If the records do not contain the answer, say so plainly. Never guess or invent a figure, a name or a date; quote numbers exactly as returned. Keep answers short. You cannot change any records.' });
  return { answer: out.text, steps: out.steps.map((s) => ({ tool: s.tool, error: s.error })), note: out.note || '' };
}

export async function dashboardSummary(scope, { range = '6m', moneyOk = false } = {}) {
  const f = figures(await rpt.dashboard(scope, range), moneyOk);
  const out = await runLlm(scope, { feature: 'dashboard', maxTokens: 400, ref: 'dashboard',
    system: 'You write a short plain-English summary of a small business CRM dashboard for its owner: 4 to 6 sentences. State the main figures exactly as given, say what stands out (good or worrying), and point to the figure that supports each remark. Use only the figures provided. Do not give advice that is not tied to a figure. Do not invent numbers or compare with anything not given.',
    user: `Window: last ${f.window_days} days.\nFigures:\n${JSON.stringify(f, null, 1)}` });
  const r = await q("INSERT INTO crm_ai_drafts (workspace_id, project_id, kind, title, prompt, body, with_money, input_tokens, output_tokens, created_by) VALUES (?,?,'dashboard_summary',?,?,?,?,?,?,?)",
    [scope.workspaceId, scope.projectId, `Dashboard summary, last ${f.window_days} days`, JSON.stringify(f).slice(0, 8000), out.text, moneyOk ? 1 : 0, out.usage.input, out.usage.output, scope.userId ?? null]);
  return { draft_id: r.insertId, summary: out.text, figures: f };
}
// A summary written from figures with dollar amounts is shown only to a login with money.view.
export async function lastDashboardSummary(scope, { moneyOk = false } = {}) {
  return one(`SELECT id, title, body, created_at FROM crm_ai_drafts WHERE workspace_id=? AND project_id=? AND kind='dashboard_summary'${moneyOk ? '' : ' AND with_money=0'} ORDER BY id DESC LIMIT 1`, [scope.workspaceId, scope.projectId]);
}
