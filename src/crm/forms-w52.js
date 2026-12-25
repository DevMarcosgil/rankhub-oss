// src/crm/forms-w52.js - GHL parity W5.2: the database side of form analytics, form mail drafts, the consent audit and the submissions export.
// Extends the existing CRM forms (src/crm/store.js, src/crm/forms-w51.js); there is no second form system. Pure rules: src/crm/form-rules-w52.js.
//   - GHL-706: anonymous page events (view, start, step) from the public form, a funnel per form and per step
//   - GHLD-17: per-form notification addresses and the visitor auto-reply, kept as DRAFTS (nothing is sent until outbound sending is on)
//   - D-A4-081: which forms have no consent wording, and a bulk fix
//   - D-A4-079: CSV of submissions
import { q, one } from '../db.js';
import { assertManager, assertCustomerView } from './access-w15.js';
import { contactOwnSql } from '../field/job-access.js';
import { tx, fail, CrmError, owned, activity, formFields, validateFieldDefs, idOf } from './store.js';
import { parseSettings, effectiveFields } from './form-rules-w51.js';
import { eventOf, summarize, periodDays, hasConsent, consentQuestion, DEFAULT_CONSENT, mailDrafts, submissionsCsv, dayOf } from './form-rules-w52.js';

const DAY = 86400000;
const stepNumbersOf = (form) => { const nums = [...new Set(effectiveFields(formFields(form), form.settings).map((f) => Number(f.step) || 1))].sort((a, b) => a - b); return nums.length ? nums : [1]; };

// ---------- page events (GHL-706) ----------
// The form is public, so this takes only what eventOf allows and never fails the visitor. Returns true when an event was stored (or was a repeat).
export async function recordEvent(form, input, { serverSide = false } = {}) {
  const ev = eventOf(input, { serverSide });
  if (!ev || !form?.id) return false;
  if (ev.kind === 'step' && !stepNumbersOf(form).includes(ev.step)) return false; // a step the form does not have
  await q('DELETE FROM crm_form_events WHERE workspace_id=? AND created_at < ? LIMIT 200', [form.workspace_id, new Date(Date.now() - 400 * DAY)]);
  await q('INSERT IGNORE INTO crm_form_events (workspace_id, project_id, form_id, sid, kind, step) VALUES (?,?,?,?,?,?)', [form.workspace_id, form.project_id, form.id, ev.sid, ev.kind, ev.step]);
  return true;
}

