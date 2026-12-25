/**
 * RankHub ROS — Wave 4 Field Workflows & Full 32-View Rubric Pure Tests
 * Runs locally with zero MySQL dependency: node --test test/ui.ros-field-workflows.pure.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerRosFieldWorkflowsRoutes } from '../src/ros/ros-field-workflows-plugin.js';
import { auditMarkupFor55yoContractor } from '../src/ros/ros-a11y-readability-guard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const viewsDir = path.resolve(__dirname, '../views/ros');

function createMockApp() {
  const handlers = new Map();
  return {
    handlers,
    get(routePath, fn) {
      handlers.set(`GET ${routePath}`, fn);
    },
    post(routePath, fn) {
      handlers.set(`POST ${routePath}`, fn);
    },
  };
}

function createMockReply() {
  const state = { statusCode: 200, redirectedTo: null, viewed: null };
  return {
    state,
    header(name, value) {
      state[name] = value;
      return this;
    },
    code(c) {
      state.statusCode = c;
      return this;
    },
    redirect(url) {
      state.redirectedTo = url;
      return { redirected: url };
    },
    view(tpl, locals) {
      state.viewed = { tpl, locals };
      return { tpl, locals };
    },
  };
}

function createFakeStore() {
  const calls = [];
  return {
    calls,
    async getReviewContext({ projectId, jobId }) {
      assert.deepEqual([projectId, jobId], [7, 50]);
      return { stage:'completed', customerName:'Sam Miller', work:'Gutter cleaning', companyName:'Bluegrass Exterior Co.',
        reviewUrl:'https://g.page/r/bluegrass/review', smsBlocked:null, emailBlocked:'No recorded consent' };
    },
    async getSettingsData({ projectId }) {
      return {
        project: { id: projectId, name: 'Bluegrass Exterior Co.', google_review_url: 'https://g.page/r/bluegrass/review' },
        companyProfile: { company_name: 'Bluegrass Exterior Co.', phone: '859-555-0100' },
      };
    },
    async createQuickLead(payload) {
      calls.push(['createQuickLead', payload]);
      return { id: 901, ...payload };
    },
    async getScheduleData() {
      return {
        events: [
          { id: 11, job_id: 50, project_id: 7, customer_name: 'Sam Miller', phone: '859-555-0192', date: '2026-12-15' },
          { id: 12, job_id: 51, project_id: 7, customer_name: 'Pat Jones', phone: '859-555-0193', date: '2026-12-16' },
        ],
      };
    },
    async applyWeatherDelay(payload) {
      calls.push(['applyWeatherDelay', payload]);
      return { project: payload.project, moved_events: 1 };
    },
    async getTaxPackData() {
      return {
        mileageRateCents: null,
        mileageLogs: [
          { id: 1, trip_on: '2026-12-01', miles: 18.5, from_text: 'Shop', to_text: 'Main St', purpose: 'Roof check' },
          { id: 2, trip_on: '2026-12-03', miles: 12.0, from_text: 'Shop', to_text: 'Oak Ave', purpose: 'Material drop' },
        ],
      };
    },
    async logMileage(payload) {
      calls.push(['logMileage', payload]);
      return { id: 3, ...payload };
    },
    async getJobDetail({ jobId }) {
      return {
        job: {
          id: jobId,
          job_code: `JOB-${jobId}`,
          title: 'Porch Roof Repair',
          address: '412 Main St',
          customer_name: 'Sam Miller',
          customer_phone: '859-555-0192',
          quoted_cents: 450000,
          paid_cents: 150000,
        },
        customer: { name: 'Sam Miller', phone: '859-555-0192', email: 'sam@example.com', address: '412 Main St' },
        materials: [
          { id: 1, item: 'Synthetic Underlayment', qty: 4, unit: 'rolls', supplier: 'ABC Supply', ordered: false },
          { id: 2, item: 'Ridge Cap Shingles', qty: 2, unit: 'bundles', supplier: 'ABC Supply', ordered: true },
        ],
        costs: [
          { id: 1, category: 'materials', vendor: 'ABC Supply', amount_cents: 120000 },
          { id: 2, category: 'labor', vendor: 'Crew A', amount_cents: 90000 },
        ],
        invoices: [
          { id: 301, invoice_number: 'INV-301', total_cents: 450000, paid_cents: 150000, due_date: '2026-12-20' },
        ],
        payments: [{ id: 1, amount_cents: 150000 }],
      };
    },
    async addMaterialLine(payload) {
      calls.push(['addMaterialLine', payload]);
      return { id: 3, ...payload };
    },
    async createExpense(payload) {
      calls.push(['createExpense', payload]);
      return { id: 9, ...payload };
    },
    async getCompletionData(_projectId, jobId) {
      return {
        job: { id: jobId, title: 'Porch Roof Repair' },
        completedIds: ['before_photos', 'materials_verified'],
      };
    },
    async setChecklistItem(payload) {
      calls.push(['setChecklistItem', payload]);
      return { updated: true, ...payload };
    },
    async recordPayment(payload) {
      calls.push(['recordPayment', payload]);
      return { id: 55, ...payload };
    },
    async saveApprovalSignature(payload) {
      calls.push(['saveApprovalSignature', payload]);
      return { id: 77, ...payload };
    },
    async getCallsData() {
      return {
        calls: [
          { id: 88, caller_name: 'Linda Carter', phone: '859-555-0144', direction: 'inbound', outcome: 'missed', notes: 'Needs gutter quote' },
        ],
      };
    },
    async logManualCall(payload) {
      calls.push(['logManualCall', payload]);
      return { id: 89, ...payload };
    },
    async convertCallToJob(payload) {
      calls.push(['convertCallToJob', payload]);
      return { id: 902, ...payload };
    },
  };
}

test('Wave 4 Ship Dark: enabled=false mounts 0 routes', () => {
  const app = createMockApp();
  const res = registerRosFieldWorkflowsRoutes(app, { enabled: false, store: createFakeStore() });
  assert.equal(res.mounted, false);
  assert.deepEqual(res.routes, []);
  assert.equal(app.handlers.size, 0);
});

test('Wave 4 mounts all 23 routes (12 GET + 11 POST) when enabled=true', () => {
  const app = createMockApp();
  const res = registerRosFieldWorkflowsRoutes(app, { enabled: true, store: createFakeStore() });
  assert.equal(res.mounted, true);
  assert.equal(res.routes.length, 23);
  assert.equal(app.handlers.size, 23);
});

test('Quick Lead GET & POST validate and create Needs Bid job', async () => {
  const app = createMockApp();
  const store = createFakeStore();
  registerRosFieldWorkflowsRoutes(app, { enabled: true, store });

  const getRes = await app.handlers.get('GET /ros/leads/new')({ query: { project: '7', format: 'json' } }, createMockReply());
  assert.equal(getRes.ok, true);
  assert.equal(getRes.page, 'quick-lead');

  const badReply = createMockReply();
  const badRes = await app.handlers.get('POST /ros/leads/new')(
    { query: { format: 'json' }, body: { project: 7, customer_name: '', phone: '', need: 'Roof leak' } },
    badReply
  );
  assert.equal(badRes.ok, false);
  assert.equal(badReply.state.statusCode, 400);

  const okReply = createMockReply();
  const okRes = await app.handlers.get('POST /ros/leads/new')(
    { query: { format: 'json' }, body: { project: 7, customer_name: 'Sam Miller', phone: '859-555-0192', need: 'Leak over porch' } },
    okReply
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.lead.id, 901);
  assert.equal(okRes.lead.stage, 'needs_bid');
});

test('Weather Delay GET previews affected visits and POST applies delay', async () => {
  const app = createMockApp();
  const store = createFakeStore();
  registerRosFieldWorkflowsRoutes(app, { enabled: true, store });

  const preview = await app.handlers.get('GET /ros/schedule/weather')(
    { query: { project: '7', from_date: '2026-12-15', to_date: '2026-12-17', format: 'json' } },
    createMockReply()
  );
  assert.equal(preview.ok, true);
  assert.equal(preview.batch.affected_count, 1);
  assert.match(preview.batch.items[0].sms_text, /Bluegrass Exterior Co\./);

  const sameDayReply = createMockReply();
  const sameDay = await app.handlers.get('POST /ros/schedule/weather')(
    { query: { format: 'json' }, body: { project: 7, from_date: '2026-12-15', to_date: '2026-12-15' } },
    sameDayReply
  );
  assert.equal(sameDay.ok, false);
  assert.equal(sameDayReply.state.statusCode, 400);

  const moved = await app.handlers.get('POST /ros/schedule/weather')(
    { query: { format: 'json' }, body: { project: 7, from_date: '2026-12-15', to_date: '2026-12-17', reason: 'heavy rain' } },
    createMockReply()
  );
  assert.equal(moved.ok, true);
  assert.equal(moved.result.moved_events, 1);
});

test('Mileage GET stays null-honest on IRS rate and POST logs trip', async () => {
  const app = createMockApp();
  const store = createFakeStore();
  registerRosFieldWorkflowsRoutes(app, { enabled: true, store });

  const getRes = await app.handlers.get('GET /ros/money/mileage')(
    { query: { project: '7', format: 'json' } },
    createMockReply()
  );
  assert.equal(getRes.ok, true);
  assert.equal(getRes.total_miles, 30.5);
  assert.equal(getRes.mileage_rate_cents, null);

  const postRes = await app.handlers.get('POST /ros/money/mileage')(
    { query: { format: 'json' }, body: { project: 7, miles: '14.2', from_place: 'Shop', to_place: 'Elm St' } },
    createMockReply()
  );
  assert.equal(postRes.ok, true);
  assert.equal(postRes.entry.miles, 14.2);
});

test('Job Materials & Job Costing compute integer cents and accept writes', async () => {
  const app = createMockApp();
  const store = createFakeStore();
  registerRosFieldWorkflowsRoutes(app, { enabled: true, store });

  const mats = await app.handlers.get('GET /ros/jobs/:id/materials')(
    { params: { id: '50' }, query: { project: '7', format: 'json' } },
    createMockReply()
  );
  assert.equal(mats.ok, true);
  assert.equal(mats.supply_order.ready, true);
  assert.equal(mats.supply_order.item_count, 1);

  const added = await app.handlers.get('POST /ros/jobs/:id/materials')(
    { params: { id: '50' }, query: { format: 'json' }, body: { project: 7, item: 'Drip Edge', qty: 12, unit: 'pcs' } },
    createMockReply()
  );
  assert.equal(added.ok, true);

  const costing = await app.handlers.get('GET /ros/jobs/:id/costing')(
    { params: { id: '50' }, query: { project: '7', format: 'json' } },
    createMockReply()
  );
  assert.equal(costing.ok, true);
  assert.equal(costing.summary.quoted_cents, 450000);
  assert.equal(costing.summary.total_cost_cents, 210000);
  assert.equal(costing.summary.profit_cents, 240000);

  const exp = await app.handlers.get('POST /ros/jobs/:id/costing')(
    { params: { id: '50' }, query: { format: 'json' }, body: { project: 7, category: 'materials', amount_dollars: '125.50', vendor: 'ABC Supply' } },
    createMockReply()
  );
  assert.equal(exp.ok, true);
  assert.equal(exp.expense.amount_cents, 12550);
});

test('Job Checklist, Proposal, Invoice & Record Payment workflows', async () => {
  const app = createMockApp();
  const store = createFakeStore();
  registerRosFieldWorkflowsRoutes(app, { enabled: true, store });

  const cl = await app.handlers.get('GET /ros/jobs/:id/checklist')(
    { params: { id: '50' }, query: { project: '7', format: 'json' } },
    createMockReply()
  );
  assert.equal(cl.ok, true);
  assert.equal(cl.checklist.completed_count, 2);

  const clPost = await app.handlers.get('POST /ros/jobs/:id/checklist')(
    { params: { id: '50' }, query: { format: 'json' }, body: { project: 7, item_id: 'after_photos', done: 'true' } },
    createMockReply()
  );
  assert.equal(clPost.ok, true);

  const prop = await app.handlers.get('GET /ros/jobs/:id/proposal')(
    { params: { id: '50' }, query: { project: '7', format: 'json' } },
    createMockReply()
  );
  assert.equal(prop.ok, true);
  assert.equal(prop.proposal.options[0].total_cents, 450000);
  assert.equal(prop.proposal.options[0].can_approve, true);

  const inv = await app.handlers.get('GET /ros/jobs/:id/invoice')(
    { params: { id: '50' }, query: { project: '7', format: 'json' } },
    createMockReply()
  );
  assert.equal(inv.ok, true);
  assert.equal(inv.invoice.balance_due_cents, 300000);
  assert.match(inv.reminder.sms_text, /\$3,000\.00/);

  const pay = await app.handlers.get('POST /ros/jobs/:id/payment')(
    { params: { id: '50' }, query: { format: 'json' }, body: { project: 7, invoice_id: 301, amount_dollars: '1000.00', method: 'check', note: 'Check #1042' } },
    createMockReply()
  );
  assert.equal(pay.ok, true);
  assert.equal(pay.payment.amount_cents, 100000);
});

test('Review Request, Insurance Helper, Signature Guard & Call Log/Convert', async () => {
  const app = createMockApp();
  const store = createFakeStore();
  registerRosFieldWorkflowsRoutes(app, { enabled: true, store });

  const rev = await app.handlers.get('GET /ros/jobs/:id/review')(
    { params: { id: '50' }, query: { project: '7', format: 'json' } },
    createMockReply()
  );
  assert.equal(rev.ok, true);
  assert.equal(rev.review.ready, true);
  assert.match(rev.review.sms_text, /Hi Sam.+Gutter cleaning.+Reply STOP/);
  assert.equal(rev.review.email_body, '');
  assert.match(rev.review.sms_text, /https:\/\/g\.page\/r\/bluegrass\/review/);

  const ins = await app.handlers.get('GET /ros/jobs/:id/insurance')(
    { params: { id: '50' }, query: { project: '7', rcv: '18500', acv: '12400', deductible: '1000', format: 'json' } },
    createMockReply()
  );
  assert.equal(ins.ok, true);
  assert.equal(ins.claim.recoverable_depreciation_display, '$6,100.00');
  assert.equal(ins.claim.estimated_first_check_display, '$11,400.00');

  // Block $0 signature
  const zeroSigReply = createMockReply();
  const zeroSig = await app.handlers.get('POST /ros/jobs/:id/sign')(
    { params: { id: '50' }, query: { format: 'json' }, body: { project: 7, entity_id: 50, amount_cents: 0, signer_name: 'Sam Miller' } },
    zeroSigReply
  );
  assert.equal(zeroSig.ok, false);
  assert.equal(zeroSigReply.state.statusCode, 400);

  const okSig = await app.handlers.get('POST /ros/jobs/:id/sign')(
    { params: { id: '50' }, query: { format: 'json' }, body: { project: 7, entity_id: 50, amount_cents: 450000, signer_name: 'Sam Miller' } },
    createMockReply()
  );
  assert.equal(okSig.ok, true);
  assert.equal(okSig.signature.id, 77);

  const callLog = await app.handlers.get('GET /ros/calls/log')(
    { query: { project: '7', format: 'json' } },
    createMockReply()
  );
  assert.equal(callLog.ok, true);
  assert.equal(callLog.recent_calls.length, 1);

  const savedCall = await app.handlers.get('POST /ros/calls/log')(
    { query: { format: 'json' }, body: { project: 7, caller_name: 'Bob Ray', phone: '859-555-0188', notes: 'Siding repair' } },
    createMockReply()
  );
  assert.equal(savedCall.ok, true);
  assert.equal(savedCall.call.id, 89);

  const converted = await app.handlers.get('POST /ros/calls/convert')(
    { query: { format: 'json' }, body: { project: 7, call_id: 88, title: 'Gutter Replacement' } },
    createMockReply()
  );
  assert.equal(converted.ok, true);
  assert.equal(converted.job.id, 902);
});

test('Full 32-View Strict CSP, A11y & Zero-WSG Rubric Audit across Waves 1-4', () => {
  const files = fs.readdirSync(viewsDir).filter((f) => f.startsWith('page-') && f.endsWith('.ejs')).sort();
  assert.ok(files.length >= 32, `Expected >= 32 native ROS EJS views across Waves 1-5, found ${files.length}`);

  const allViolations = [];
  for (const file of files) {
    const html = fs.readFileSync(path.join(viewsDir, file), 'utf8');
    if (/<script(?![^>]*\bsrc\s*=)\b/i.test(html)) {
      allViolations.push(`${file}: contains <script> tag (violates strict CSP)`);
    }
    const audit = auditMarkupFor55yoContractor(html, {
      filename: file,
      forbiddenPatterns: [/Legacy Services Group/i, /\bWSG\b/],
    });
    if (!audit.passed) {
      allViolations.push(...audit.violations);
    }
  }
  assert.deepEqual(allViolations, [], `Rubric violations:\n${allViolations.join('\n')}`);
});
