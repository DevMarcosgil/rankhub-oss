// W5.2: pure rules for form analytics, notifications, the consent audit and the submissions export (no database, no imports).
// src/crm/forms-w52.js is the database side.

export const EVENT_KINDS = ['view', 'start', 'step'];
export const MAX_NOTIFY = 5;
const SID = /^[a-f0-9]{32}$/;
const EMAIL = /^[^\s@,;<>]{1,64}@[^\s@,;<>]{1,190}\.[^\s@,;<>]{2,24}$/;

// One anonymous page event from the public form: a random per-page-load id, what happened and (for a step) the step number.
// Anything else is refused (null). No name, email, answer or address is ever part of an event.
// serverSide: true is passed only by the server itself after a stored submission, and is the only way a 'submit' event is accepted.
export function eventOf(input, { serverSide = false } = {}) {
  if (!input || typeof input !== 'object') return null;
  const sid = String(input.sid ?? '');
  const kind = String(input.kind ?? '');
  if (!SID.test(sid) || !(EVENT_KINDS.includes(kind) || (serverSide && kind === 'submit'))) return null;
  let step = 0;
  if (kind === 'step') {
    step = Number(input.step);
    if (!Number.isInteger(step) || step < 1 || step > 30) return null;
  }
  return { sid, kind, step };
}

// The funnel of one form over a period.
//   views, starts: distinct page loads / first interactions; submissions: real submissions (crm_submissions) in the period
//   stepReach: { stepNumber: distinct page loads that reached it }; stepNumbers: the step numbers the form has; seconds: seconds from page load to submit
export function summarize({ views = 0, starts = 0, submissions = 0, stepReach = {}, stepNumbers = [], seconds = [] } = {}) {
  const pct = (a, b) => (b > 0 ? Math.round((a / b) * 1000) / 10 : null);
  const nums = [...new Set(stepNumbers.map(Number))].sort((a, b) => a - b);
  let prev = views;
  const steps = nums.map((n, i) => {
    const reached = i === 0 ? views : Math.min(Number(stepReach[n] || 0), prev); // the first step is the page itself; a later step cannot beat the one before it
    const row = { step: n, reached, pct_of_views: pct(reached, views), dropped: Math.max(prev - reached, 0), drop_pct: pct(Math.max(prev - reached, 0), prev) };
    prev = reached;
    return row;
  });
  const secs = seconds.filter((s) => Number.isFinite(s) && s >= 0 && s <= 86400);
  const avg = secs.length ? Math.round(secs.reduce((a, b) => a + b, 0) / secs.length) : null;
  const sorted = [...secs].sort((a, b) => a - b);
  const median = sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
  return { views, starts, submissions, start_rate: pct(starts, views), completion_rate: pct(submissions, views), finish_rate: pct(submissions, starts), avg_seconds: avg, median_seconds: median, steps };
}

export function periodDays(v, fallback = 30) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 365 ? n : fallback;
}

// ---------- consent audit ----------
const CONSENT_WORDS = /\b(consent|agree|agreement|terms|privacy|opt[\s-]?in|permission|contact me|text me|email me|sms)\b/i;
// A form has consent wording when it has a consent question, or a tick box whose label talks about consent, terms or contact permission.
export function hasConsent(fields) {
  return (fields || []).some((f) => f && (f.type === 'consent' || (f.type === 'checkbox' && CONSENT_WORDS.test(String(f.label || '')))));
}
export const DEFAULT_CONSENT = 'I agree to be contacted about my request by email, phone or text. Message and data rates may apply.';
export function consentQuestion(text, takenKeys) {
  const taken = new Set(takenKeys || []);
  let key = 'consent'; let i = 2;
  while (taken.has(key)) key = `consent_${i++}`;
  const label = String(text ?? '').trim().slice(0, 120) || DEFAULT_CONSENT.slice(0, 120);
  return { key, label, type: 'consent', required: true };
}

