// Project activity is a live projection. Keep the underlying evidence in its
// owning store. Never infer a delivery from a draft or an AI's own summary.
import { config } from '../config.js';
import { q } from '../db.js';
import { employeeBudget } from '../ai/employee-budget.js';
import { usageReport } from '../ai/llm.js';
import { monthSpend } from '../plans.js';
import { spendSummary } from '../budgets.js';
import { fail } from '../crm/store.js';
import { validDay } from './ros-schedule-engine.js';

export const states = { confirmed: 'Confirmed', attention: 'Needs attention', waiting: 'Waiting', recorded: 'Recorded' };
const pageSize = 30;
const msgFields = 'm.id AS receipt_id, m.status AS message_status, m.provider_response = \'delivered\' AS delivered, m.conversation_id, m.channel';
const messageState = ref => `CASE
  WHEN ${ref} IS NOT NULL AND m.id IS NULL THEN 'attention'
  WHEN m.status IN ('failed','blocked','undelivered','discarded') THEN 'attention'
  WHEN m.status IN ('delivered','read') OR (m.status='sent' AND m.provider_response='delivered') THEN 'confirmed'
  WHEN m.id IS NULL AND t.status IN ('failed','blocked','held','dismissed','cancelled') THEN 'attention'
  ELSE 'waiting' END`;
const messageResult = r => {
  if (r.linked && !r.receipt_id) return 'Receipt mismatch · delivery unconfirmed';
  const status = r.message_status || r.status;
  if (r.state === 'confirmed') return 'Delivered';
  if (status === 'sent') return r.message_status ? 'Sent · delivery unconfirmed' : 'Send reported · no receipt';
  if (['draft', 'drafted'].includes(status)) return 'Draft only';
  return status;
};
const callState = `CASE WHEN t.status IN ('completed','transferred') THEN 'confirmed'
  WHEN t.status IN ('failed','no-answer','missed','busy','canceled') THEN 'attention' ELSE 'waiting' END`;
const ai = '/crm/ai-employee';
const suggestion = {
  from: `crm_ai_suggestions t LEFT JOIN crm_messages m ON m.id=t.draft_message_id
    AND m.workspace_id=t.workspace_id AND m.project_id=t.project_id
    AND m.conversation_id=t.conversation_id AND m.direction='outbound'`,
  fields: 't.status, t.draft_message_id IS NOT NULL AS linked, ' + msgFields, state: messageState('t.draft_message_id'), actor: 'Conversation AI', result: messageResult,
  href: r => r.conversation_id ? '/ros/messages?c=' + r.conversation_id : ai,
};