// The funnel of one form over the last `days` days. Submissions are the real rows of crm_submissions (the truth); page events give the views.
export async function formStats(scope, form, days) {
  const since = new Date(Date.now() - days * DAY);
  const W = [form.id, scope.workspaceId, scope.projectId, since];
  const cnt = async (kind) => Number((await one(`SELECT COUNT(DISTINCT sid) AS n FROM crm_form_events WHERE form_id=? AND workspace_id=? AND project_id=? AND created_at >= ? AND kind=?`, [...W, kind])).n);
  const views = await cnt('view'); const starts = await cnt('start');
  const reach = await q(`SELECT step, COUNT(DISTINCT sid) AS n FROM crm_form_events WHERE form_id=? AND workspace_id=? AND project_id=? AND created_at >= ? AND kind='step' GROUP BY step`, W);
  const submissions = Number((await one('SELECT COUNT(*) AS n FROM crm_submissions WHERE form_id=? AND workspace_id=? AND project_id=? AND created_at >= ?', W)).n);
  // time to complete: page load to submit, for submissions that carry the page's id (submit events are recorded by the public route)
  const secs = await q(`SELECT TIMESTAMPDIFF(SECOND, v.created_at, s.created_at) AS secs FROM crm_form_events v JOIN crm_form_events s ON s.form_id=v.form_id AND s.sid=v.sid AND s.workspace_id=v.workspace_id AND s.kind='submit'
    WHERE v.form_id=? AND v.workspace_id=? AND v.project_id=? AND v.created_at >= ? AND v.kind='view' LIMIT 5000`, W);
  const stepReach = {}; for (const r of reach) stepReach[Number(r.step)] = Number(r.n);
  return { form_id: Number(form.id), title: form.title, form_type: form.form_type || 'form', days, ...summarize({ views, starts, submissions, stepReach, stepNumbers: stepNumbersOf(form), seconds: secs.map((r) => Number(r.secs)) }) };
}
export async function analytics(scope, input = {}) {
  const days = periodDays(input.days);
  const forms = input.form_id ? await q('SELECT * FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.form_id, 'Form'), scope.workspaceId, scope.projectId]) : await q('SELECT * FROM crm_forms WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
  const out = [];
  for (const f of forms) out.push(await formStats(scope, f, days));
  return { days, forms: out };
}
// The page records the submit event after capture succeeded; this is what lets "time to complete" be measured.
export const recordSubmit = (form, sid) => recordEvent(form, { sid, kind: 'submit' }, { serverSide: true });

// ---------- form mail drafts (GHLD-17) ----------
// Inside capture's transaction. Failure here must never lose a lead, so any error is swallowed (the submission is already stored).
export async function afterCapture(db, scope, form, { submissionId, name, email, answers }) {
  try {
    const settings = parseSettings(form.settings);
    const drafts = mailDrafts(settings, { formTitle: form.title, name, email, answers, fields: formFields(form) });
    for (const d of drafts) {
      await db.run('INSERT INTO crm_form_outbox (workspace_id, project_id, form_id, submission_id, kind, to_email, subject, body, status) VALUES (?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, form.id, submissionId, d.kind, d.to_email, d.subject, d.body, 'draft']);
    }
  } catch { /* the lead is already saved */ }
}
// Drafts hold visitors' addresses and answers, so they follow the submissions rules: customer view is required and a login limited to its own
// contacts sees only the drafts of submissions by those contacts.
export async function listOutbox(scope, input = {}) {
  await assertCustomerView(scope);
  const own = await contactOwnSql(scope, 'c');
  const args = [scope.workspaceId, scope.projectId]; let extra = '';
  if (input.form_id) { extra = ' AND o.form_id=?'; args.push(idOf(input.form_id, 'Form')); }
  return q(`SELECT o.id, o.form_id, o.submission_id, o.kind, o.to_email, o.subject, o.body, o.status, o.created_at, f.title
    FROM crm_form_outbox o JOIN crm_forms f ON f.id=o.form_id AND f.workspace_id=o.workspace_id
    JOIN crm_submissions s ON s.id=o.submission_id AND s.workspace_id=o.workspace_id
    JOIN crm_contacts c ON c.id=s.contact_id AND c.workspace_id=s.workspace_id
    WHERE o.workspace_id=? AND o.project_id=?${extra}${own.sql} ORDER BY o.id DESC LIMIT 100`, [...args, ...own.args]);
}

// ---------- consent audit (D-A4-081) ----------
export async function consentAudit(scope) {
  const rows = await q('SELECT id, title, form_type, active, fields FROM crm_forms WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
  const forms = rows.map((f) => ({ id: Number(f.id), title: f.title, form_type: f.form_type || 'form', active: !!f.active, has_consent: hasConsent(formFields(f)), questions: formFields(f).length }));
  return { forms, missing: forms.filter((f) => !f.has_consent).length, default_text: DEFAULT_CONSENT };
}
// Adds one required consent question (at the end, on the last step) to the chosen forms that have none. A form already worded, or full (30 questions), is skipped and reported.
export async function addConsent(scope, input) {
  await assertManager(scope, 'change consent wording');
  const list = (Array.isArray(input.form_ids) ? input.form_ids : String(input.form_ids ?? '').split(',')).map((x) => Number(String(x).trim())).filter((n) => Number.isSafeInteger(n) && n > 0);
  if (!list.length || list.length > 100) fail(400, 'Choose 1 to 100 forms');
  const text = String(input.text ?? '').trim();
  if (text.length > 120) fail(400, 'Consent wording is up to 120 characters');
  return tx(async (db) => {
    const updated = []; const skipped = [];
    for (const id of [...new Set(list)]) {
      const f = await owned(db, 'crm_forms', scope, id, 'Form');
      const fields = formFields(f);
      if (hasConsent(fields)) { skipped.push({ id: Number(f.id), title: f.title, reason: 'already has consent wording' }); continue; }
      if (fields.length >= 30) { skipped.push({ id: Number(f.id), title: f.title, reason: 'the form is at 30 questions' }); continue; }
      const last = Math.max(1, ...fields.map((x) => Number(x.step) || 1));
      const q1 = consentQuestion(text, fields.map((x) => x.key));
      let next;
      try { next = validateFieldDefs([...fields, { ...q1, ...(last > 1 ? { step: last } : {}) }]); } catch (e) { if (!(e instanceof CrmError)) throw e; skipped.push({ id: Number(f.id), title: f.title, reason: e.message }); continue; }
      await db.run('UPDATE crm_forms SET fields=? WHERE id=? AND workspace_id=? AND project_id=?', [JSON.stringify(next), f.id, scope.workspaceId, scope.projectId]);
      await activity(db, scope, 'form.updated', f.id, `${f.title}: consent wording added`);
      updated.push(Number(f.id));
    }
    return { updated, skipped };
  });
}

// ---------- submissions export (D-A4-079) ----------
// The filter is shared with the API (GHL-707): one form, one contact, a date range. Customer data, so it needs the same permission as the contacts export.
export async function submissionFilter(scope, input = {}) {
  const args = [scope.workspaceId, scope.projectId]; let where = '';
  if (input.form_id) { where += ' AND s.form_id=?'; args.push(idOf(input.form_id, 'Form')); }
  if (input.contact_id) { where += ' AND s.contact_id=?'; args.push(idOf(input.contact_id, 'Contact')); }
  if (input.form_type) { if (!['form', 'survey', 'quiz'].includes(input.form_type)) fail(400, 'Type must be form, survey or quiz'); where += ' AND f.form_type=?'; args.push(input.form_type); }
  const from = dayOf(input.from); const to = dayOf(input.to, true);
  if (from === undefined || to === undefined) fail(400, 'Dates must look like 2026-11-30');
  if (from) { where += ' AND s.created_at >= ?'; args.push(from); }
  if (to) { where += ' AND s.created_at <= ?'; args.push(to); }
  const own = await contactOwnSql(scope, 'c'); // W1.7 D-A1-129: a login limited to its own contacts sees only their submissions
  where += own.sql; args.push(...own.args);
  return { where, args };
}
export async function exportSubmissions(scope, input = {}) {
  await assertCustomerView(scope);
  const { where, args } = await submissionFilter(scope, input);
  const rows = await q(`SELECT s.created_at, s.answers, s.score, s.result_title, s.outcome, f.title, f.fields, c.name, c.email
    FROM crm_submissions s JOIN crm_forms f ON f.id=s.form_id AND f.workspace_id=s.workspace_id
    JOIN crm_contacts c ON c.id=s.contact_id AND c.workspace_id=s.workspace_id
    WHERE s.workspace_id=? AND s.project_id=?${where} ORDER BY s.id DESC LIMIT 5000`, args);
  const labels = {};
  for (const r of rows) for (const f of formFields(r)) if (!labels[f.key]) labels[f.key] = f.label;
  const csv = submissionsCsv(rows.map((r) => ({ ...r, answers: typeof r.answers === 'string' ? JSON.parse(r.answers) : r.answers || {} })), labels);
  return { filename: 'submissions.csv', csv, count: rows.length };
}