// ---------- notifications and the auto-responder ----------
export function parseNotifyList(input, fail) {
  let list = input;
  if (typeof list === 'string') list = list.split(/[\s,;]+/);
  if (list == null) return [];
  if (!Array.isArray(list)) fail(400, 'Notification emails must be a list of addresses');
  const out = [];
  for (const raw of list) {
    const e = String(raw ?? '').trim().toLowerCase();
    if (!e) continue;
    if (!EMAIL.test(e)) fail(400, `"${e.slice(0, 60)}" is not an email address`);
    if (!out.includes(e)) out.push(e);
  }
  if (out.length > MAX_NOTIFY) fail(400, `Use up to ${MAX_NOTIFY} notification addresses`);
  return out;
}
// {{name}}, {{email}}, {{form}} only; anything else stays as typed. The result is plain text (never HTML) and is a draft until sending is switched on.
export function fillTemplate(text, vars) {
  return String(text ?? '').replace(/\{\{\s*(name|email|form)\s*\}\}/g, (_, k) => String(vars?.[k] ?? '').slice(0, 200));
}
const one = (s) => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();
// The drafts one submission produces: a notice to each address the owner listed, and a reply to the visitor when the auto-responder is on.
export function mailDrafts(settings, { formTitle, name, email, answers = {}, fields = [] }) {
  const out = [];
  const notify = Array.isArray(settings?.notify_emails) ? settings.notify_emails : [];
  if (notify.length) {
    const lines = fields.filter((f) => answers[f.key] !== undefined && f.type !== 'hidden').slice(0, 30)
      .map((f) => `${f.label}: ${Array.isArray(answers[f.key]) ? answers[f.key].join(', ') : typeof answers[f.key] === 'object' ? Object.values(answers[f.key]).join(', ') : String(answers[f.key])}`.slice(0, 400));
    const body = [`New submission on "${one(formTitle)}"`, `Name: ${one(name)}`, `Email: ${one(email)}`, ...lines].join('\n');
    for (const to of notify) out.push({ kind: 'notify', to_email: to, subject: `New submission: ${one(formTitle)}`.slice(0, 200), body });
  }
  if (settings?.autoreply_on && email) {
    const vars = { name: one(name), email: one(email), form: one(formTitle) };
    out.push({ kind: 'autoreply', to_email: String(email).toLowerCase(), subject: one(fillTemplate(settings.autoreply_subject || 'We got your message', vars)).slice(0, 200), body: fillTemplate(settings.autoreply_body || 'Hi {{name}}, thanks for reaching out. We received your submission and will be in touch soon.', vars).slice(0, 4000) });
  }
  return out;
}

// ---------- submissions export ----------
// A spreadsheet treats a cell that starts with = + - @ as a formula; the same guard the contacts export uses.
export const csvGuard = (v) => { const s = String(v ?? ''); return /^[=+\-@\t\r]/.test(s) ? `'${s}` : s; };
export const csvCell = (v) => { const s = csvGuard(v); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const flat = (v) => (v == null ? '' : Array.isArray(v) ? v.join('; ') : typeof v === 'object' ? Object.entries(v).map(([k, x]) => `${k}: ${x}`).join('; ') : String(v));
// rows: [{ created_at, title, name, email, score, result_title, outcome, answers }]; one column per question key seen, in first-seen order.
export function submissionsCsv(rows, labels = {}) {
  const keys = [];
  for (const r of rows) for (const k of Object.keys(r.answers || {})) if (!keys.includes(k)) keys.push(k);
  const head = ['submitted_at', 'form', 'name', 'email', 'score', 'result', 'outcome', ...keys.map((k) => labels[k] || k)];
  const lines = rows.map((r) => [r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at, r.title, r.name, r.email, r.score ?? '', r.result_title ?? '', r.outcome ?? '', ...keys.map((k) => flat(r.answers?.[k]))].map(csvCell).join(','));
  return [head.map(csvCell).join(','), ...lines].join('\r\n');
}

// A date filter value: YYYY-MM-DD or an ISO time. null when blank; undefined when bad.
export function dayOf(v, endOfDay = false) {
  if (v == null || String(v).trim() === '') return null;
  const s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) { const d = new Date(`${s}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`); return Number.isNaN(d.getTime()) ? undefined : d; }
  if (/^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:?\d{2})?$/.test(s)) { const d = new Date(s); return Number.isNaN(d.getTime()) ? undefined : d; }
  const n = Number(s);
  if (Number.isFinite(n) && n > 1e9) { const d = new Date(n < 1e12 ? n * 1000 : n); return Number.isNaN(d.getTime()) ? undefined : d; } // a Unix time in seconds or milliseconds
  return undefined;
}