// Each SELECT is bounded before combining the results. Only these static SQL
// fragments are interpolated. Project IDs, dates and cursor values are bound.
const sources = {
  call: {
    label: 'Receptionist call', from: 'field_receptionist_calls t', fields: 't.status, t.opportunity_id',
    state: callState, actor: 'Receptionist', result: r => r.status + (r.opportunity_id ? ' · lead #' + r.opportunity_id : ''),
    href: () => '/field/ai-receptionist',
  },
  voice: {
    label: 'Voice AI call', from: 'crm_ai_calls t', fields: 't.status, t.direction',
    state: callState, actor: 'Voice AI', result: r => (r.direction === 'out' ? 'Outbound' : 'Inbound') + ' · ' + r.status,
    href: () => ai + '?tab=voice',
  },
  followup: { ...suggestion, label: 'AI follow-up', where: "t.kind='followup'" },
  reply: { ...suggestion, label: 'AI reply', where: "t.kind<>'followup'" },
  text: {
    label: 'Outbound text', actor: 'CRM', from: 'crm_messages t', fields: 't.status, t.status AS message_status, t.conversation_id',
    where: `t.direction='outbound' AND t.channel IN ('sms','mms')
      AND NOT EXISTS (SELECT 1 FROM crm_ai_suggestions s WHERE s.workspace_id=t.workspace_id AND s.project_id=t.project_id AND s.draft_message_id=t.id AND s.conversation_id=t.conversation_id)
      AND NOT EXISTS (SELECT 1 FROM crm_review_requests r JOIN crm_conversations c
        ON c.workspace_id=r.workspace_id AND c.project_id=r.project_id AND c.contact_id=r.contact_id AND c.channel=r.channel
        WHERE r.workspace_id=t.workspace_id AND r.project_id=t.project_id AND r.kind='review'
          AND r.last_message_id=t.id AND r.channel=t.channel AND c.id=t.conversation_id)`,
    state: `CASE WHEN t.status IN ('failed','blocked','undelivered','discarded') THEN 'attention'
      WHEN t.status IN ('delivered','read') OR (t.status='sent' AND t.provider_response='delivered') THEN 'confirmed' ELSE 'waiting' END`,
    result: messageResult, href: r => '/ros/messages?c=' + r.conversation_id,
  },
  review: {
    label: 'Review request', actor: 'Reputation', where: "t.kind='review'",
    // Only a receipt from the request recipient's outbound conversation can confirm delivery.
    from: `crm_review_requests t LEFT JOIN crm_messages m ON m.id=t.last_message_id
      AND m.channel=t.channel AND EXISTS (SELECT 1 FROM crm_conversations c WHERE c.workspace_id=t.workspace_id
        AND c.project_id=t.project_id AND c.contact_id=t.contact_id AND c.channel=t.channel AND c.id=m.conversation_id)
      AND m.workspace_id=t.workspace_id AND m.project_id=t.project_id AND m.direction='outbound'`,
    fields: 't.status, t.last_message_id IS NOT NULL AS linked, ' + msgFields, state: messageState('t.last_message_id'), result: messageResult,
    href: () => '/crm/reputation?tab=requests',
  },
  seo: {
    label: 'SEO verification', actor: 'Site checks', from: 'seo_verification_runs t', at: 't.checked_at', seo: true,
    fields: 't.plan_id, t.passed_count, t.failed_count',
    state: "IF(t.overall_status='pass' AND t.passed_count>0 AND t.failed_count=0,'confirmed','attention')",
    result: r => (r.plan_id ? 'Plan #' + r.plan_id + ' · ' : '') + r.passed_count + ' passed · ' + r.failed_count + ' failed',
    href: () => '/ros/grow',
  },
  fix: {
    label: 'SEO fix run', from: 'seo_fix_executions t JOIN projects p ON p.id=t.project_id', workspace: 'p.workspace_id', seo: true,
    fields: 't.mode, t.fix_plan_id, t.actions_succeeded, t.actions_total, t.triggered_by_type',
    actor: r => r.triggered_by_type === 'ai_agent' ? 'AI agent' : 'Team',
    state: `CASE WHEN t.actions_failed>0 OR t.actions_total=0 THEN 'attention'
      WHEN t.mode='verify' AND t.actions_succeeded=t.actions_total THEN 'confirmed'
      WHEN t.mode='apply' THEN 'waiting' ELSE 'recorded' END`,
    result: r => 'Plan #' + r.fix_plan_id + ' · ' + r.mode.replace('_',' ') + ' · ' + r.actions_succeeded + '/' + r.actions_total,
    href: () => '/ros/grow',
  },
  agent: {
    label: 'Agent run', actor: 'AI Employee', from: 'crm_ai_agent_runs t', fields: 't.status, t.agent_id',
    state: "IF(t.status='ok','recorded','attention')", result: r => 'Agent #' + r.agent_id + ' · ' + r.status, href: () => ai + '?tab=agents',
  },
  draft: {
    label: 'AI draft', actor: 'AI Employee', from: 'crm_ai_drafts t', fields: 't.kind, t.status',
    state: "IF(t.status='held','attention','recorded')", result: r => r.kind + ' · ' + r.status,
    href: () => ai + '?tab=studio',
  },
  response: {
    label: 'Review reply', actor: 'Reviews AI', from: 'crm_ai_review_drafts t', at: 't.drafted_at', fields: 't.held',
    state: "IF(t.held=1,'attention','waiting')", result: r => r.held ? 'Draft held' : 'Draft only',
    href: () => ai + '?tab=reviews',
  },
  photo: {
    label: 'Photo suggestions', actor: 'Photo AI', from: 'field_ai_proposals t',
    fields: 't.status, t.kind, t.job_id', state: "IF(t.status='proposed','waiting','recorded')",
    result: r => r.kind + ' · ' + r.status, href: r => '/ros/jobs/' + r.job_id,
  },
  translation: {
    label: 'Translation', actor: 'Field AI', from: 'field_ai_translations t', fields: 't.lang, t.source_kind',
    state: "'recorded'", result: r => r.source_kind + ' · ' + r.lang,
  },
  flow: {
    label: 'Workflow run', actor: 'Flows', from: 'va_flow_executions t', fields: 't.workflow_id, t.status, t.mode',
    state: "CASE WHEN t.status='failed' THEN 'attention' WHEN t.status IN ('queued','running','waiting_approval') THEN 'waiting' ELSE 'recorded' END",
    result: r => 'Flow #' + r.workflow_id + ' · ' + r.mode.replace('_',' ') + ' · ' + r.status.replace('_',' '),
    href: () => config.flows?.enabled ? '/flows' : null,
  },
  model: {
    label: 'Model call', actor: 'AI Employee', from: 'crm_ai_usage t', fields: 't.feature, t.provider, t.status',
    state: "IF(t.status='ok','recorded','attention')", result: r => r.feature + ' · ' + r.provider + ' · ' + r.status,
    href: () => ai + '?tab=plan',
  },
  brief: {
    label: 'Job brief', actor: 'Team', from: `ros_job_brief_revisions t JOIN field_jobs j ON j.id=t.job_id
      AND j.workspace_id=t.workspace_id AND j.project_id=t.project_id AND j.deleted_at IS NULL`,
    fields: 'j.job_code, t.action, t.job_id, t.revision', state: "'recorded'",
    result: r => r.job_code + ' · ' + ({ save: 'Saved', close: 'Closed', reopen: 'Reopened', checkin: 'Checked in' })[r.action] + ' · v' + r.revision,
    href: r => '/ros/jobs/' + r.job_id + '/brief',
  },
  record: {
    label: 'Work entry', from: 'va_work_log t', fields: 't.actor_label, t.summary_text',
    actor: r => r.actor_label, state: "'recorded'", result: r => r.summary_text,
  },
};

