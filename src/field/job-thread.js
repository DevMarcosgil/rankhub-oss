// src/field/job-thread.js — round 12, track 2 (BQ-23): the job's Thread tab. One list, newest first, of everything said
// on the job: notes (Job Log kind 'note'), work-order updates (kind 'work_order'), every other Job Log line, and the
// comments on the job's photos. Log lines come from store.readJob's record.log as the job page already holds it (so the
// Job Log's own masking rules, money for roles without money.view and per-rep commission lines, apply unchanged); this
// module never reads field_log itself. Photo comments are read for this job only (trashed photos left out).
import { q } from '../db.js';
import { messagesForJob, preview, inboxHref, CHANNEL_LABELS, DIRECTION_LABELS } from './job-inbox.js'; // RX-w5-26: email and text messages on the job

const KIND_OF_LOG = { note: 'note', work_order: 'work_order' };
export const THREAD_LABELS = { note: 'Note', work_order: 'Work order', log: 'Job Log', photo_comment: 'Photo comment', email: 'Email', sms: 'Text' };
export const THREAD_FILTERS = { all: 'Everything', messages: 'Emails and texts', inbound: 'Received', outbound: 'Sent or drafted', sent: 'Sent only' };
const inboxAliases = new Map([['comms', 'messages'], ['received', 'inbound'], ['sent', 'outbound']]);
export function activityFilter(show, inbox) {
  const key = String(show ?? inboxAliases.get(inbox) ?? 'all');
  return Object.hasOwn(THREAD_FILTERS, key) ? key : 'all';
}
const MAX = 400;
const MESSAGE_PREVIEW = 400; // message text is customer supplied: shortened here, escaped when printed
const newestFirst = (a, b) => b.at - a.at || String(b.id).localeCompare(String(a.id), 'en', { numeric: true });
const SENT_STATUSES = new Set(['sent', 'delivered', 'read']);

function deliveryLabel(m) {
  if (m.direction === 'inbound') return DIRECTION_LABELS.inbound;
  if (m.status === 'draft') return 'Draft';
  if (m.status === 'queued') return 'Queued';
  if (m.status === 'sending') return 'Sending';
  if (m.status === 'failed') return 'Failed';
  return DIRECTION_LABELS.outbound;
}

export async function photoCommentsForJob(scope, jobId) {
  return q(`SELECT c.id, c.photo_id, c.author, c.body, c.created_at, p.stage FROM field_photo_comments c
      JOIN field_photos p ON p.id=c.photo_id AND p.workspace_id=c.workspace_id AND p.project_id=c.project_id
    WHERE c.workspace_id=? AND c.project_id=? AND p.job_id=? AND p.deleted_at IS NULL ORDER BY c.id DESC LIMIT ${MAX}`,
  [scope.workspaceId, scope.projectId, Number(jobId)]);
}
async function userNames(scope) {
  const rows = await q('SELECT id, name, email FROM users WHERE workspace_id=?', [scope.workspaceId]);
  return new Map(rows.map(r => [String(r.id), (r.name && String(r.name).trim()) || String(r.email || '').split('@')[0] || `User ${r.id}`]));
}
const ms = v => { const t = v instanceof Date ? v.getTime() : Date.parse(String(v ?? '').replace(' ', 'T')); return Number.isFinite(t) ? t : 0; };

// Pure: log lines + photo comments + email/text messages -> one list, newest first (ties: the later row first).
// messages (RX-w5-26): crm_messages rows of the job's conversations, read only; direction inbound = Received, outbound = Sent.
export function mergeThread(log = [], comments = [], { names = new Map(), mask = s => s, projectId = '', messages = [], jobId = '' } = {}) {
  const out = [];
  // A photo comment also writes a Job Log line ("Comment on photo <id>: ..."); the comment itself is the thread entry.
  const commented = new Set(comments.map(c => String(c.photo_id)));
  for (const l of log) {
    const dup = /^Comment on photo (\d+):/.exec(String(l.said ?? ''));
    if (dup && commented.has(dup[1])) continue;
    const type = KIND_OF_LOG[l.kind] || 'log';
    out.push({ type, label: THREAD_LABELS[type], id: `log-${l.id}`, at: ms(l.created_at), when_et: l.when_et || '', kind: l.kind, text: l.said ?? '', next_action: l.next_action || '', source: l.source || '' });
  }
  for (const c of comments) {
    const author = /^\d+$/.test(String(c.author)) ? (names.get(String(c.author)) || `User ${c.author}`) : String(c.author || 'Guest');
    out.push({ type: 'photo_comment', label: THREAD_LABELS.photo_comment, id: `pc-${c.id}`, at: ms(c.created_at), author, text: mask(c.body ?? ''), photo_id: Number(c.photo_id), photo_href: `/field/photo?project=${projectId}&id=${c.photo_id}` });
  }
  for (const m of messages) {
    const text = [m.subject, m.body].map(v => String(v ?? '').trim()).filter(Boolean).join(' — ');
    out.push({ type: m.channel === 'sms' ? 'sms' : 'email', label: CHANNEL_LABELS[m.channel] || THREAD_LABELS.email, id: `msg-${m.id}`, at: ms(m.created_at), author: m.contact_name || '', direction: m.direction, direction_label: deliveryLabel(m), status: m.status, text: mask(preview(text, MESSAGE_PREVIEW)), message_href: inboxHref(projectId, m.conversation_id, { job: jobId }) });
  }
  return out.sort(newestFirst).slice(0, MAX);
}

