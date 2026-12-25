// Related screens are registered by the existing ROS_FULL_SUITE page plugin.
// Writes are limited to explicit estimator link changes and opt-in approval records.
import { STAGES } from '../field/photos.js';
import { hasApp } from '../entitlements.js';
import { config } from '../config.js';
import { formatNullHonestMoney as money } from './ros-universal-schema.js';
import { buildCustomerDetailViewModel } from './ros-customers-engine.js';
import { buildEndOfDaySummary } from './ros-eod-deposit-engine.js';
import { validDay } from './ros-schedule-engine.js';

const day = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const validId = (v) => typeof v === 'string' && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v));
const missing = (reply) => reply.code(404).send({ error: 'Record not found.' });
const invalid = (reply) => reply.code(400).send({ error: 'Check the date or filter.' });

export const classicPages = {
  '/ros/customers/:id': '/crm/contacts',
  '/ros/messages': '/crm/conversations',
  '/ros/pipeline': '/crm/opportunities',
  '/ros/capture/gallery': '/field/photos',
  '/ros/estimates': '/field/estimates',
  '/ros/approvals': '/pm/approvals',
  '/ros/money/tax-pack': '/books/profit-loss',
  '/ros/money/1099': '/books/1099',
  '/ros/money/eod': '/crm/payments',
};

