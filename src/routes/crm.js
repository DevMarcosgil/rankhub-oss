// CRM routes that do not fit the generic tool page: the public lead form and the guarded CSV export.
// Tool pages themselves live in src/tools/crm.js.
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { formLoaderJs, FORM_TOKEN_RE } from '../crm/form-embed.js';
import { recordFormLead } from '../sites/leads.js';
import { capture, publicForm, formFields, rulesOf, bucketsOf, exportContacts, contactCsvChunks, CONTACT_EXPORT_STATUSES } from '../crm/store.js';
import { scheduleFollowup } from '../crm/followups.js';
import { consumeRateLimit, wantsJson, can } from '../security.js';
import { ownedProject } from '../connections.js';
import { loaForPort } from '../crm/phone/loa.js'; // Batch T GHL-773: port-in letter of authorization PDF
import { formBrand } from '../crm/brand-boards.js'; // W1.6 D-A1-157
import { one as dbOne } from '../db.js';
import { exportCompaniesCsv, readCompanyList, FILTER_KEYS as COMPANY_FILTER_KEYS } from '../crm/companies-w13.js'; // W1.3 F-060
import { errorReport as importErrorReport } from '../crm/import-w14.js'; // W1.4 D-A1-058
import { mailPackCsv } from '../crm/mail-campaign.js'; // KW Wave 3 F9
import { readDealFile } from '../crm/deal-extras-w13.js'; // W1.3 D-A1-076
import { readFieldFile, attachFieldFile, removeFieldFile, downloadHeaders as fieldFileHeaders } from '../crm/field-files-w15.js'; // W1.5 D-A1-005
import { exportRecordsCsv, FILTER_KEYS as recordFilterKeys } from '../crm/records-w15.js'; // W1.5 D-A1-025
import { exportDeals } from '../crm/deal-export.js'; // W1.3 D-A1-074: the deal list as CSV
import { readPhoto } from '../crm/contact-config.js'; // W1.1: contact profile picture
import { peekContact } from '../crm/contacts-extra.js'; // W1.1: the quick-view panel
import { listForView } from '../crm/contact-profile.js'; // lane F
import { exportCsv, exportExcelXml } from '../crm/contact-rules.js';
import { exportPicked, PICK_COLUMNS } from '../crm/contact-export-pick.js'; // GHL parity W4.7 D-A3-097 (flag CRM_CONTACT_EXPORT_PICK)
import * as bulkRunsW47 from '../crm/bulk-runs.js'; // GHL parity W4.7 D-A3-093 (flag CRM_BULK_RUN_LOG)
import { toCsv } from '../util/csv.js';
import { readDocument } from '../crm/payments.js'; // r11-crm BQ-04
import { invoicePayUrl } from '../crm/invoice-pay-box.js';
import { documentPdf, pdfFilename } from '../crm/invoice-pdf.js'; // r11-crm BQ-04
import { documentBrand } from '../crm/doc-brand.js'; // branded documents: company header like our bids
import { can as fieldCan } from '../field/team.js'; // r11-crm BQ-04: money.view gate, as on the Payments page
import { intakeHidden } from '../pm/requests.js'; // realty field RF2: the request form's unit rides in a hidden question
import { availability, effectiveFields, parseSettings, OTHER_PREFIX, THEMES } from '../crm/form-rules-w51.js'; // W5.1
import { loadDraft, prefillFromToken, saveDraft, stickyLookup, stickyCookie } from '../crm/forms-w51.js'; // W5.1
import { recordEvent, recordSubmit, exportSubmissions } from '../crm/forms-w52.js'; // W5.2
import { assertCustomerView } from '../crm/access-w15.js';
import { config } from '../config.js';