// Keep receipts small and impersonal. No message bodies, transcripts, phone numbers or provider payloads.
function evidence(kind, row) {
  if (['text','followup','reply','review'].includes(kind)) {
    if (row.linked && !row.receipt_id) return 'No matching outbound message for this request. Check the original conversation.';
    const id = kind === 'text' ? row.id : row.receipt_id;
    if (!id) return 'No delivery receipt. Only the request record is available.';
    const detail = row.state === 'confirmed' ? 'Delivery receipt' :
      row.state === 'attention' ? 'Delivery needs attention' : 'No delivery receipt';
    return 'Message #' + id + ' · ' + detail;
  }
  if (kind === 'call' || kind === 'voice') return 'Call status from call #' + row.id + '. A completed call alone does not prove a sale.';
  if (kind === 'seo') return 'Verification #' + row.id + ' requires a passing result, at least one passing check and no failures.';
  if (kind === 'fix') return 'Execution #' + row.id + '. Only a successful verification of all actions confirms a fix.';
  if (kind === 'brief') return 'Saved job brief revision #' + row.revision + '.';
  if (kind === 'model') return 'Model request #' + row.id + '. A response alone does not prove a customer action.';
  return sources[kind].label + ' #' + row.id + ' · saved status only.';
}

function filters(input, allowSeo) {
  const { kind = '', state = '', day = '', before = '', business = 'active' } = input;
  if (!['active','all'].includes(business) || ![kind, state, day, before].every(v => typeof v === 'string') ||
      (kind && (!Object.hasOwn(sources, kind) || (sources[kind].seo && !allowSeo))) ||
      (state && !Object.hasOwn(states, state)) || (day && !validDay(day))) fail(400, 'Check the work log filters.');
  const cursor = before && /^(\d{1,15})\.([a-z]+)\.(\d{1,20})$/.exec(before);
  if (before && (!cursor || !Object.hasOwn(sources, cursor[2]) || !Number.isFinite(new Date(Number(cursor[1])).getTime()))) {
    fail(400, 'Invalid work log page.');
  }
  return { kind, state, day, cursor, business };
}