export function registerRelatedPages(app, { store, page, routes }) {
  const render = (req, reply, template, title, payload, back) => {
    const projectId = req.packScope.projectId;
    const view = { project_id: projectId, ...payload };
    return page(req, reply, 'ros/' + template + '.ejs', { projectId, view, title, money }, view,
      '/ros/' + back + '?project=' + projectId);
  };
  const notFound = (req, reply, back, backLabel, message) => {
    const accept = String(req.headers.accept || '');
    if (req.query?.format === 'json' || !accept.includes('text/html') || typeof reply.view !== 'function') {
      return missing(reply);
    }
    const projectId = req.packScope.projectId;
    const backHref = '/ros/' + back + '?project=' + encodeURIComponent(String(projectId));
    reply.code(404);
    return render(req, reply, 'page-not-found', 'Record not found', {
      message: message || 'This item could not be found in the selected business.',
      back_href: backHref,
      back_label: backLabel || 'Go back',
    }, back);
  };

  app.get('/ros/customers/:id', async (req, reply) => {
    if (!validId(req.params.id)) return notFound(req, reply, 'customers', 'Back to Customers', 'That customer record does not exist.');
    const projectId = req.packScope.projectId;
    const { contacts, jobs, invoices, health, contactSummary, timeline } = await store.customerRows({ projectId, contactId: Number(req.params.id) });
    if (!contacts.length) return notFound(req, reply, 'customers', 'Back to Customers', 'That customer was not found in this business.');
    const { summary } = buildCustomerDetailViewModel({ projectId, customer: contacts[0], jobs, invoices });
    return render(req, reply, 'page-customer', 'Customer', {
      contact: contacts[0], summary, health, contactSummary, timeline, // KW Wave 1 F1/F3/F4
      jobs: jobs.map(({ id, title, status }) => ({ id, title, status })),
      invoices: invoices.map(({ invoice_number, status, total_cents, balance_cents }) =>
        ({ invoice_number, status, total_cents, balance_cents })),
    }, 'customers');
  });

  app.get('/ros/messages', async (req, reply) => {
    const { c, q, kind = '' } = req.query;
    if (c != null && !validId(c)) return notFound(req, reply, 'messages', 'Back to Messages', 'That conversation was not found.');
    if (!['', 'texts', 'emails'].includes(kind)) return invalid(reply);
    const search = String(q || '').trim().slice(0, 120);
    const data = await store.conversationData({ projectId: req.packScope.projectId, kind, search, thread: Number(c) || null });
    if (!data) return notFound(req, reply, 'messages', 'Back to Messages', 'That conversation was not found in this business.');
    return render(req, reply, 'page-messages', 'Messages', { ...data, kind, search }, 'calls');
  });

  app.get('/ros/pipeline', async (req, reply) => {
    const { pipeline, stage, q = '' } = req.query;
    if ((stage != null && stage !== '' && !validId(stage)) || typeof q !== 'string' || q.length > 120) return invalid(reply);
    const search = q.trim();
    if (pipeline != null && !validId(pipeline)) return notFound(req, reply, 'pipeline', 'Back to Pipeline', 'That pipeline was not found.');
    const data = await store.pipelineData({ projectId: req.packScope.projectId, pipeline: Number(pipeline) || null, search, stage: Number(stage) || null });
    if (!data) return notFound(req, reply, 'pipeline', 'Back to Pipeline', 'That pipeline or stage was not found in this business.');
    // Pipelines rebuild: contact search for the Add deal form — a search over all contacts, never the first-100 list.
    const contactResults = typeof req.query.contact_q === 'string' && req.query.contact_q.trim()
      ? await store.searchPipelineContacts({ projectId: req.packScope.projectId, search: req.query.contact_q.trim() }) : [];
    return render(req, reply, 'page-sales', 'Pipeline', { kind: 'pipeline', ...data, search, stage: Number(stage) || null, canEdit: req.packScope.canEditJobs === true, contact_q: String(req.query.contact_q || ''), contactResults, pipeError: typeof req.query.pipe_error === 'string' ? req.query.pipe_error.slice(0, 200) : '' }, 'jobs');
  });

  // Pipelines rebuild 2026-12-20: ROS board writes. Move reuses the Classic board's crm.moveOpportunity via
  // the store adapter; add-deal / add-person reuse the CRM create functions. Full pipeline admin stays in
  // Classic (linked from the page); these routes only move and add. Session + jobs.edit gate via packScope.
  const pipeWrite = (fn) => async (req, reply) => {
    const { projectId, canEditJobs } = req.packScope;
    if (!canEditJobs) return reply.code(403).send({ error: 'Editing the pipeline needs the jobs.edit permission.' });
    const b = req.body || {};
    if (String(b.project ?? '') !== String(projectId)) return missing(reply);
    const back = (msg) => reply.code(303).header('location', '/ros/pipeline?project=' + projectId + (b.pipeline ? '&pipeline=' + encodeURIComponent(String(b.pipeline)) : '') + (msg ? '&pipe_error=' + encodeURIComponent(msg) : '')).send();
    try { await fn(b, projectId); return back(''); }
    catch (err) { if (err && [400, 403, 404, 409].includes(err.statusCode)) return back(err.message); throw err; }
  };
  app.post('/ros/pipeline/move', pipeWrite(async (b, projectId) => {
    if (!validId(String(b.opportunity_id || '')) || !validId(String(b.stage_id || ''))) throw Object.assign(new Error('Choose the deal and the stage to move it to.'), { statusCode: 400 });
    await store.movePipelineDeal({ projectId, opportunityId: Number(b.opportunity_id), stageId: Number(b.stage_id), expectedStageId: Number(b.expected_stage_id) || undefined });
  }));
  app.post('/ros/pipeline/add-deal', pipeWrite(async (b, projectId) => {
    if (!validId(String(b.contact_id || '')) || !validId(String(b.stage_id || ''))) throw Object.assign(new Error('Pick a person and a stage for the new deal.'), { statusCode: 400 });
    const title = String(b.title || '').trim().slice(0, 160); if (!title) throw Object.assign(new Error('Give the deal a title.'), { statusCode: 400 });
    const dollars = Number(b.amount); const amountCents = Number.isFinite(dollars) && dollars > 0 ? Math.round(dollars * 100) : 0;
    await store.createPipelineDeal({ projectId, contactId: Number(b.contact_id), stageId: Number(b.stage_id), title, amountCents });
  }));
  app.post('/ros/pipeline/add-person', pipeWrite(async (b, projectId) => {
    const name = String(b.name || '').trim().slice(0, 160); if (!name) throw Object.assign(new Error('Give the person a name.'), { statusCode: 400 });
    await store.createPipelineContact({ projectId, name, phone: String(b.phone || '').slice(0, 40), email: String(b.email || '').slice(0, 160) });
  }));
  routes.push('POST /ros/pipeline/move', 'POST /ros/pipeline/add-deal', 'POST /ros/pipeline/add-person');

  const listParams = ({ page = '1', q = '' }) => {
    if (!validId(page) || Number(page) > 100000 || typeof q !== 'string' || q.length > 120) return null;
    return { page: Number(page), search: q.trim() };
  };
  app.get('/ros/capture/gallery', async (req, reply) => {
    const params = listParams(req.query);
    const { customer, stage = '' } = req.query;
    if (!params || (customer != null && !validId(customer)) || (stage !== '' && !STAGES.includes(stage))) return invalid(reply);
    const data = await store.gallery({ projectId: req.packScope.projectId, customer: Number(customer) || null, stage, ...params });
    if (!data) return notFound(req, reply, 'capture', 'Back to Capture', 'No matching gallery found.');
    return render(req, reply, 'page-customer-gallery', 'Customer gallery', { ...data, ...params, stage, stages: STAGES }, 'capture');
  });

  app.get('/ros/estimates', async (req, reply) => {
    const params = listParams(req.query);
    const { kind: filter = 'all', draft } = req.query;
    if (!params || !['all', 'estimate', 'insurance', 'proposal', 'drafts', 'instant'].includes(filter)) return invalid(reply);
    if (draft != null && (!validId(draft) || filter !== 'drafts' || params.page !== 1 || params.search)) return invalid(reply);
    const projectId = req.packScope.projectId;
    const data = filter === 'instant' ? await store.instantLinks({ projectId })
      : await store.estimateRows({ projectId, filter, draft: Number(draft) || null, ...params });
    if (!data) return notFound(req, reply, 'estimates', 'Back to Estimates', 'That estimate draft was not found.');
    // Start-an-estimate form (owner, Dec 12): shown only with money.edit,
    // the same gate Classic puts on its start form.
    const canStart = req.packScope.canEditMoney === true && filter !== 'instant';
    const jobs = canStart ? await store.jobOptions({ projectId }) : [];
    return render(req, reply, 'page-sales', 'Estimates and proposals', {
      kind: 'estimates', filter, draft, ...params, ...data,
      canStart, jobs,
      startError: typeof req.query.start_error === 'string' ? req.query.start_error.slice(0, 200) : '',
    }, 'jobs');
  });

  app.post('/ros/estimates/instant/:id/status', async (req, reply) => {
    const { projectId } = req.packScope;
    const { active, project } = req.body || {};
    if (project == null || !validId(req.params.id) || !['0', '1'].includes(active)) return invalid(reply);
    if (req.auth.kind !== 'session' || req.auth.impersonator || req.auth.support) {
      return reply.code(403).send({ error: 'Access denied.' });
    }
    try {
      const saved = await store.changeInstantLink({ projectId, id: Number(req.params.id), active: active === '1' });
      if (!saved) return reply.code(409).send({ error: 'The link changed. Reload and check its current status.' });
      return reply.code(303).header('location', '/ros/estimates?project=' + projectId + '&kind=instant#link-' + req.params.id).send();
    } catch (err) {
      if (err.crm && err.statusCode === 404) return missing(reply);
      throw err;
    }
  });
  routes.push('POST /ros/estimates/instant/:id/status');

  // Start a draft estimate from the ROS screen, then land in the Classic
  // editor where areas and lines are built (ROS has no estimate editor).
  app.post('/ros/estimates/start', async (req, reply) => {
    const { projectId, canEditMoney, userId } = req.packScope;
    if (!canEditMoney) return reply.code(403).send({ error: 'Starting an estimate needs the money.edit permission.' });
    const b = req.body || {};
    if (String(b.project ?? '') !== String(projectId)) return missing(reply);
    const back = (msg) => reply.code(303)
      .header('location', '/ros/estimates?project=' + projectId + '&start_error=' + encodeURIComponent(msg)).send();
    const jobId = Number(b.job_id);
    if (!Number.isSafeInteger(jobId) || jobId < 1) return back('Choose a job for the new estimate.');
    const name = String(b.name || 'Estimate').trim().slice(0, 120) || 'Estimate';
    const kind = ['structure', 'emergency', 'contents'].includes(b.kind) ? b.kind : 'structure';
    try {
      const created = await store.startEstimate({ projectId, userId, jobId, name, kind });
      return reply.code(303).header('location', '/field/estimate?project=' + projectId + '&id=' + created.id).send();
    } catch (err) {
      if (err && [400, 403, 404, 409].includes(err.statusCode)) return back(err.message);
      throw err;
    }
  });
  routes.push('POST /ros/estimates/start');

  const decisions = config.rosFullSuite.approvalDecisions;
  app.get('/ros/approvals', async (req, reply) => {
    const status = req.query.status || 'pending';
    if (!['pending', 'approved', 'declined', 'expired', 'all'].includes(status)) return invalid(reply);
    const rows = await store.approvalRows({ projectId: req.packScope.projectId, status, includeHistory: decisions });
    if (decisions) return render(req, reply, 'page-owner-decisions', 'Owner approvals', {
      filter: status, rows, canDecide: req.packScope.canDecideApproval === true,
    }, 'jobs');
    return render(req, reply, 'page-sales', 'Owner approvals', { kind: 'approvals', filter: status, rows }, 'jobs');
  });

  if (decisions) app.post('/ros/approvals/:id/decide', async (req, reply) => {
    const { projectId, canDecideApproval } = req.packScope;
    // Recheck PM on writes without the page layout's fallback entitlement.
    if (!canDecideApproval || !await hasApp(req.auth, 'pm')) return reply.code(403).send({ error: 'Access denied.' });
    const { decision, revision, note = '' } = req.body || {};
    if (!validId(req.params.id) || req.body?.project == null) return missing(reply);
    if (!['approve', 'decline'].includes(decision) || !validId(revision) || typeof note !== 'string' || note.length > 500) {
      return reply.code(400).send({ error: 'Choose the owner’s answer and use up to 500 characters for the note.' });
    }
    try {
      const saved = await store.recordOwnerDecision({ projectId, id: Number(req.params.id), revision: Number(revision), decision, note });
      return reply.code(303).header('location', '/ros/approvals?project=' + projectId + '&status=' + saved.status + '#approval-' + saved.id).send();
    } catch (err) {
      if (err.crm && [400, 403, 404, 409].includes(err.statusCode)) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });

  app.get('/ros/money/eod', async (req, reply) => {
    const date = req.query.date ?? day();
    if (typeof date !== 'string' || !validDay(date)) return invalid(reply);
    const projectId = req.packScope.projectId;
    const payments = await store.receiptsForDay({ projectId, date });
    const summary = buildEndOfDaySummary({ projectId, payments, date });
    const other = summary.grand_total_cents - summary.breakdown.reduce((sum, r) => sum + r.cents, 0);
    if (other) summary.breakdown.push({ label: 'Other', cents: other, display: money(other) });
    return render(req, reply, 'page-report', 'Daily receipts', { kind: 'eod', date, summary }, 'money');
  });

  const annual = (vendors) => async (req, reply) => {
    const year = req.query.year ?? day().slice(0, 4);
    if (typeof year !== 'string' || !/^\d{4}$/.test(year) || Number(year) < 2000 || Number(year) > 2100) return invalid(reply);
    const data = await store.yearReport({ projectId: req.packScope.projectId, year, vendors });
    return render(req, reply, 'page-report', vendors ? '1099 vendor payments' : 'Year-end summary',
      { kind: vendors ? '1099' : 'tax-pack', year, ...data }, 'money');
  };
  app.get('/ros/money/tax-pack', annual(false));
  app.get('/ros/money/1099', annual(true));

  if (decisions) routes.push('POST /ros/approvals/:id/decide');
  for (const path of Object.keys(classicPages)) routes.push('GET ' + path);
}
