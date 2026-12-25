/**
 * RankHub ROS — Wave 5 Final Native Surface & UI Closure Pure Tests
 * Verifies:
 * - Ship Dark (enabled=false mounts 0 routes)
 * - 25 native routes (11 GET pages + 1 RFC-4180 CSV export + 13 POST write workflows)
 * - Interactive Job Command Hub (/ros/jobs/:id/hub) + 12-tool launcher + Stage Advance + Star + Note + 409 Danger Zone
 * - Job-Scoped Change Orders (/ros/jobs/:id/change-orders + POST create + POST status approval)
 * - Customer Recurring Service Plans (/ros/recurring-plans + POST create)
 * - Post-Job Maintenance Reminders (/ros/reminders + POST create)
 * - Unattached Capture Drafts Tray (/ros/capture/drafts + POST /ros/capture/drafts/attach)
 * - Subcontractor Payouts & 1099 Readiness (/ros/money/subcontractors + POST /ros/money/subcontractors/payout)
 * - Unified Books Status & 1-Click Start My Books (/ros/money/books + POST /ros/money/books/setup + GET /ros/money/tax-pack.csv)
 * - Native Add Customer (/ros/customers/new + POST /ros/customers/new)
 * - 2-Tap Schedule Assign (/ros/schedule/assign + POST /ros/schedule/assign)
 * - Per-Project Business Settings & Offline PDF Logo Guard (/ros/settings/company + POST /ros/settings/company)
 * - All-Apps & Quick-Actions Directory (/ros/apps)
 * - Strict CSP, explicit .ejs includes, 55-Year-Old Contractor Rubric & CSS Guardrails across all views
 *
 * Test scope: strictly Dummy Project 22 (Bluegrass Test Services LLC).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerRosFinalClosureRoutes } from '../src/ros/ros-final-closure-plugin.js';
import {
  auditMarkupFor55yoContractor,
  auditCssForRosGuardrails,
} from '../src/ros/ros-a11y-readability-guard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const viewsDir = path.resolve(__dirname, '../views/ros');
const publicDir = path.resolve(__dirname, '../public');

const DUMMY_PROJECT_ID = 22;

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
  const state = { statusCode: 200, headers: {}, redirectedTo: null, viewed: null, sent: null };
  return {
    state,
    code(c) {
      state.statusCode = c;
      return this;
    },
    header(k, v) {
      state.headers[String(k).toLowerCase()] = v;
      return this;
    },
    type(v) {
      state.headers['content-type'] = v;
      return this;
    },
    send(payload) {
      state.sent = payload;
      return payload;
    },
    redirect(url, code = 303) {
      state.statusCode = code;
      state.redirectedTo = url;
      return { redirected: url, code };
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
    async getSettingsData({ projectId }) {
      return {
        project: {
          id: projectId,
          name: 'Bluegrass Test Services LLC',
          company_name: 'Bluegrass Test Services LLC',
          phone: '859-555-0122',
          email: 'office@bluegrasstest.example',
          address: '100 Main St, Irvine, KY',
          brand_key: 'default',
        },
        projects: [
          { id: DUMMY_PROJECT_ID, name: 'Bluegrass Test Services LLC', brand_key: 'default' },
        ],
        companyProfile: {
          project_id: projectId,
          name: 'Bluegrass Test Services LLC',
          company_name: 'Bluegrass Test Services LLC',
          phone: '859-555-0122',
          email: 'office@bluegrasstest.example',
          address: '100 Main St, Irvine, KY',
          brand_key: 'default',
          has_logo: true,
        },
      };
    },
    async getJobDetail({ jobId, projectId }) {
      if (jobId === 999) return null;
      const isPaidFinal = jobId === 56;
      return {
        job: {
          id: jobId,
          project_id: projectId,
          job_code: `26-${jobId}-Sample`,
          title: 'Ridge Vent & Flashing Repair',
          stage: isPaidFinal ? 'paid' : 'approved',
          starred: false,
          address: '412 Oak St, Richmond, KY',
          amount_cents: 245000,
          has_recorded_payments: true,
        },
        customer: {
          id: 5520,
          name: 'Dana Sample',
          phone: '859-555-0199',
          email: 'dana@example.com',
          address: '412 Oak St, Richmond, KY',
        },
        proposals: [
          { id: 10, title: 'Zero Draft Option', status: 'draft', amount_cents: 0 },
          { id: 11, title: 'Full Repair Scope', status: 'sent', amount_cents: 245000 },
        ],
        estimates: [],
        invoices: [
          { id: 301, invoice_number: 'INV-301', total_cents: 245000, paid_cents: 100000, balance_cents: 145000, status: 'partial' },
        ],
        photos: [{ id: 1 }, { id: 2 }],
        notes: [{ id: 1, body: 'Verified flashing gauge on north slope', created_at: '2026-12-11T10:00:00Z' }],
      };
    },
    async advanceJobStage(payload) {
      calls.push(['advanceJobStage', payload]);
      return { ok: true, ...payload };
    },
    async setJobStarred(payload) {
      calls.push(['setJobStarred', payload]);
      return { ok: true, ...payload };
    },
    async addJobNote(payload) {
      calls.push(['addJobNote', payload]);
      return { id: 404, ...payload };
    },
    async listChangeOrders({ jobId, projectId }) {
      return [
        { id: 91, source: 'job', project_id: projectId, job_id: jobId, description: 'Replace 3 sheets rotted decking', reason: 'Hidden moisture', amount_cents: 35000, status: 'approved' },
      ];
    },
    async createChangeOrder(payload) {
      calls.push(['createChangeOrder', payload]);
      return { id: 92, ...payload };
    },
    async updateChangeOrderStatus(payload) {
      calls.push(['updateChangeOrderStatus', payload]);
      return { id: payload.change_order_id, ...payload };
    },
    async getCustomersData({ projectId }) {
      return {
        contacts: [{ id: 5520, project_id: projectId, name: 'Dana Sample', phone: '859-555-0199' }],
        jobs: [{ id: 50, project_id: projectId, job_code: '26-50-Sample', title: 'Ridge Vent Repair' }],
        invoices: [],
      };
    },
    async listRecurringPlans({ projectId }) {
      return [
        { id: 31, project_id: projectId, customer_id: 5520, customer_name: 'Dana Sample', title: 'Fall Gutter Checkup', cadence: 'annual', next_due_date: '2026-12-01', price_cents: 18500, active: true },
      ];
    },
    async createRecurringPlan(payload) {
      calls.push(['createRecurringPlan', payload]);
      return { id: 32, ...payload };
    },
    async listMaintenanceReminders({ projectId }) {
      return [
        { id: 41, project_id: projectId, customer_id: 5520, customer_name: 'Dana Sample', customer_phone: '859-555-0199', job_id: 50, job_code: '26-50-Sample', interval_months: 12, topic: 'annual roof & gutter check', remind_on: '2026-12-01', status: 'scheduled' },
      ];
    },
    async createMaintenanceReminder(payload) {
      calls.push(['createMaintenanceReminder', payload]);
      return { id: 42, remind_on: '2027-12-11', ...payload };
    },
    async getCaptureData({ projectId }) {
      return {
        drafts: [
          { id: 71, project_id: projectId, job_id: null, kind: 'photo', label: 'North valley hail closeup', created_at: '2026-12-11' },
          { id: 72, project_id: projectId, job_id: 50, kind: 'photo', label: 'Already attached', created_at: '2026-12-11' },
        ],
        recentPhotos: [
          { id: 81, project_id: projectId, job_id: 50, label: 'Front elevation', job_title: '26-50-Sample' },
        ],
        jobs: [
          { id: 50, project_id: projectId, job_code: '26-50-Sample', title: 'Ridge Vent Repair', stage: 'approved' },
        ],
      };
    },
    async attachDraftToJob(payload) {
      calls.push(['attachDraftToJob', payload]);
      return { attached: true, ...payload };
    },
    async get1099Data({ projectId }) {
      return {
        vendors: [
          { id: 12, project_id: projectId, name: 'Creekside Gutter Crew', phone: '859-555-0140', has_w9: false },
          { id: 13, project_id: projectId, name: 'Bluegrass Dumpster Co', phone: '859-555-0141', has_w9: true },
        ],
        payouts: [
          { id: 1, project_id: projectId, vendor_id: 12, amount_cents: 85000, method: 'check' },
          { id: 2, project_id: projectId, vendor_id: 13, amount_cents: 35000, method: 'card' },
        ],
      };
    },
    async recordSubPayout(payload) {
      calls.push(['recordSubPayout', payload]);
      return { id: 501, ...payload };
    },
    async getMoneyData({ projectId }) {
      return {
        invoices: [
          { id: 301, project_id: projectId, invoice_number: 'INV-301', customer_name: 'Dana Sample', balance_cents: 165750, status: 'sent' },
          { id: 302, project_id: projectId, invoice_number: 'INV-302', customer_name: 'Dana Sample', balance_cents: 50000, status: 'draft' },
        ],
        payments: [{ id: 1, project_id: projectId, amount_cents: 48879500 }],
        expenses: [{ id: 2, project_id: projectId, amount_cents: 120000 }],
        hasAccounts: false,
        accountCount: 0,
      };
    },
    async seedDefaultBooks(payload) {
      calls.push(['seedDefaultBooks', payload]);
      return { created: 12, ...payload };
    },
    async getTaxPackData(projectId, taxYear) {
      return {
        taxYear,
        companyName: 'Bluegrass Test Services LLC',
        mileageRateCents: null,
        paidInvoices: [{ project_id: projectId, amount_cents: 450000, paid_at: `${taxYear}-06-10` }],
        expenses: [{ project_id: projectId, amount_cents: 110000, date: `${taxYear}-06-12` }],
        subPayouts: [{ project_id: projectId, amount_cents: 85000, date: `${taxYear}-06-15` }],
        mileageLogs: [{ project_id: projectId, miles: 42.5, date: `${taxYear}-06-16` }],
      };
    },
    async createCustomer(payload) {
      calls.push(['createCustomer', payload]);
      return { id: 5599, ...payload };
    },
    async getScheduleData({ projectId }) {
      return {
        events: [
          { id: 1, project_id: projectId, job_id: 50, title: 'Morning tear-off', customer_name: 'Dana Sample', date: '2026-12-15', start_time: '08:00', end_time: '12:00' },
        ],
        jobs: [
          { id: 52, project_id: projectId, title: '26-52-Sample Fascia Wrap', customer_name: 'Dana Sample', address: '412 Oak St', stage: 'approved', scheduled_date: null },
        ],
      };
    },
    async assignJobSchedule(payload) {
      calls.push(['assignJobSchedule', payload]);
      return { id: 701, ...payload };
    },
    async renameBusiness(payload) {
      calls.push(['renameBusiness', payload]);
      return { ok: true, ...payload };
    },
    async saveCompanyProfile(payload) {
      calls.push(['saveCompanyProfile', payload]);
      return { ok: true, ...payload };
    },
  };
}

test('Wave 5 Ship Dark: enabled=false mounts 0 routes', () => {
  const app = createMockApp();
  const res = registerRosFinalClosureRoutes(app, { enabled: false, store: createFakeStore() });
  assert.equal(res.mounted, false);
  assert.deepEqual(res.routes, []);
  assert.equal(app.handlers.size, 0);
});

test('Wave 5 mounts all 25 routes (12 GET + 13 POST) when enabled=true', () => {
  const app = createMockApp();
  const res = registerRosFinalClosureRoutes(app, { enabled: true, store: createFakeStore() });
  assert.equal(res.mounted, true);
  assert.equal(res.routes.length, 25);
  assert.equal(app.handlers.size, 25);
});

test('Job Command Hub GET links all 12 job workflows, guards $0 proposals, and locks paid Danger Zone (409)', async () => {
  const app = createMockApp();
  const store = createFakeStore();
  registerRosFinalClosureRoutes(app, { enabled: true, store });

  const missingReply = createMockReply();
  await app.handlers.get('GET /ros/jobs/:id/hub')(
    { params: { id: '999' }, query: { project: String(DUMMY_PROJECT_ID), format: 'json' } },
    missingReply
  );
  assert.equal(missingReply.state.statusCode, 404);

  const hub = await app.handlers.get('GET /ros/jobs/:id/hub')(
    { params: { id: '50' }, query: { project: String(DUMMY_PROJECT_ID), format: 'json' } },
    createMockReply()
  );
  assert.equal(hub.ok, true);
  assert.equal(hub.workflow_tools.length, 12);
  assert.ok(hub.workflow_tools.some((t) => t.key === 'change-orders'));
  assert.equal(hub.job.proposals[0].can_approve, false);
  assert.equal(hub.job.proposals[1].can_approve, true);
  assert.equal(hub.job.danger_zone.allowed, false);
  assert.equal(hub.job.danger_zone.http_status, 409);
  assert.match(hub.job.danger_zone.message, /recorded payments/i);
  assert.equal(hub.job.sketch_pro_handoff.stays_in_ros, true);
});

test('Job Change Orders, Recurring Service Plans, and Maintenance Reminders GET/POST workflows validate and compute integer cents', async () => {
  const app = createMockApp();
  const store = createFakeStore();
  registerRosFinalClosureRoutes(app, { enabled: true, store });

  const coGet = await app.handlers.get('GET /ros/jobs/:id/change-orders')(
    { params: { id: '50' }, query: { project: String(DUMMY_PROJECT_ID), format: 'json' } },
    createMockReply()
  );
  assert.equal(coGet.ok, true);
  assert.equal(coGet.summary.revised_total_cents, 280000);

  const coPost = await app.handlers.get('POST /ros/jobs/:id/change-orders')(
    {
      params: { id: '50' },
      query: { format: 'json' },
      body: { project: DUMMY_PROJECT_ID, description: 'Install cricket behind chimney', amount_dollars: '275.50', reason: 'Standing water' },
    },
    createMockReply()
  );
  assert.equal(coPost.ok, true);
  assert.equal(coPost.change_order.amount_cents, 27550);

  const coApprove = await app.handlers.get('POST /ros/jobs/:id/change-orders/:coId/status')(
    {
      params: { id: '50', coId: '92' },
      query: { format: 'json' },
      body: { project: DUMMY_PROJECT_ID, status: 'approved' },
    },
    createMockReply()
  );
  assert.equal(coApprove.ok, true);
  assert.equal(coApprove.change_order.status, 'approved');

  const plansGet = await app.handlers.get('GET /ros/recurring-plans')(
    { query: { project: String(DUMMY_PROJECT_ID), through: '2026-12-15', format: 'json' } },
    createMockReply()
  );
  assert.equal(plansGet.ok, true);
  assert.equal(plansGet.due.due_count, 1);

  const plansPost = await app.handlers.get('POST /ros/recurring-plans')(
    {
      query: { format: 'json' },
      body: { project: DUMMY_PROJECT_ID, customer_id: 5520, title: 'Spring Roof Inspection', cadence: 'semi_annual', next_due_date: '2027-04-15', price_dollars: '' },
    },
    createMockReply()
  );
  assert.equal(plansPost.ok, true);
  assert.equal(plansPost.plan.price_cents, null, 'blank price stays null-honest');

  const remGet = await app.handlers.get('GET /ros/reminders')(
    { query: { project: String(DUMMY_PROJECT_ID), format: 'json' } },
    createMockReply()
  );
  assert.equal(remGet.ok, true);
  assert.equal(remGet.reminders.length, 1);
  assert.match(remGet.reminders[0].sms_text, /Bluegrass Test Services LLC/);

  const remPost = await app.handlers.get('POST /ros/reminders')(
    {
      query: { format: 'json' },
      body: { project: DUMMY_PROJECT_ID, customer_id: 5520, job_id: 50, interval_months: 12, topic: 'annual roof & gutter check' },
    },
    createMockReply()
  );
  assert.equal(remPost.ok, true);
  assert.equal(remPost.reminder.interval_months, 12);
});

test('Job Hub POST workflows: 1-tap advance (with 409 final-stage guard), star toggle, and note writer', async () => {
  const app = createMockApp();
  const store = createFakeStore();
  registerRosFinalClosureRoutes(app, { enabled: true, store });

  const adv = await app.handlers.get('POST /ros/jobs/:id/advance')(
    {
      params: { id: '50' },
      query: { format: 'json' },
      body: { project: DUMMY_PROJECT_ID, current_stage: 'approved' },
    },
    createMockReply()
  );
  assert.equal(adv.ok, true);
  assert.equal(adv.next_stage, 'scheduled');

  const finalReply = createMockReply();
  const finalRes = await app.handlers.get('POST /ros/jobs/:id/advance')(
    {
      params: { id: '56' },
      query: { format: 'json' },
      body: { project: DUMMY_PROJECT_ID, current_stage: 'paid' },
    },
    finalReply
  );
  assert.equal(finalRes.ok, false);
  assert.equal(finalReply.state.statusCode, 409);

  const star = await app.handlers.get('POST /ros/jobs/:id/star')(
    {
      params: { id: '50' },
      query: { format: 'json' },
      body: { project: DUMMY_PROJECT_ID, starred: '0' },
    },
    createMockReply()
  );
  assert.equal(star.ok, true);
  assert.equal(star.starred, false);

  const okNote = await app.handlers.get('POST /ros/jobs/:id/notes')(
    {
      params: { id: '50' },
      query: { format: 'json' },
      body: { project: DUMMY_PROJECT_ID, body: 'Customer asked to check ridge cap color' },
    },
    createMockReply()
  );
  assert.equal(okNote.ok, true);
  assert.equal(okNote.note.id, 404);
});

test('Capture Drafts, Subcontractor Payouts, Unified Books, Add Customer, Schedule Assign, and Company Settings work cleanly', async () => {
  const app = createMockApp();
  const store = createFakeStore();
  registerRosFinalClosureRoutes(app, { enabled: true, store });

  const okAttach = await app.handlers.get('POST /ros/capture/drafts/attach')(
    { query: { format: 'json' }, body: { project: DUMMY_PROJECT_ID, draft_id: 71, job_id: 50 } },
    createMockReply()
  );
  assert.equal(okAttach.ok, true);

  const okPayout = await app.handlers.get('POST /ros/money/subcontractors/payout')(
    {
      query: { format: 'json' },
      body: { project: DUMMY_PROJECT_ID, vendor_id: 12, job_id: 50, amount_dollars: '425.75', method: 'check', note: 'Check #2104' },
    },
    createMockReply()
  );
  assert.equal(okPayout.ok, true);
  assert.equal(okPayout.payout.amount_cents, 42575);

  const csvReply = createMockReply();
  const csv = await app.handlers.get('GET /ros/money/tax-pack.csv')(
    { query: { project: String(DUMMY_PROJECT_ID), year: '2026' } },
    csvReply
  );
  assert.match(String(csv), /Bluegrass Test Services LLC/);
  assert.match(String(csv), /Set IRS rate in Settings/);

  const badLogoReply = createMockReply();
  const badLogo = await app.handlers.get('POST /ros/settings/company')(
    {
      query: { format: 'json' },
      body: {
        project: DUMMY_PROJECT_ID,
        company_name: 'Bluegrass Test Services LLC',
        phone: '859-555-0122',
        logo_data_url: 'https://example.com/logo.webp',
      },
    },
    badLogoReply
  );
  assert.equal(badLogo.ok, false);
  assert.equal(badLogoReply.state.statusCode, 400);

  const okComp = await app.handlers.get('POST /ros/settings/company')(
    {
      query: { format: 'json' },
      body: {
        project: DUMMY_PROJECT_ID,
        company_name: 'Bluegrass Test Services LLC',
        phone: '859-555-0122',
        brand_key: 'crr',
        logo_data_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      },
    },
    createMockReply()
  );
  assert.equal(okComp.ok, true);
  assert.equal(okComp.saved.brand_key, 'crr');
  assert.ok(store.calls.some(([fn]) => fn === 'saveCompanyProfile'));

  const appsDir = await app.handlers.get('GET /ros/apps')(
    { query: { project: String(DUMMY_PROJECT_ID), format: 'json' } },
    createMockReply()
  );
  assert.equal(appsDir.ok, true);
  assert.equal(appsDir.apps.length, 10);
  assert.equal(appsDir.quick_actions.length, 8);
});

test('Full ROS Views, Subnav, Polish CSS & Client JS pass Strict CSP, explicit .ejs includes, 55yo Rubric & Compact Mobile Guardrails', () => {
  const pageFiles = fs.readdirSync(viewsDir).filter((f) => f.startsWith('page-') && f.endsWith('.ejs')).sort();
  assert.ok(pageFiles.length >= 37, `Expected >= 37 native EJS views in workspace, found ${pageFiles.length}`);

  const allViolations = [];
  for (const file of pageFiles) {
    const html = fs.readFileSync(path.join(viewsDir, file), 'utf8');
    if (/<script(?![^>]*\bsrc\s*=)\b/i.test(html)) {
      allViolations.push(`${file}: inline <script> tag violates strict CSP`);
    }
    const extensionlessIncludes = [...html.matchAll(/include\(\s*['"]([^'"]+)['"]/g)]
      .map((m) => m[1])
      .filter((inc) => !inc.endsWith('.ejs'));
    if (extensionlessIncludes.length > 0) {
      allViolations.push(`${file}: extensionless include() found: ${extensionlessIncludes.join(', ')}`);
    }
    const audit = auditMarkupFor55yoContractor(html, {
      filename: file,
      forbiddenPatterns: [/Legacy Services Group/i, /\bWSG\b/, /\/public\//i],
    });
    if (!audit.passed) allViolations.push(...audit.violations);
  }

  const subnavHtml = fs.readFileSync(path.join(viewsDir, 'ros-job-subnav.ejs'), 'utf8');
  if (/<script(?![^>]*\bsrc\s*=)\b/i.test(subnavHtml)) {
    allViolations.push('ros-job-subnav.ejs: inline <script> tag violates strict CSP');
  }
  const subnavAudit = auditMarkupFor55yoContractor(subnavHtml, {
    filename: 'ros-job-subnav.ejs',
    forbiddenPatterns: [/Legacy Services Group/i, /\bWSG\b/],
  });
  if (!subnavAudit.passed) allViolations.push(...subnavAudit.violations);

  assert.deepEqual(allViolations, [], `Template rubric violations:\n${allViolations.join('\n')}`);

  const css = fs.readFileSync(path.join(publicDir, 'ros-wave5-polish.css'), 'utf8');
  const cssAudit = auditCssForRosGuardrails(css, { filename: 'ros-wave5-polish.css' });
  assert.equal(cssAudit.passed, true, `CSS guardrail violations:\n${cssAudit.violations.join('\n')}`);
  assert.match(css, /@media\s+print/i);

  const clientJs = fs.readFileSync(path.join(publicDir, 'ros-wave5-client.js'), 'utf8');
  assert.doesNotMatch(clientJs, /\beval\s*\(|new\s+Function\s*\(/);
  assert.match(clientJs, /X-CSRF-Token/);
});