function answersFromForm(form, body) {
  if (body.answers && typeof body.answers === 'object') return body.answers;
  const out = {};
  const other = (raw, key) => (raw === '__other__' ? `${OTHER_PREFIX}${String(body[`q_${key}_other`] ?? '').trim().slice(0, 120)}` : String(raw));
  for (const f of formFields(form)) {
    if (f.type === 'calculation') continue; // worked out by the server, never taken from the page
    const raw = body[`q_${f.key}`];
    if (f.type === 'checkbox' || f.type === 'consent') { if (raw !== undefined) out[f.key] = raw === 'on' || raw === 'true' || raw === '1' || raw === true; else if (f.required) out[f.key] = false; continue; }
    if (f.type === 'address') {
      const a = Object.fromEntries(['street', 'city', 'state', 'zip'].map((k) => [k, String(body[`q_${f.key}__${k}`] ?? '').trim()]));
      if (Object.values(a).some(Boolean)) out[f.key] = a;
      continue;
    }
    if (f.type === 'multiselect') {
      const list = [].concat(raw === undefined ? [] : raw).map((x) => other(x, f.key)).filter((x) => x !== OTHER_PREFIX);
      if (list.length) out[f.key] = list;
      continue;
    }
    if (raw === undefined || raw === '') continue;
    if ((f.type === 'select' || f.type === 'radio') && !Array.isArray(raw)) { const v = other(raw, f.key); if (v !== OTHER_PREFIX) out[f.key] = v; continue; }
    out[f.key] = f.type === 'number' || f.type === 'rating' ? Number(raw) : String(raw);
  }
  return out;
}

// Hidden questions: the form's default, or a value the linking page puts in the address (?campaign=spring). Plain text only.
async function hiddenFor(form, query = {}) {
  const out = await intakeHidden(form, query);
  for (const f of formFields(form)) {
    if (f.type !== 'hidden') continue;
    const v = query?.[f.key];
    out[f.key] = typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : (f.default || '');
  }
  return out;
}

