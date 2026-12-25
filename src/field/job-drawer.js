// src/field/job-drawer.js — lane E (Roofr walk 2026-10-30, rows RX-w1-26..45, 54, 56): pure rules for the job page's
// header, notes, activity filter, file filter and "New" menu. No database. Labels and layout are our own.
import { jobTitle, isoDay } from './board-view.js';

// ---------- header: copy and directions (RX-w1-26) ----------
export function directionsLinks(address) {
  const a = String(address || '').trim();
  if (!a) return null;
  const e = encodeURIComponent(a);
  return { google: `https://www.google.com/maps/dir/?api=1&destination=${e}`, apple: `https://maps.apple.com/?daddr=${e}` };
}
export function copyItems(job) {
  const out = [];
  if (String(job.address || '').trim()) out.push({ key: 'address', label: 'Copy address', text: String(job.address).trim() });
  if (String(job.job_code || '').trim()) out.push({ key: 'job_id', label: 'Copy job ID', text: String(job.job_code).trim() });
  return out;
}
// The job page heading: name (when set) above the address (RX-w1-56).
export function headerOf(job) {
  const name = String(job.job_name || '').trim(); const address = String(job.address || '').trim();
  return { title: jobTitle(job), subtitle: name && address ? address : '' };
}
// A job name may be cleared; it is plain text up to 160 characters.
export function jobNameOf(v) {
  const s = String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (s.length > 160) return { error: 'A job name is 160 characters at most.' };
  return { value: s || null };
}
// Close date: an ISO day or blank; not a real calendar day is refused (RX-w1-29).
export function closeDateOf(v) {
  const s = String(v ?? '').trim();
  if (!s) return { value: null };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(`${s}T00:00:00Z`)) || new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) !== s) return { error: 'Close date must be a real day like 2026-11-15.' };
  return { value: s };
}

// ---------- job value suggestion from the proposals (RX-w1-30) ----------
// docs = documentsForJob rows. Signed beats sent / viewed beats draft; ties go to the newest.
const PROPOSAL_RANK = { signed: 5, accepted: 5, approved: 5, viewed: 3, sent: 3, in_review: 2, draft: 1 };
export function valueSuggestion(job, docs = []) {
  const props = docs.filter(d => d.kind === 'proposal' && Number(d.total_cents) > 0 && !['declined', 'expired', 'void', 'canceled'].includes(String(d.status)));
  if (!props.length) return null;
  const best = props.slice().sort((a, b) => (PROPOSAL_RANK[b.status] || 0) - (PROPOSAL_RANK[a.status] || 0) || Number(b.id) - Number(a.id))[0];
  const cents = Number(best.total_cents);
  if (job.price_cents != null && Number(job.price_cents) === cents) return null;
  return { source: 'proposal', document_id: Number(best.id), status: best.status, value_cents: cents, current_cents: job.price_cents == null ? null : Number(job.price_cents) };
}

// ---------- activity filter (RX-w1-42) ----------
export const LOG_GROUPS = Object.freeze({ updates: 'Job updates', tasks: 'Tasks', notes: 'Notes', messages: 'Emails and texts', contacts: 'Contacts' });
export function logGroupOf(kind) {
  const k = String(kind || '').toLowerCase();
  if (k === 'note') return 'notes';
  if (/^task/.test(k) || k === 'tasks_done') return 'tasks';
  if (/^(email|sms|message|text_message|call)/.test(k)) return 'messages';
  if (/^contact/.test(k)) return 'contacts';
  return 'updates';
}
export const logGroupsOf = v => [].concat(v || []).flatMap(x => String(x).split(',')).map(s => s.trim()).filter(g => Object.hasOwn(LOG_GROUPS, g));
export function filterLog(entries = [], groups = []) {
  const set = new Set(logGroupsOf(groups));
  return set.size ? entries.filter(e => set.has(logGroupOf(e.kind))) : entries;
}
export function logGroupCounts(entries = []) {
  const out = Object.fromEntries(Object.keys(LOG_GROUPS).map(g => [g, 0]));
  for (const e of entries) out[logGroupOf(e.kind)] += 1;
  return out;
}