async function fetchRows(scope, kind, source, { state, day, cursor, business }) {
  const at = source.at || 't.created_at';
  const conditions = [`${source.workspace || 't.workspace_id'}=?`];
  const params = [scope.workspaceId];
  if (business === 'all') {
    // Owner-only view, limited to current workspace projects. Workspace
    // records with no project exist in AI usage and the launch work log.
    const globalRows = kind === 'model' || kind === 'record' ? ' OR t.project_id IS NULL OR t.project_id=0' : '';
    conditions.push(`(t.project_id IN (SELECT id FROM projects WHERE workspace_id=?)${globalRows})`);
    params.push(scope.workspaceId);
  } else {
    conditions.push('t.project_id=?');
    params.push(scope.projectId);
  }
  if (source.where) conditions.push(source.where);
  if (day) {
    conditions.push(`${at}>=? AND ${at}<DATE_ADD(?, INTERVAL 1 DAY)`);
    params.push(day, day);
  }
  if (state) {
    conditions.push(`(${source.state})=?`);
    params.push(state);
  }
  // Stable tie-breaker across tables and rows, even for second-resolution timestamps.
  if (cursor) {
    const stamp = new Date(Number(cursor[1]));
    if (kind === cursor[2]) {
      conditions.push(`(${at}<? OR (${at}=? AND t.id<?))`);
      params.push(stamp, stamp, cursor[3]);
    } else {
      conditions.push(`${at}${kind > cursor[2] ? '<=' : '<'}?`);
      params.push(stamp);
    }
  }
  const rows = await q(`SELECT t.id, t.project_id, ${at} AS occurred, ${source.fields}, ${source.state} AS state
    FROM ${source.from} WHERE ${conditions.join(' AND ')}
    ORDER BY ${at} DESC, t.id DESC LIMIT ${pageSize + 1}`, params);
  return rows.map(r => {
    const link = r.project_id && source.href?.(r);
    return {
      key: kind + '.' + r.id, project_id: r.project_id, kind, label: source.label, state: r.state, at: r.occurred.toISOString(),
      actor: typeof source.actor === 'function' ? source.actor(r) : source.actor,
      ...(config.rosWorkLogEvidence ? { evidence: evidence(kind, r) } : {}),
      result: source.result(r), href: link ? link + (link.includes('?') ? '&' : '?') + 'project=' + r.project_id : null,
    };
  });
}

export async function workLog(scope, input, allowSeo) {
  const query = filters(input, allowSeo);
  const { kind, state, day, business } = query;
  const entries = Object.entries(sources).filter(([,s]) => !s.seo || allowSeo);
  const projects = business === 'all' ? await q('SELECT id, name FROM projects WHERE workspace_id=?', [scope.workspaceId]) : [];
  const names = new Map(projects.map(p => [Number(p.id), p.name]));
  const groups = await Promise.all(entries.filter(([name]) => !query.kind || name === query.kind)
    .map(([name, source]) => fetchRows(scope, name, source, query)));
  const all = groups.flat().sort((a,b) => b.at.localeCompare(a.at) || a.kind.localeCompare(b.kind));
  const rows = all.slice(0, pageSize);
  if (business === 'all') for (const row of rows) row.business = names.get(Number(row.project_id)) || 'Workspace';
  const base = new URLSearchParams({ project: String(scope.projectId), kind, state, day, business });
  const last = rows.at(-1);
  const next = all.length > pageSize ? '/ros/work-log?' + base + '&before=' + Date.parse(last.at) + '.' + last.key : null;
  const kinds = Object.fromEntries(entries.map(([name, s]) => [name, s.label]));
  const csv = '/ros/work-log?' + base + '&format=csv' + (input.before ? '&before=' + input.before : '');
  return { project_id: scope.projectId, business, kinds, kind, day, state, states, rows, next, csv };
}

export async function workspaceUsage(scope) {
  const [usage, reported, shared, pending] = await Promise.all([
    employeeBudget(scope.workspaceId), usageReport(scope), monthSpend(scope.workspaceId), spendSummary(scope.workspaceId),
  ]);
  return { ...usage, sharedMicro: Math.round((shared + pending.pendingUsd) * 1000000),
    calls: reported.calls, failed: reported.failed, features: reported.byFeature.map(r => ({
      feature: r.feature, calls: r.calls, micro: r.cost_micro,
    })) };
}

// Harness Wave 2 (HARNESS_WORKLOG): the Today "AI activity" panel projection — what the AI did,
// alongside what the business did. Reads only the scoped append-only harness_work_log; with the
// flag off it returns the honest empty panel and the routes that mount it do not exist.
export async function aiActivityPanel(scope, { limit = 20 } = {}) {
  const { worklogEnabled, listEntries, roleRollup, verifyChainStatus } = await import('../harness/worklog.js');
  const { monthStartUtc } = await import('../plans.js');
  if (!worklogEnabled()) return { entries: [], role_rollup: [], chain_ok: null, enabled: false };
  const entries = await listEntries(scope.workspaceId, { projectId: scope.projectId, limit });
  const role_rollup = await roleRollup(scope.workspaceId, monthStartUtc());
  // Checkpoint-anchored status, not the full verifyChain recompute: this panel
  // renders on the Today + Harness pages, where the full recompute over every
  // work-log row took 21–23 s and got the web process killed (2026-12-27 503).
  const chain = await verifyChainStatus(scope.workspaceId).catch(() => ({ ok: false }));
  return {
    enabled: true, chain_ok: chain.ok,
    entries: entries.map((e) => ({ created_at: e.created_at, tool: e.tool, state: e.state, summary: e.summary, role_id: e.role_id, role_label: e.role_id || 'no role', cost_usd: e.cost_usd })),
    role_rollup,
  };
}
