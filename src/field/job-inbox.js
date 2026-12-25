// src/field/job-inbox.js — Roofr L5 RX-w1-55 (Inbox panel on the job page) and RX-w5-26 (email and text messages in the job thread).
// Read only. A job's conversations are the ones of its contacts: the job's primary customer plus the extra job contacts,
// resolved by the same helper the CRM inbox job filter uses (src/crm/inbox-job-filter.js jobContactIds: workspace and project
// scoped, nothing for a job this login may not see). The All / Emails / Texts tabs are the same channel map (KIND_CHANNELS).
// Visibility is the CRM inbox's: a login limited to "my contacts and deals only" (crm.assigned_only) reaches only the
// conversations of its own contacts (contactOwnSql). Every query carries workspace_id AND project_id. Nothing is sent from here:
// the panel links to the conversation in the CRM inbox, which owns the composer. Message text is customer supplied: callers
// print it escaped (EJS <%= %>); this module only shortens it. No message text is ever put in a URL.
import { q } from '../db.js';
import { KIND_CHANNELS, cleanKind, jobContactIds } from '../crm/inbox-job-filter.js';
import { contactOwnSql } from './job-access.js';

export const INBOX_TABS = [['', 'All'], ['emails', 'Emails'], ['texts', 'Texts']];
export const CHANNEL_LABELS = { email: 'Email', sms: 'Text' };
export const DIRECTION_LABELS = { inbound: 'Received', outbound: 'Sent' };
const ALL_CHANNELS = [...new Set(Object.values(KIND_CHANNELS).flat())];
const PREVIEW_MAX = 160;
const MESSAGE_MAX = 200;
const CONVERSATION_MAX = 100;
// Outbound rows that never left (drafts, blocked, discarded) and internal notes are not part of the conversation history.
const HIDDEN_STATUSES = ['draft', 'blocked', 'discarded'];