// The Thread for one job: record = store.readJob(...) after the page's masking; mask = the money mask for this login.
export async function threadForJob(scope, record, { mask, filter = 'all', canReadDrafts = false } = {}) {
  const jobId = record.job.id;
  const [comments, names, messages, drafts] = await Promise.all([
    photoCommentsForJob(scope, jobId), userNames(scope), messagesForJob(scope, jobId),
    canReadDrafts ? messagesForJob(scope, jobId, { draftsOnly: true }) : [],
  ]);
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const options = { names, mask: mask || (s => s), projectId: scope.projectId, jobId };
  const history = mergeThread(record.log || [], comments, { ...options, messages });
  const communications = mergeThread([], [], { ...options, messages: [...messages, ...drafts] });
  const views = {
    all: history, messages: communications, inbound: communications.filter(m => m.direction === 'inbound'),
    outbound: communications.filter(m => m.direction === 'outbound' && (m.status === 'draft' || SENT_STATUSES.has(m.status))),
    sent: communications.filter(m => m.direction === 'outbound' && SENT_STATUSES.has(m.status)),
  };
  const items = views[filter];
  for (const it of items) if (!it.when_et && it.at) { const p = Object.fromEntries(fmt.formatToParts(new Date(it.at)).map(x => [x.type, x.value])); it.when_et = `${p.year}-${p.month}-${p.day} ${p.hour === '24' ? '00' : p.hour}:${p.minute}`; }
  return { items, counts: history.reduce((a, i) => ({ ...a, [i.type]: (a[i.type] || 0) + 1 }), {}),
    filter_counts: Object.fromEntries(Object.entries(views).map(([key, list]) => [key, list.length])) };
}

// ---- r13-photos: translate action (CC #82) ----
// The job thread's photo comments and notes (Job Log kinds note / work_order; never commission lines or other log
// rows) with their saved Spanish/English translations, and the on-demand Translate action for one of them. Item ids
// use the Thread tab's own ids: 'pc-<comment id>' or 'log-<log id>'. Translation, caching, money masking and access
// are src/field/photo-ai-runs.js runCommentTranslate (a POST Run; GET never calls the model).
export async function translatableThread(scope, jobId, { moneyView = false } = {}) {
  const runs = await import('./photo-ai-runs.js');
  const team = await import('./team.js');
  const [comments, notes, names] = await Promise.all([photoCommentsForJob(scope, jobId), runs.jobNotes(scope, jobId, moneyView), userNames(scope)]);
  const [ct, nt] = await Promise.all([runs.translationsFor(scope, 'comment', comments.map(c => c.id), { moneyView }), runs.translationsFor(scope, 'note', notes.map(n => n.id), { moneyView })]);
  const mask = s => (moneyView ? String(s ?? '') : team.maskMoneyText(s));
  const items = [
    ...comments.map(c => ({ id: `pc-${c.id}`, type: 'photo_comment', label: THREAD_LABELS.photo_comment, at: ms(c.created_at), author: /^\d+$/.test(String(c.author)) ? (names.get(String(c.author)) || `User ${c.author}`) : String(c.author || 'Guest'), text: mask(c.body), photo_id: Number(c.photo_id), translations: ct.get(Number(c.id)) || {} })),
    ...notes.map(n => ({ id: `log-${n.id}`, type: 'note', label: THREAD_LABELS.note, at: ms(n.created_at), text: n.said, translations: nt.get(Number(n.id)) || {} })),
  ];
  // Live check 10/12: notes carried at: 0 (epoch) and sat after every comment, so the cap could drop recent notes.
  // Newest first, like the Thread tab, then the cap.
  return items.sort((a, b) => b.at - a.at).slice(0, 60);
}
export async function translateThreadItem(scope, { item, to } = {}) {
  const m = /^(pc|log)-(\d{1,18})$/.exec(String(item || ''));
  if (!m) { const e = new Error('Pick a comment or note to translate.'); e.crm = true; e.statusCode = 400; throw e; }
  const runs = await import('./photo-ai-runs.js');
  return runs.runCommentTranslate(scope, { source: m[1] === 'pc' ? 'comment' : 'note', id: m[2], to });
}
// ---- end r13-photos ----