// ---------- files tab: type filter + sort (RX-w1-40) ----------
export const FILE_TYPES = Object.freeze({ images: 'Images', pdfs: 'PDFs', documents: 'Documents', spreadsheets: 'Spreadsheets', presentations: 'Presentations', other: 'Other' });
export function fileTypeOf(f) {
  const mime = String(f.mime || '').toLowerCase(); const ext = (String(f.name || '').toLowerCase().match(/\.([a-z0-9]+)$/) || [])[1] || '';
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'tif', 'tiff'].includes(ext)) return 'images';
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdfs';
  if (/spreadsheet|excel|csv/.test(mime) || ['xls', 'xlsx', 'csv', 'ods'].includes(ext)) return 'spreadsheets';
  if (/presentation|powerpoint/.test(mime) || ['ppt', 'pptx', 'key', 'odp'].includes(ext)) return 'presentations';
  if (/word|document|text\/plain|rtf/.test(mime) || ['doc', 'docx', 'txt', 'rtf', 'odt', 'pages'].includes(ext)) return 'documents';
  return 'other';
}
export const FILE_SORTS = Object.freeze({ date_desc: 'Newest first', date_asc: 'Oldest first', size_desc: 'Largest first', size_asc: 'Smallest first', name_asc: 'Name, A to Z', name_desc: 'Name, Z to A' });
export function filterFiles(files = [], { type = '', q = '', sort = 'date_desc' } = {}) {
  const needle = String(q || '').trim().toLowerCase();
  const t = Object.hasOwn(FILE_TYPES, type) ? type : '';
  const out = files.filter(f => (!t || fileTypeOf(f) === t) && (!needle || String(f.name || '').toLowerCase().includes(needle)));
  const key = Object.hasOwn(FILE_SORTS, sort) ? sort : 'date_desc'; const [field, dir] = key.split('_'); const sign = dir === 'asc' ? 1 : -1;
  const val = f => field === 'size' ? Number(f.size_bytes || 0) : field === 'name' ? String(f.name || '').toLowerCase() : Date.parse(String(f.created_at instanceof Date ? f.created_at.toISOString() : f.created_at || '').replace(' ', 'T') + (typeof f.created_at === 'string' && !/[zZ+]/.test(f.created_at) ? 'Z' : '')) || 0;
  return out.slice().sort((a, b) => { const x = val(a); const y = val(b); const c = typeof x === 'string' ? x.localeCompare(y, 'en', { numeric: true }) : x - y; return sign * c || Number(b.id) - Number(a.id); });
}

// ---------- notes (RX-w1-54) ----------
export const NOTE_MAX = 5000;
const escHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
// Small markup: **bold**, *italic*, __underline__, [text](https://link), bare https links, @Name mentions. Everything
// else is plain text; HTML in the note is shown as text, never run.
export function noteToHtml(text, { mentionNames = [] } = {}) {
  let s = escHtml(String(text ?? '').slice(0, NOTE_MAX));
  const slots = [];
  const hold = h => { slots.push(h); return `\u0001${slots.length - 1}\u0002`; };
  s = s.replace(/\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]{1,500})\)/g, (_, t, u) => hold(`<a href="${u}" rel="noopener noreferrer" target="_blank">${t}</a>`));
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]{1,500})/g, (_, p, u) => `${p}${hold(`<a href="${u}" rel="noopener noreferrer" target="_blank">${u}</a>`)}`);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>').replace(/__([^_\n]+)__/g, '<u>$1</u>').replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  for (const name of [...mentionNames].sort((a, b) => b.length - a.length)) {
    const n = escHtml(name); if (n) s = s.split(`@${n}`).join(`<span class="mention">@${n}</span>`);
  }
  return s.replace(/\u0001(\d+)\u0002/g, (_, i) => slots[Number(i)]).replace(/\r?\n/g, '<br>');
}
export function noteCheck(text) {
  const s = String(text ?? '');
  if (!s.trim()) return { error: 'Write something first.' };
  if (s.length > NOTE_MAX) return { error: `A note is ${NOTE_MAX} characters at most (this one is ${s.length}).` };
  return { value: s };
}
// Names typed after @ that match a team member (longest first), for the mention notification.
export function mentionedUsers(text, members = []) {
  const t = String(text ?? '').toLowerCase();
  return members.filter(m => { const n = String(m.name || '').trim().toLowerCase(); return n && t.includes(`@${n}`); }).map(m => m.id);
}