// One line, at most n characters, "..." when cut. Pure.
export function preview(text, n = PREVIEW_MAX) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, Math.max(0, n - 1)).trimEnd()}…` : s;
}
// The channels a tab shows: '' (All) is both.
export function tabChannels(kind) { const k = cleanKind(kind); return k ? KIND_CHANNELS[k] : ALL_CHANNELS; }
const ph = (list) => list.map(() => '?').join(',');

// Where a row opens in the CRM inbox (the composer lives there). No text in the URL, ids only.
export function inboxHref(projectId, conversationId, { job = '', kind = '' } = {}) {
  const p = { project: String(projectId), c: String(conversationId) };
  if (job) p.job = String(job);
  const k = cleanKind(kind); if (k) p.kind = k;
  return `/crm/conversations?${new URLSearchParams(p)}`;
}

// "YYYY-MM-DD HH:MM" in Eastern time, as the job thread shows it ('' for no date). Pure.
const ET = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
export function whenEt(v) {
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v ?? '').replace(' ', 'T'));
  if (!Number.isFinite(t)) return '';
  const p = Object.fromEntries(ET.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
}

// The contact ids and the ownership clause for one job, or null when this login may not see the job.
async function reach(scope, jobId) {
  const ids = await jobContactIds(scope, jobId);
  if (!ids) return null;
  const mine = await contactOwnSql(scope, 'c');
  return { ids, mine };
}

// The panel: counts for the three tabs and the conversations of the picked tab, newest first.
// scope: { workspaceId, projectId, userId }. Returns { visible, tab, counts, rows }; visible=false when the job is not this login's.
export async function panelForJob(scope, jobId, { kind = '' } = {}) {
  const tab = cleanKind(kind);
  const empty = { visible: true, tab, counts: { all: 0, emails: 0, texts: 0 }, rows: [] };
  const r = await reach(scope, jobId);
  if (!r) return { ...empty, visible: false };
  if (!r.ids.length) return empty;
  const base = `v.workspace_id=? AND v.project_id=? AND v.deleted_at IS NULL AND v.contact_id IN (${ph(r.ids)}) AND v.channel IN (${ph(ALL_CHANNELS)})${r.mine.sql}`;
  const baseArgs = [scope.workspaceId, scope.projectId, ...r.ids, ...ALL_CHANNELS, ...r.mine.args];
  const counted = await q(`SELECT v.channel, COUNT(*) AS n FROM crm_conversations v JOIN crm_contacts c ON c.id=v.contact_id AND c.workspace_id=v.workspace_id AND c.project_id=v.project_id WHERE ${base} GROUP BY v.channel`, baseArgs);
  const by = Object.fromEntries(counted.map((x) => [x.channel, Number(x.n)]));
  const counts = { all: 0, emails: 0, texts: 0 };
  for (const [name, chans] of Object.entries(KIND_CHANNELS)) counts[name] = chans.reduce((a, ch) => a + (by[ch] || 0), 0);
  counts.all = ALL_CHANNELS.reduce((a, ch) => a + (by[ch] || 0), 0);
  const chans = tabChannels(tab);
  const rows = await q(`SELECT v.id, v.channel, v.status, v.last_preview, v.last_message_at, c.name AS contact_name, lm.direction AS last_direction,
      (SELECT COUNT(*) FROM crm_messages mm WHERE mm.workspace_id=v.workspace_id AND mm.project_id=v.project_id AND mm.conversation_id=v.id AND mm.direction IN ('inbound','outbound') AND mm.status NOT IN (${ph(HIDDEN_STATUSES)})) AS message_count
    FROM crm_conversations v JOIN crm_contacts c ON c.id=v.contact_id AND c.workspace_id=v.workspace_id AND c.project_id=v.project_id
    LEFT JOIN crm_messages lm ON lm.id=v.last_message_id AND lm.workspace_id=v.workspace_id AND lm.project_id=v.project_id
    WHERE v.workspace_id=? AND v.project_id=? AND v.deleted_at IS NULL AND v.contact_id IN (${ph(r.ids)}) AND v.channel IN (${ph(chans)})${r.mine.sql}
    ORDER BY COALESCE(v.last_message_at, v.created_at) DESC, v.id DESC LIMIT ${CONVERSATION_MAX}`,
  [...HIDDEN_STATUSES, scope.workspaceId, scope.projectId, ...r.ids, ...chans, ...r.mine.args]);
  return {
    visible: true, tab, counts,
    rows: rows.map((x) => ({
      id: Number(x.id), channel: x.channel, channel_label: CHANNEL_LABELS[x.channel] || x.channel, status: x.status,
      contact_name: x.contact_name || '', direction: x.last_direction || '', direction_label: DIRECTION_LABELS[x.last_direction] || '',
      preview: preview(x.last_preview), when_et: whenEt(x.last_message_at), message_count: Number(x.message_count || 0),
      href: inboxHref(scope.projectId, x.id, { job: jobId, kind: tab }),
    })),
  };
}

// Email and text messages on the job's conversations, newest first, for the job thread (src/field/job-thread.js mergeThread).
// [] for a job this login may not see or whose contacts the login may not reach. Drafts, blocked and discarded rows and internal
// notes are left out. The explicit communications filter can request only outbound drafts for the same visible contacts.
export async function messagesForJob(scope, jobId, { kind = '', limit = MESSAGE_MAX, draftsOnly = false } = {}) {
  const r = await reach(scope, jobId);
  if (!r || !r.ids.length) return [];
  const chans = tabChannels(kind);
  const statuses = draftsOnly ? ['draft'] : HIDDEN_STATUSES;
  const history = draftsOnly ? "m.direction='outbound' AND m.status IN (?)" : "m.direction IN ('inbound','outbound') AND m.status NOT IN (?)";
  const rows = await q(`SELECT m.id, m.conversation_id, m.channel, m.direction, m.subject, m.body, m.status, m.created_at, c.name AS contact_name
    FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id AND v.project_id=m.project_id
    JOIN crm_contacts c ON c.id=v.contact_id AND c.workspace_id=v.workspace_id AND c.project_id=v.project_id
    WHERE m.workspace_id=? AND m.project_id=? AND v.deleted_at IS NULL AND v.contact_id IN (${ph(r.ids)}) AND m.channel IN (${ph(chans)})
      AND ${history}${r.mine.sql}
    ORDER BY m.id DESC LIMIT ${Math.min(Math.max(Number(limit) || MESSAGE_MAX, 1), 500)}`,
  [scope.workspaceId, scope.projectId, ...r.ids, ...chans, statuses, ...r.mine.args]);
  return rows;
}