export default async function crmRoutes(app) {
  const render = async (reply, form, extra = {}) => reply.view('public/crm-form.ejs', {
    title: form?.title || 'Form unavailable', form, fields: form ? effectiveFields(formFields(form), form.settings) : [], logic: form ? rulesOf(form) : [], result: null, requestKey: crypto.randomUUID(), error: null, received: false, values: {}, hidden: {},
    settings: form ? parseSettings(form.settings) : {}, themes: THEMES, closed: null, disqualified: null, answerValues: {}, resumeToken: '', resumeStep: 0, prefilled: false,
    brand: form ? await formBrand(form.workspace_id, form.project_id).catch(() => null) : null, // W1.6 D-A1-157: the default brand board styles forms, surveys and quizzes
    ...extra,
    customerDoc: Boolean(extra.embed), // embedded on another site: no RankHub sign-in / create-account header or footer
  }, { layout: 'layout-public.ejs' });

  // W1.6 S-302: the builder's preview. A signed-in person opens any form or quiz of THEIR project (paused ones too) exactly as a visitor sees it, with the
  // brand board applied; the form posts nowhere and the score is worked out in the page, so nothing is saved, counted or sent.
  app.get('/crm/forms/preview/:id', { config: { permission: 'read' } }, async (req, reply) => {
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    const id = Number(req.params.id);
    const form = project && Number.isSafeInteger(id) ? await dbOne('SELECT * FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=?', [id, req.auth.workspace.id, project.id]).catch(() => null) : null;
    if (!form) { reply.code(404); return wantsJson(req) ? { error: 'Form not found' } : render(reply, null); }
    if (wantsJson(req)) return { preview: true, title: form.title, form_type: form.form_type || 'form', fields: formFields(form), logic: rulesOf(form), result_buckets: bucketsOf(form) };
    return render(reply, form, { preview: true, hidden: {}, buckets: bucketsOf(form), mobilePreview: req.query.mobile === '1' });
  });

  // The settings a visitor's page may know about. Never the result map or category definitions of a quiz.
  const publicSettings = (form) => { const st = parseSettings(form.settings); return { theme: st.theme || 'default', progress_bar: Boolean(st.progress_bar), one_per_slide: Boolean(st.one_per_slide), save_progress: Boolean(st.save_progress), sticky_contact: Boolean(st.sticky_contact), capture_timezone: Boolean(st.capture_timezone) }; };
  // Who is this visitor? A signed prefill link (?k=) for this very form, else the cookie a previous submission of a sticky form set. Never an id or email in the address.
  async function knownVisitor(form, req) {
    if (!parseSettings(form.settings).sticky_contact) return null;
    if (typeof req.query.k === 'string') { const c = await prefillFromToken(form, req.query.k); if (c) return c; }
    return stickyLookup(form, req.cookies?.[stickyCookie(form)]);
  }

  app.get('/f/:token', async (req, reply) => {
    const form = await publicForm(req.params.token);
    if (!form) { reply.code(404); return wantsJson(req) ? { error: 'Form is unavailable' } : render(reply, null); }
    const open = availability(form); // W5.1 D-A4-075: before the form opens and after it closes the visitor sees the owner's message, not the questions
    if (wantsJson(req)) {
      if (!open.open) { reply.code(403); return { error: open.message, phase: open.phase }; }
      return { title: form.title, locale: form.locale, thank_you: form.thank_you, form_type: form.form_type || 'form', fields: effectiveFields(formFields(form), form.settings), logic: rulesOf(form), settings: publicSettings(form) };
    }
    if (!open.open) return render(reply, form, { closed: open, embed: req.query.embed === '1' });
    // A page opened from a prefill link (?k=) or a resume link (?r=) holds one person's details: never cached, and the address is not sent on to other sites.
    if (req.query.k !== undefined || req.query.r !== undefined) reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'same-origin');
    const known = await knownVisitor(form, req);
    const draft = parseSettings(form.settings).save_progress && typeof req.query.r === 'string' ? await loadDraft(form, req.query.r) : null;
    const values = draft ? { name: draft.name, email: draft.email, phone: draft.phone } : (known || {});
    return render(reply, form, { hidden: await hiddenFor(form, req.query), embed: req.query.embed === '1', values, prefilled: Boolean(known) && !draft, answerValues: draft?.answers || {}, resumeToken: draft ? req.query.r : '', resumeStep: draft?.step || 0 });
  });

  // W5.1 D-A4-074: save a half-filled form. A random resume token comes back; only its hash is stored, it expires, and loading a draft needs that
  // exact token for this exact form. Same honeypot and rate limits as the submit; nothing is validated as a lead and no contact is made.
  app.post('/f/:token/save', async (req, reply) => {
    const token = String(req.params.token || '');
    if (!await consumeRateLimit(`crm-form-save:${token}:${req.ip}`, { limit: 30, seconds: 900 })) return reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited' });
    if (!await consumeRateLimit(`crm-form-save-all:${token}`, { limit: 600, seconds: 900 })) return reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited' });
    const form = await publicForm(token);
    if (!form || !parseSettings(form.settings).save_progress) return reply.code(404).send({ error: 'Saving is not available for this form' });
    if (!availability(form).open) return reply.code(403).send({ error: 'This form is not open' });
    const body = req.body || {};
    if (body.website) return { saved: true }; // honeypot
    try {
      const out = await saveDraft(form, { resume: body.resume_token, answers: body.answers ?? answersFromForm(form, body), name: body.name, email: body.email, phone: body.phone, step: body.step });
      return { saved: true, resume_url: `${config.appUrl}/f/${form.token}?r=${out.token}`, resume_token: out.token, expires_at: out.expires_at };
    } catch (error) {
      if (error.crm) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  });

  // W5.2 GHL-706: anonymous page events for the form's analytics (view, start, step). A random page id and what happened; never a name, an answer or an
  // address. Always 204 so the page never waits on it; rate limited per address and per form; only a form that is live and open counts.
  app.post('/f/:token/e', async (req, reply) => {
    const token = String(req.params.token || '');
    if (!/^[a-f0-9]{64}$/.test(token)) return reply.code(204).send();
    if (!await consumeRateLimit(`crm-form-ev:${token}:${req.ip}`, { limit: 120, seconds: 900 })) return reply.code(204).send();
    if (!await consumeRateLimit(`crm-form-ev-all:${token}`, { limit: 6000, seconds: 900 })) return reply.code(204).send();
    try {
      const form = await publicForm(token);
      if (form && availability(form).open) await recordEvent(form, req.body);
    } catch (error) { req.log.error({ err: error }, 'form event failed'); }
    return reply.code(204).send();
  });

  // <script src="/f/<token>/embed.js"> puts this form on the owner's own site. Any origin may load it; it carries no data.
  app.get('/f/:token/embed.js', async (req, reply) => {
    const token = String(req.params.token || '');
    if (!FORM_TOKEN_RE.test(token)) return reply.code(404).send({ error: 'Form is unavailable' });
    if (!await consumeRateLimit(`crm-form-loader:${req.ip}`, { limit: 600, seconds: 600 })) return reply.code(429).header('Retry-After', '600').send({ error: 'rate_limited' });
    return reply.type('application/javascript; charset=utf-8').header('Cache-Control', 'public, max-age=300').header('Access-Control-Allow-Origin', '*').header('X-Content-Type-Options', 'nosniff').send(formLoaderJs(token));
  });

  app.post('/f/:token', async (req, reply) => {
    const token = String(req.params.token || '');
    const json = wantsJson(req) || req.headers['content-type']?.includes('application/json');
    if (!await consumeRateLimit(`crm-form:${token}:${req.ip}`, { limit: 20, seconds: 900 })) {
      return reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited', message: 'Please wait before submitting again.' });
    }
    // Spam: a second, form-wide ceiling stops a spread of addresses; the per-address ceiling above stops one visitor. The
    // honeypot ("website") is checked in capture(): a filled one is accepted silently and stores nothing.
    if (!await consumeRateLimit(`crm-form-all:${token}`, { limit: 300, seconds: 900 })) {
      return reply.code(429).header('Retry-After', '900').send({ error: 'rate_limited', message: 'This form is busy. Please try again later.' });
    }
    const form = await publicForm(token);
    const body = { ...(req.body || {}) };
    delete body._csrf;
    // Embedded (?embed=1 rides on the form's action): the answer page stays chrome-free and keeps reporting its height to the host page.
    const embed = req.query?.embed === '1';
    const page = (extra) => render(reply, form, { embed, ...extra });
    const attribution = { utm_source: body.utm_source, utm_medium: body.utm_medium, utm_campaign: body.utm_campaign, referrer: body.referrer };
    const input = { name: body.name, email: body.email, phone: body.phone, website: body.website, request_key: body.request_key, answers: form ? answersFromForm(form, body) : body.answers, attribution, timezone: body.timezone, resume_token: body.resume_token };
    for (const k of Object.keys(input)) if (input[k] === undefined) delete input[k];
    if (json) for (const k of Object.keys(body)) if (!['name', 'email', 'phone', 'website', 'request_key', 'answers', 'utm_source', 'utm_medium', 'utm_campaign', 'referrer', 'timezone', 'resume_token', 'sid'].includes(k)) return reply.code(400).send({ error: 'Unexpected field' });
    try {
      const out = await capture(token, input);
      if (typeof body.sid === 'string') await recordSubmit(form, body.sid).catch(() => {}); // W5.2: time to complete
      recordFormLead(form, req).catch(() => {}); // lane 11: a form inside a site page counts as that page's lead
      if (out._task) await scheduleFollowup({ workspaceId: out._task.workspaceId, taskId: out._task.id, dueAt: out._task.due_at }).catch(error => req.log.error({ err: error }, 'crm follow-up scheduling failed'));
      if (out._sticky) reply.setCookie(stickyCookie(form), out._sticky.token, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.isProd(), maxAge: out._sticky.maxAge });
      if (json) return { received: true, ...(out.result ? { result: out.result } : {}), ...(out.disqualified ? { disqualified: out.disqualified } : {}) };
      if (out.disqualified) return page({ received: true, disqualified: out.disqualified }); // GHL-700: the owner's message, never the redirect
      if (out.result?.title && !(form.redirect_url && form.form_type !== 'quiz')) return page({ received: true, result: out.result });
      if (form.redirect_url) return reply.redirect(form.redirect_url, 303);
      return page({ received: true, result: out.result || null });
    } catch (error) {
      if (error.crm) {
        reply.code(error.statusCode);
        if (json) return { error: error.message };
        return page({ error: error.message, values: { name: body.name, email: body.email, phone: body.phone }, answerValues: form ? answersFromForm(form, body) : {}, resumeToken: /^[a-f0-9]{64}$/.test(String(body.resume_token || '')) ? body.resume_token : '', requestKey: body.request_key, hidden: await hiddenFor(form, { unit: body.q_unit_ref, ...Object.fromEntries(formFields(form).filter(f => f.type === 'hidden').map(f => [f.key, body[`q_${f.key}`]])) }) });
      }
      req.log.error({ err: error }, 'crm capture failed');
      // Never echo storage errors to an anonymous visitor.
      return reply.code(500).send({ error: 'server_error', message: 'Your request could not be saved. Please try again.' });
    }
  });

  // W5.2 D-A4-079: submissions as CSV (one form, one contact, a date range), with the same spreadsheet-formula guard. Customer data: needs jobs.view.
  app.get('/crm/export/submissions.csv', async (req, reply) => {
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    try {
      await assertCustomerView(scope);
      const out = await exportSubmissions(scope, { form_id: req.query.form || undefined, contact_id: req.query.contact || undefined, form_type: req.query.type || undefined, from: req.query.from, to: req.query.to });
      if (wantsJson(req)) return out;
      return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="submissions.csv"').send(out.csv);
    } catch (error) {
      if (error.crm) return reply.code(error.statusCode).send({ error: error.message });
      throw error;
    }
  });

  // Contacts CSV with a spreadsheet-formula guard (the generic table CSV has none).
  app.get('/crm/export/contacts.csv', async (req, reply) => {
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    // BUG-030: ?status=active (default) | archived | merged | all; the full set is streamed (no 1,000-row page).
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await fieldCan(scope, 'jobs.view'))) return reply.code(403).send({ error: 'Customers are hidden for your role: it needs the "jobs.view" permission.' });
    const status = CONTACT_EXPORT_STATUSES.includes(req.query.status) ? req.query.status : 'active';
    const extra = ['1', 'true'].includes(String(req.query.extra)); // W1.1: + birthday, extra_emails, extra_phones
    if (wantsJson(req)) return exportContacts(scope, { status, extra: extra ? '1' : undefined });
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="contacts${status === 'active' ? '' : `-${status}`}.csv"`);
    return reply.send(Readable.from(contactCsvChunks(scope, { status, extra })));
  });

  // W1.1 (GHLD-05): a contact's profile picture. Same project and permission rules as the contacts export; the bytes are served as an
  // image with no script allowed, and only for a contact of this workspace and project.
  // W1.1 (D-A1-041): the quick-view panel's data, opened from an appointment or an opportunity. JSON only; the page builds the panel from
  // text, never from markup. A contact an assigned-only login may not see is 404.
  app.get('/crm/contact-peek/:id', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id, role: req.auth.user.role };
    if (!(await fieldCan(scope, 'jobs.view'))) return reply.code(403).send({ error: 'Customers are hidden for your role: it needs the "jobs.view" permission.' });
    try { return { contact: await peekContact(scope, req.params.id, { hideMoney: !(await fieldCan(scope, 'money.view')) }) }; }
    catch (e) { if (e.crm) return reply.code(e.statusCode || 400).send({ error: e.message }); throw e; }
  });

  app.get('/crm/contact-photo/:id', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await fieldCan(scope, 'jobs.view'))) return reply.code(403).send({ error: 'Customers are hidden for your role: it needs the "jobs.view" permission.' });
    const row = await readPhoto(scope, req.params.id).catch(() => null);
    if (!row) return reply.code(404).send({ error: 'No picture' });
    return reply.header('Content-Type', row.mime).header('Cache-Control', 'private, max-age=300').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox").send(row.bytes);
  });

  // Lane F (RX-w2-25): the contacts list with type, label or role, second email and phone, as CSV or an Excel sheet. Same filters as the By type tab.
  for (const [path, ext] of [['/crm/export/contacts-typed.csv', 'csv'], ['/crm/export/contacts.xls', 'xls']]) {
    app.get(path, async (req, reply) => {
      const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
      const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
      if (!project) return reply.code(404).send({ error: 'Project not found' });
      const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
      if (!(await fieldCan(scope, 'jobs.view'))) return reply.code(403).send({ error: 'Customers are hidden for your role: it needs the "jobs.view" permission.' });
      const rows = await listForView(scope, { type: String(req.query.type || ''), search: String(req.query.search || ''), limit: 2000 });
      if (ext === 'csv') return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="contacts-by-type.csv"').send(exportCsv(rows));
      return reply.header('Content-Type', 'application/vnd.ms-excel; charset=utf-8').header('Content-Disposition', 'attachment; filename="contacts.xls"').send(exportExcelXml(rows));
    });
  }

  // GHL parity W4.7 D-A3-097 (CRM_CONTACT_EXPORT_PICK, default off): the contact CSV with the columns picked and only the ticked rows.
  // Same project and jobs.view gate as the other contact exports. Off = no route (404).
  app.get('/crm/export/contacts-picked.csv', async (req, reply) => {
    if (!config.crm.contactExportPick) return reply.code(404).send({ error: 'Not found' });
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await fieldCan(scope, 'jobs.view'))) return reply.code(403).send({ error: 'Customers are hidden for your role: it needs the "jobs.view" permission.' });
    const list = v => (Array.isArray(v) ? v : String(v ?? '').split(',')).map(x => String(x).trim()).filter(Boolean).slice(0, 1000);
    const ids = list(req.query.ids);
    const cols = list(req.query.cols);
    // The browser form is selection-only. Keep legacy direct-link semantics, but never
    // turn a blank or malformed browser selection into an all-contacts/all-fields export.
    const selected = req.query.selected === '1';
    if (selected) {
      if (!ids.length || ids.length > 500 || ids.some(id => !/^\d{1,16}$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) < 1)) {
        return reply.code(400).send({ error: 'Select between 1 and 500 contacts for the CSV.' });
      }
      if (!cols.length || cols.some(col => !PICK_COLUMNS.some(allowed => allowed.key === col))) {
        return reply.code(400).send({ error: 'Choose at least one available CSV field.' });
      }
    }
    const out = await exportPicked(scope, { type: String(req.query.type || ''), search: String(req.query.search || ''), ids, cols });
    if (selected && !out.count) return reply.code(404).send({ error: 'No selected contacts are available in this list.' });
    return reply.header('Cache-Control', 'private, no-store').header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="contacts-picked.csv"').send(out.csv);
  });

  // GHL parity W4.7 D-A3-093 (CRM_BULK_RUN_LOG, default off): the bulk runs that did not finish cleanly, as CSV. Owner and admin only:
  // the detail names skipped contacts. Off = no route (404).
  app.get('/crm/contacts/bulk-error-log.csv', async (req, reply) => {
    if (!config.crm.bulkRunLog) return reply.code(404).send({ error: 'Not found' });
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    if (!can(req.auth, 'admin')) return reply.code(403).send({ error: 'Only an owner or admin can download the bulk error log.' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    const rows = (await bulkRunsW47.listRuns(scope, { notDone: true, limit: 1000 })).map(r => ({ ...r, created_at: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at }));
    const csv = toCsv([{ key: 'created_at', label: 'When' }, { key: 'object_kind', label: 'On' }, { key: 'op', label: 'Action' }, { key: 'matched', label: 'Matched' }, { key: 'changed', label: 'Changed' }, { key: 'status', label: 'Status' }, { key: 'by_name', label: 'By' }, { key: 'error', label: 'Error' }, { key: 'detail', label: 'Detail' }], rows);
    return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="bulk-error-log.csv"').send(csv);
  });

  // r11-crm BQ-04: staff PDF of any estimate / invoice / credit in the project, drafts included. The PDF never prints
  // the document's status. Same
  // money gate as the Payments page: a role without money.view gets 403 and no bytes.
  app.get('/crm/export/document.pdf', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await fieldCan(scope, 'money.view'))) return reply.code(403).send({ error: 'Payments are hidden for your role: it needs the "money.view" permission.' });
    let doc;
    try { doc = await readDocument(scope, req.query.doc); } catch (e) { if (e.crm) return reply.code(e.statusCode).send({ error: e.message }); throw e; }
    if (!['estimate', 'invoice', 'credit'].includes(doc.kind)) return reply.code(404).send({ error: 'Document not found' });
    const bytes = await documentPdf(doc, await documentBrand(doc), { payUrl: await invoicePayUrl(doc), lang: req.lang });
    return reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `attachment; filename="${pdfFilename(doc)}"`).send(Buffer.from(bytes));
  });

  // Batch T GHL-773: the letter of authorization for one saved port-in, as a PDF download. Owner/admin only;
  // loaForPort itself answers 404 while CRM_PORT_LOA_PDF is off. The letter never prints the sealed account
  // number or PIN.
  app.get('/crm/export/port-loa.pdf', async (req, reply) => {
    if (!req.auth) return reply.code(401).send({ error: 'authentication_required' });
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    if (!can(req.auth, 'admin')) return reply.code(403).send({ error: 'Only an owner or admin can download the letter.' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    try {
      const { pdf, filename } = await loaForPort(scope, req.query.port);
      return reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `attachment; filename="${filename}"`).header('Cache-Control', 'private, no-store').send(pdf);
    } catch (e) { if (e.crm) return reply.code(e.statusCode).send({ error: e.message }); throw e; }
  });

  // W1.4 D-A1-058: the row-by-row error list of one import (row, code, message, name, email), as a download.
  app.get('/crm/export/import-errors.csv', async (req, reply) => {
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await fieldCan(scope, 'jobs.view'))) return reply.code(403).send({ error: 'Customers are hidden for your role: it needs the "jobs.view" permission.' });
    try {
      const out = await importErrorReport(scope, req.query.batch);
      return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${out.filename}"`).send(out.csv);
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  });

  // KW Wave 3 F9: the direct-mail pack of one campaign (frozen pieces only), as a download.
  // Admin-only: exporting the pack is the outbound-equivalent step for the mail channel.
  app.get('/crm/campaigns/mail-pack.csv', async (req, reply) => {
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    if (!can(req.auth, 'admin')) return reply.code(403).send({ error: 'Only an owner or admin can download the mailing pack.' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    try {
      const out = await mailPackCsv(scope, req.query.campaign);
      return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${out.filename}"`).send(out.csv);
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  });

  app.get('/crm/export/companies.csv', async (req, reply) => {
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await fieldCan(scope, 'jobs.view'))) return reply.code(403).send({ error: 'Customers are hidden for your role: it needs the "jobs.view" permission.' });
    // W1.3 F-060: the companies ticked on the page (repeated ids=). Nothing ticked never exports the whole list by accident: the
    // whole (filtered) list needs all=1, which is the separate "Export all" button.
    const ids = [].concat(req.query.ids ?? []).map(String).filter(v => /^\d{1,12}$/.test(v)).map(Number);
    const all = req.query.all === '1';
    if (!ids.length && !all) return reply.code(400).send({ error: 'Tick the companies to export, or use Export all.' });
    let out;
    try {
      const list = req.query.list ? await readCompanyList({ ...scope, role: req.auth.user.role }, req.query.list) : null;
      const typed = Object.fromEntries(COMPANY_FILTER_KEYS.filter(k => req.query[k] !== undefined && req.query[k] !== '').map(k => [k, req.query[k]]));
      out = await exportCompaniesCsv({ ...scope, role: req.auth.user.role }, { ids, filters: ids.length ? {} : { ...(list?.filters || {}), ...typed }, sort: req.query.sort || list?.sort, dir: req.query.dir || list?.dir });
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
    if (wantsJson(req)) return out;
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="companies.csv"');
    return out.csv;
  });

  // W1.3 D-A1-076: a file attached to a deal. The deal's own visibility and pipeline access decide (404 otherwise); never inline.
  app.get('/crm/deal-files/:id', async (req, reply) => {
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id, role: req.auth.user.role };
    try {
      const f = await readDealFile(scope, req.params.id);
      return reply.header('Content-Type', f.mime).header('Content-Disposition', `attachment; filename="${f.filename.replace(/"/g, '')}"`).header('X-Content-Type-Options', 'nosniff').header('Cache-Control', 'private, no-store').send(f.buffer);
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  });

  // W1.5 D-A1-005: the file or signature a file field holds. Download is an attachment (an image may be shown inline), scoped to this project
  // and to a record the person may see; upload and remove are the same functions the API and MCP tools call.
  const fieldFileScope = async (req, reply) => {
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) { reply.code(404).send({ error: 'Project not found' }); return null; }
    return { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id, role: req.auth.user.role };
  };
  app.get('/crm/field-files/:id', async (req, reply) => {
    const scope = await fieldFileScope(req, reply); if (!scope) return reply;
    try {
      const f = await readFieldFile(scope, req.params.id);
      for (const [k, v] of Object.entries(fieldFileHeaders(f, { inline: req.query.inline === '1' }))) reply.header(k, v);
      return reply.send(f.buffer);
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  });
  app.post('/crm/field-files', async (req, reply) => {
    const scope = await fieldFileScope(req, reply); if (!scope) return reply;
    try { return await attachFieldFile(scope, req.body || {}); } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  });
  app.post('/crm/field-files/remove', async (req, reply) => {
    const scope = await fieldFileScope(req, reply); if (!scope) return reply;
    try { return await removeFieldFile(scope, req.body || {}); } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  });

  // W1.5 D-A1-025: one custom record type's list (or a saved list, or the filtered view) as CSV. Reads the same filters the page does.
  app.get('/crm/export/records.csv', async (req, reply) => {
    const scope = await fieldFileScope(req, reply); if (!scope) return reply;
    try {
      const typed = Object.fromEntries(Object.entries(req.query).filter(([k, v]) => v !== '' && v != null && (recordFilterKeys.includes(k) || /^ff_\d_(key|op|value)$/.test(k))));
      const out = await exportRecordsCsv(scope, req.query.type, { ...typed, sort: req.query.sort, dir: req.query.dir, list_id: req.query.list || undefined, ids: req.query.ids });
      if (wantsJson(req)) return out;
      reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="${out.filename.replace(/[^\w.-]/g, '_')}"`);
      return out.csv;
    } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
  });

  // W1.3 D-A1-074: the deal list as CSV, with the list's own filters (search, owner, source, stage dates, field, follower).
  app.get('/crm/export/opportunities.csv', async (req, reply) => {
    const projectId = Number(req.query.project || req.cookies?.rh_project) || null;
    const project = await ownedProject(req.auth.workspace.id, projectId).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'Project not found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id, role: req.auth.user.role };
    if (!(await fieldCan(scope, 'jobs.view'))) return reply.code(403).send({ error: 'Customers are hidden for your role: it needs the "jobs.view" permission.' });
    const hideMoney = !(await fieldCan(scope, 'money.view'));
    let out;
    try { out = await exportDeals(scope, { pipeline_id: req.query.pipeline_id, archived: req.query.archived, source: req.query.source, hideMoney,
      filters: { search: req.query.search, owner: req.query.owner, source: req.query.source, stale_days: req.query.stale_days, stage_from: req.query.stage_from, stage_to: req.query.stage_to, field_key: req.query.field_key, field_op: req.query.field_op, field_value: req.query.field_value, follower: req.query.follower } }); } catch (e) { if (!e.crm) throw e; return reply.code(e.statusCode || 400).send({ error: e.message }); }
    if (wantsJson(req)) return out;
    reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="opportunities.csv"');
    return out.csv;
  });
}