// ---------- the "New" menu (RX-w1-44) ----------
// perms: jobs_edit, money_edit, documents_edit. Each item opens the tab (or page) where that thing is made.
export function jobNewMenu(projectId, jobId, perms = {}) {
  const tab = k => `/field/job?project=${projectId}&job=${jobId}&tab=${k}`;
  const items = [];
  if (perms.jobs_edit !== false) {
    items.push({ key: 'measure', label: 'Measurement', href: `/field/measure?project=${projectId}&job=${jobId}` });
    items.push({ key: 'proposal', label: 'Proposal', href: `/field/proposals?project=${projectId}&job=${jobId}` });
    items.push({ key: 'task', label: 'Task', href: `${tab('tasks')}#new-task` });
    items.push({ key: 'event', label: 'Event', href: tab('schedule') });
    items.push({ key: 'note', label: 'Internal note', href: tab('thread') });
    for (const m of perms.messages || []) items.push(m); // RX-w1-43: New email / New text (src/field/job-compose.js newMenuItems; text only when texting is set up)
    items.push({ key: 'photo', label: 'Photos', href: tab('photos') });
  }
  if (perms.documents_edit !== false) items.push({ key: 'file', label: 'Upload file', href: tab('documents') });
  if (perms.money_edit !== false && perms.jobs_edit !== false) {
    items.push({ key: 'invoice', label: 'Invoice', href: tab('estimates') });
    items.push({ key: 'order', label: 'Material order', href: `/field/order?project=${projectId}&job=${jobId}` });
    items.push({ key: 'work_order', label: 'Work order', href: `/field/work-orders?project=${projectId}&job=${jobId}` });
  }
  return items;
}

// ---------- calendar section of the job (RX-w1-34) ----------
// events: [{ date, time, title, href }]; split into upcoming (today and later, soonest first) and past (newest first).
export function splitEvents(events = [], today) {
  const key = e => `${e.date} ${e.time || '00:00'}`;
  return {
    upcoming: events.filter(e => e.date >= today).sort((a, b) => key(a).localeCompare(key(b))),
    past: events.filter(e => e.date < today).sort((a, b) => key(b).localeCompare(key(a))),
  };
}
// The hand-off to the calendar page with a draft linked to the job (RX-w1-34).
export const findTimeHref = (projectId, jobId, date = '') => `/field/calendar?project=${projectId}&view=week&job=${jobId}${date ? `&date=${date}` : ''}#new-event`;

// ---------- measurement summary across the job's reports (RX-w1-35) ----------
// reports: [{ status: draft|final, squares, area_sqft, flat_sqft, pitched_sqft, pitch }]; canceled reports are not counted.
export function measurementSummary(reports = []) {
  const live = reports.filter(r => String(r.status) !== 'canceled');
  const num = v => (v == null || v === '' || !Number.isFinite(Number(v)) ? 0 : Number(v));
  const finals = live.filter(r => String(r.status) === 'final');
  const use = finals.length ? finals : live;
  const pitchCount = new Map();
  for (const r of use) if (r.pitch) pitchCount.set(String(r.pitch), (pitchCount.get(String(r.pitch)) || 0) + 1);
  const predominant = [...pitchCount.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'en', { numeric: true }))[0]?.[0] || null;
  // Reports of one roof overlap, so the summary adds up the latest final report only; with no final it says so.
  const latest = use.slice().sort((a, b) => Number(b.id || 0) - Number(a.id || 0))[0] || null;
  return {
    total_reports: live.length, final_reports: finals.length, draft_reports: live.length - finals.length, canceled_reports: reports.length - live.length,
    squares: latest ? Math.round(num(latest.squares) * 10) / 10 : 0, flat_sqft: latest ? Math.round(num(latest.flat_sqft)) : 0, pitched_sqft: latest ? Math.round(num(latest.pitched_sqft)) : 0,
    predominant_pitch: predominant, based_on: latest ? (String(latest.status) === 'final' ? 'latest final report' : 'latest draft (not final)') : 'no reports',
  };
}

// ---------- job costing: projected from the signed proposals (RX-w1-39) ----------
export function projectedFromProposals(docs = []) {
  const signed = docs.filter(d => d.kind === 'proposal' && ['signed', 'accepted', 'approved'].includes(String(d.status)));
  const total = signed.reduce((a, d) => a + Number(d.total_cents || 0), 0);
  return { proposals: signed.length, projected_cents: total, ids: signed.map(d => Number(d.id)) };
}
export function projectedVsActual({ projected_cents = 0, actual_cents = 0 } = {}) {
  const diff = Number(projected_cents) - Number(actual_cents);
  return { projected_cents: Number(projected_cents), actual_cents: Number(actual_cents), left_cents: diff, over: diff < 0, pct_used: projected_cents ? Math.round((Number(actual_cents) / Number(projected_cents)) * 1000) / 10 : null };
}
export { isoDay };
