/**
 * Fail-first pure tests for ROS Remaining Native Pages (Pieces 1–7)
 * Runs without MySQL via node --test test/ui.ros-remaining-pages.pure.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerRosRemainingPagesRoutes } from '../src/ros/ros-remaining-pages-plugin.js';
import {
  PROTECTED_CLASSIC_PATHS,
  GUARDED_RETIRED_REDIRECTS,
  isRosShellRoute,
  resolveGuardedRedirect,
  registerGuardedRosShellHooks,
} from '../src/ros/ros-shell-guarded.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function makeMockApp() {
  const routes = new Map();
  const hooks = { onRequest: [], preHandler: [] };
  const app = {
    get(routePath, handler) {
      routes.set(`GET ${routePath}`, handler);
    },
    post(routePath, handler) {
      routes.set(`POST ${routePath}`, handler);
    },
    addHook(name, fn) {
      if (!hooks[name]) hooks[name] = [];
      hooks[name].push(fn);
    },
  };

  async function invoke(method, routePath, { params = {}, query = {}, body = {}, headers = {}, cookies = {} } = {}) {
    const handler = routes.get(`${method} ${routePath}`);
    assert.ok(handler, `Expected route ${method} ${routePath} to be registered`);
    const state = { statusCode: 200, payload: null, redirectUrl: null, template: null, locals: {} };
    const reply = {
      locals: state.locals,
      code(c) {
        state.statusCode = c;
        return reply;
      },
      send(p) {
        state.payload = p;
        return p;
      },
      redirect(url, status = 302) {
        state.statusCode = status;
        state.redirectUrl = url;
        return { redirected: url, status };
      },
      view(tpl, locals) {
        state.template = tpl;
        state.locals = locals;
        return { template: tpl, locals };
      },
    };
    const req = { method, url: routePath, params, query, body, headers, cookies, activeProject: { id: 10 } };
    const result = await handler(req, reply);
    return { state, result };
  }

  return { app, routes, hooks, invoke };
}

function makeFakeStore() {
  const decidedCalls = [];
  return {
    decidedCalls,
    async getSettingsData() {
      return { project: { id: 10, name: 'Demo Trade Co' } };
    },
    async getOwnerApprovalsData({ status }) {
      const pending = [
        { id: 101, status: 'pending', wo_title: 'Replace Roof Flashing', property_name: 'Oak Manor', owner_name: 'Jane Doe', amount_cents: 145000, job_id: 55 },
        { id: 102, status: 'pending', wo_title: 'Unpriced Inspection', property_name: 'Pine Lot', owner_name: 'Bob Lee', amount_cents: 0, job_id: 56 },
      ];
      const history = [
        { id: 99, status: 'approved', wo_title: 'Gutter Repair', property_name: 'Oak Manor', owner_name: 'Jane Doe', amount_cents: 45000, decided_at: '2026-12-10T14:00:00Z', decision_note: 'Proceed' },
      ];
      const items = status === 'pending' ? pending : status === 'all' ? [...pending, ...history] : history.filter((h) => h.status === status);
      return {
        items,
        history,
        counts: { pending: 2, approved: 1, declined: 0, expired: 0, all: 3 },
        permissions: { canView: true, canMoney: true, canDecide: true },
      };
    },
    async decideOwnerApproval(payload) {
      decidedCalls.push(payload);
      return { id: payload.approval_id, status: payload.decision === 'approve' ? 'approved' : 'declined', signature_saved: Boolean(payload.signature_data_url) };
    },
    async getPipelineData() {
      return {
        pipelines: [{ id: 1, name: 'Roofing Sales' }],
        activePipeline: { id: 1, name: 'Roofing Sales' },
        stages: [
          { id: 10, name: 'Qualified' },
          { id: 11, name: 'Won' },
        ],
        deals: [
          { id: 501, stage_id: 10, title: 'Metal Roof Replacement', contact_id: 77, contact_name: 'Sarah Kim', amount_cents: 850000, status: 'open' },
          { id: 502, stage_id: 10, title: 'Storm Inspection', contact_id: 78, contact_name: 'Tom Ray', amount_cents: null, status: 'open' },
          { id: 503, stage_id: 11, title: 'Flat Roof Coating', contact_id: 77, contact_name: 'Sarah Kim', amount_cents: 320000, status: 'won' },
        ],
      };
    },
    async listEstimatesData() {
      return {
        estimates: [{ id: 201, invoice_number: 'EST-201', title: 'Shingle Estimate', customer_name: 'Sarah Kim', status: 'sent', total_cents: 410000, field_job_id: 55 }],
        proposals: [{ id: 202, invoice_number: 'PROP-202', title: 'Commercial TPO Proposal', customer_name: 'Oak Manor', status: 'draft', total_cents: 1250000, field_job_id: 56 }],
        fieldProposals: [{ id: 203, job_code: 'JOB-55', title: 'Field Roof Draft', customer_name: 'Sarah Kim', status: 'draft', amount_cents: 95000, job_id: 55 }],
      };
    },
    async getMessagesData({ conversationId }) {
      const conversations = [
        { id: 301, contact_id: 77, contact_name: 'Sarah Kim', channel: 'sms', unread: true, snippet: 'Can crew arrive at 9am?', last_message_at: '2026-12-11T09:00:00Z' },
        { id: 302, contact_id: 78, contact_name: 'Tom Ray', channel: 'email', unread: false, snippet: 'Thanks for the estimate', last_message_at: '2026-12-10T16:30:00Z' },
      ];
      const selected = conversations.find((c) => c.id === conversationId) || conversations[0];
      return {
        conversations,
        selectedConversation: selected,
        messages: [
          { id: 9001, direction: 'inbound', channel: selected.channel, body: selected.snippet, created_at: selected.last_message_at },
        ],
      };
    },
    async getCustomerDetail({ contactId }) {
      if (contactId === 9999) return null;
      return {
        contact: { id: contactId, name: 'Sarah Kim', phone: '859-555-0100', email: 'sarah@example.com', address: '123 Main St' },
        jobs: [
          { id: 55, job_code: 'JOB-55', title: 'Roof Repair', stage: 'scheduled', amount_cents: 410000 },
          { id: 56, job_code: 'JOB-56', title: 'Gutter Clean', stage: 'paid', amount_cents: 25000 },
        ],
        invoices: [
          { id: 801, invoice_number: 'INV-801', status: 'partial', total_cents: 410000, paid_cents: 200000, balance_cents: 210000, field_job_id: 55 },
        ],
      };
    },
    async getTaxPackData() {
      return {
        companyName: 'Demo Trade Co',
        paidInvoices: [{ id: 1, paid_cents: 500000, total_cents: 500000, paid_at: '2026-06-15' }],
        expenses: [{ id: 2, amount_cents: 120000, category: 'materials', date: '2026-06-20' }],
        subPayouts: [],
        mileageLogs: [{ id: 3, miles: 120, date: '2026-06-22' }],
        mileageRateCents: null,
      };
    },
    async get1099Data() {
      return {
        vendors: [{ id: 401, name: 'Ace Roofing Sub LLC', w9_on_file: false }],
        payouts: [{ id: 1, vendor_id: 401, amount_cents: 75000, paid_at: '2026-07-01' }],
      };
    },
    async listPayments() {
      return [
        { id: 701, amount_cents: 150000, method: 'check', paid_at: '2026-12-11T10:00:00Z' },
        { id: 702, amount_cents: 50000, method: 'cash', paid_at: '2026-12-11T11:30:00Z' },
      ];
    },
  };
}

test('Flag OFF: registerRosRemainingPagesRoutes mounts 0 routes and guarded shell mounts 0 hooks', () => {
  const { app, routes, hooks } = makeMockApp();
  const r1 = registerRosRemainingPagesRoutes(app, { enabled: false, store: makeFakeStore() });
  const r2 = registerGuardedRosShellHooks(app, { enabled: false });
  assert.equal(r1.mounted, false);
  assert.deepEqual(r1.routes, []);
  assert.equal(routes.size, 0);
  assert.equal(r2.mounted, false);
  assert.equal(hooks.onRequest.length, 0);
  assert.equal(hooks.preHandler.length, 0);
});

test('Piece 1: Owner Approvals renders pending + history, blocks $0 approvals, and records decisions + signature', async () => {
  const { app, invoke } = makeMockApp();
  const store = makeFakeStore();
  registerRosRemainingPagesRoutes(app, { enabled: true, store });

  const { result: json } = await invoke('GET', '/ros/approvals', { query: { project: '10', status: 'pending', format: 'json' } });
  assert.equal(json.counts.pending, 2);
  assert.equal(json.counts.approved, 1);
  assert.equal(json.items[0].can_decide_row, true);
  assert.equal(json.items[1].zero_dollar_blocked, true);
  assert.equal(json.items[1].can_decide_row, false);
  assert.equal(json.history.length, 1);

  const { state: postState } = await invoke('POST', '/ros/approvals/:id/decide', {
    params: { id: '101' },
    query: { project: '10' },
    body: {
      decision: 'approve',
      note: 'Approved by owner',
      signer_name: 'Jane Doe',
      signature_data_url: 'data:image/png;base64,AAAA',
    },
  });
  assert.equal(postState.statusCode, 303);
  assert.equal(store.decidedCalls.length, 1);
  assert.equal(store.decidedCalls[0].decision, 'approve');
  assert.equal(store.decidedCalls[0].signer_name, 'Jane Doe');

  const { state: badState } = await invoke('POST', '/ros/approvals/:id/decide', {
    params: { id: '101' },
    body: { decision: 'maybe' },
  });
  assert.equal(badState.statusCode, 400);
});

test('Piece 1: Owner Approvals enforces canView=false (403) and canMoney=false masking', async () => {
  const { app, invoke } = makeMockApp();
  const store = {
    ...makeFakeStore(),
    async getOwnerApprovalsData() {
      return {
        items: [{ id: 101, status: 'pending', wo_title: 'Leak Fix', amount_cents: 90000 }],
        history: [],
        counts: { pending: 1, approved: 0, declined: 0, expired: 0, all: 1 },
        permissions: { canView: true, canMoney: false, canDecide: false },
      };
    },
  };
  registerRosRemainingPagesRoutes(app, { enabled: true, store });

  const { result: masked } = await invoke('GET', '/ros/approvals', { query: { format: 'json' } });
  assert.equal(masked.items[0].amount_cents, null);
  assert.equal(masked.items[0].amount_display, 'Hidden');
  assert.equal(masked.items[0].can_decide_row, false);

  const { app: app2, invoke: invoke2 } = makeMockApp();
  registerRosRemainingPagesRoutes(app2, {
    enabled: true,
    store: {
      async getOwnerApprovalsData() {
        return { items: [], history: [], permissions: { canView: false, canMoney: false, canDecide: false } };
      },
    },
  });
  const { state: forbidden } = await invoke2('GET', '/ros/approvals');
  assert.equal(forbidden.statusCode, 403);
});

test('Piece 2: Pipeline computes open/won integer cents and links deals to /ros/customers/:id', async () => {
  const { app, invoke } = makeMockApp();
  registerRosRemainingPagesRoutes(app, { enabled: true, store: makeFakeStore() });

  const { result: json } = await invoke('GET', '/ros/pipeline', { query: { project: '10', format: 'json' } });
  assert.equal(json.open_count, 2);
  assert.equal(json.open_total_cents, 850000);
  assert.equal(json.won_count, 1);
  assert.equal(json.won_total_cents, 320000);
  assert.equal(json.stages[0].deals[0].contact_href, '/ros/customers/77?project=10');
  assert.equal(json.stages[0].deals[1].amount_display, 'Not priced');
});

test('Piece 3: Estimates combines CRM estimates, CRM proposals, and field drafts with kind filter', async () => {
  const { app, invoke } = makeMockApp();
  registerRosRemainingPagesRoutes(app, { enabled: true, store: makeFakeStore() });

  const { result: all } = await invoke('GET', '/ros/estimates', { query: { project: '10', format: 'json' } });
  assert.equal(all.count, 3);
  assert.equal(all.total_cents, 410000 + 1250000 + 95000);

  const { result: onlyField } = await invoke('GET', '/ros/estimates', { query: { project: '10', kind: 'field_proposal', format: 'json' } });
  assert.equal(onlyField.count, 1);
  assert.equal(onlyField.items[0].kind, 'field_proposal');
  assert.equal(onlyField.items[0].classic_href, '/field/proposals?project=10');
});

test('Piece 4: Messages returns real CRM conversations and thread messages (never empty stub)', async () => {
  const { app, invoke } = makeMockApp();
  registerRosRemainingPagesRoutes(app, { enabled: true, store: makeFakeStore() });

  const { result: json } = await invoke('GET', '/ros/messages', { query: { project: '10', c: '301', format: 'json' } });
  assert.equal(json.count, 2);
  assert.equal(json.unread_count, 1);
  assert.equal(json.selected_conversation.id, 301);
  assert.equal(json.messages.length, 1);
  assert.equal(json.messages[0].body, 'Can crew arrive at 9am?');
});

test('Piece 5: Customer Detail returns financial summary, jobs, invoices, 404 on miss, and ros-pages-plugin links /ros/customers to /ros/customers/:id', async () => {
  const { app, invoke } = makeMockApp();
  const store = makeFakeStore();
  registerRosRemainingPagesRoutes(app, { enabled: true, store });

  const { result: detail } = await invoke('GET', '/ros/customers/:id', { params: { id: '77' }, query: { project: '10', format: 'json' } });
  assert.equal(detail.contact.name, 'Sarah Kim');
  assert.equal(detail.summary.paid_total_cents, 200000);
  assert.equal(detail.summary.owed_total_cents, 210000);
  assert.equal(detail.summary.open_jobs_count, 1);

  const { state: missing } = await invoke('GET', '/ros/customers/:id', { params: { id: '9999' }, query: { project: '10' } });
  assert.equal(missing.statusCode, 404);

  const pagesPluginSrc = fs.readFileSync(path.join(ROOT, 'src', 'ros', 'ros-pages-plugin.js'), 'utf8');
  assert.match(pagesPluginSrc, /\/ros\/customers\/\$\{encodeURIComponent/, 'ros-pages-plugin.js must link /ros/customers rows to /ros/customers/:id');
});

test('Piece 6: Books/Reports Tax Pack (null-honest mileageRateCents), 1099 ($600 threshold), and EOD', async () => {
  const { app, invoke } = makeMockApp();
  registerRosRemainingPagesRoutes(app, { enabled: true, store: makeFakeStore() });

  const { result: tax } = await invoke('GET', '/ros/money/tax-pack', { query: { project: '10', year: '2026', format: 'json' } });
  assert.equal(tax.tax_year, 2026);
  assert.equal(tax.taxPack.totals.mileage_deduction_cents, null);

  const { result: t1099 } = await invoke('GET', '/ros/money/1099', { query: { project: '10', year: '2026', format: 'json' } });
  assert.equal(t1099.year, 2026);
  assert.ok(t1099.tracker);

  const { result: eod } = await invoke('GET', '/ros/money/eod', { query: { project: '10', date: '2026-12-11', format: 'json' } });
  assert.equal(eod.date, '2026-12-11');
  assert.ok(eod.eodSummary);
});

test('Piece 7: Guarded Shell NEVER redirects /field/job, /settings, or live Classic paths and NEVER injects locals on Classic', async () => {
  assert.equal(PROTECTED_CLASSIC_PATHS.has('/field/job'), true);
  assert.equal(PROTECTED_CLASSIC_PATHS.has('/settings'), true);
  assert.equal(resolveGuardedRedirect('/field/job?id=1'), null);
  assert.equal(resolveGuardedRedirect('/settings?project=1'), null);
  assert.equal(resolveGuardedRedirect('/settings/billing'), null);
  assert.equal(resolveGuardedRedirect('/crm/opportunities'), null);

  assert.equal(resolveGuardedRedirect('/field/owner-approvals'), '/ros/approvals');
  assert.equal(
    resolveGuardedRedirect('/field/owner-approvals', { isLivePath: (p) => p === '/field/owner-approvals' }),
    null
  );
  assert.equal(
    resolveGuardedRedirect('/field/owner-approvals', { liveToolPaths: new Set(['/field/owner-approvals']) }),
    null
  );

  assert.equal(isRosShellRoute('/ros/approvals'), true);
  assert.equal(isRosShellRoute('/library/app/jobs'), true);
  assert.equal(isRosShellRoute('/field/job'), false);
  assert.equal(isRosShellRoute('/settings'), false);
  assert.equal(isRosShellRoute('/crm/opportunities'), false);

  const { app, hooks } = makeMockApp();
  registerGuardedRosShellHooks(app, { enabled: true });

  const classicReply = { locals: {}, redirected: null, redirect(u, s) { this.redirected = { u, s }; } };
  await hooks.onRequest[0]({ method: 'GET', url: '/field/job?project=1' }, classicReply);
  await hooks.preHandler[0]({ method: 'GET', url: '/field/job?project=1', query: {}, cookies: {} }, classicReply);
  assert.equal(classicReply.redirected, null);
  assert.equal(classicReply.locals.uiShell, undefined);

  const rosReply = { locals: {} };
  await hooks.preHandler[0]({ method: 'GET', url: '/ros/pipeline?project=1', query: {}, cookies: {}, activeProject: { id: 1 } }, rosReply);
  assert.equal(rosReply.locals.uiShell, 'ros');

  const optOutReply = { locals: {} };
  await hooks.preHandler[0]({ method: 'GET', url: '/ros/pipeline?mode=classic', query: { mode: 'classic' }, cookies: {} }, optOutReply);
  assert.equal(optOutReply.locals.uiShell, undefined);

  const retiredReply = { redirected: null, redirect(u, s) { this.redirected = { u, s }; } };
  await hooks.onRequest[0]({ method: 'GET', url: '/field/owner-approvals?project=10' }, retiredReply);
  assert.deepEqual(retiredReply.redirected, { u: '/ros/approvals?project=10', s: 301 });
  assert.ok(Object.keys(GUARDED_RETIRED_REDIRECTS).length >= 1);
});

test('Static audit: all 8 new EJS views obey strict CSP, zero WSG, no nonexistent ros-v12-client.js, and wrap native head/foot', () => {
  const viewFiles = [
    'page-approvals.ejs',
    'page-pipeline.ejs',
    'page-estimates.ejs',
    'page-messages.ejs',
    'page-customer.ejs',
    'page-tax-pack.ejs',
    'page-1099.ejs',
    'page-eod-deposit.ejs',
  ];

  for (const name of viewFiles) {
    const full = path.join(ROOT, 'views', 'ros', name);
    assert.ok(fs.existsSync(full), `Missing view ${name}`);
    const src = fs.readFileSync(full, 'utf8');

    assert.match(src, /include\('\.\.\/partials\/ros-native-head\.ejs'/, `${name} must include ros-native-head`);
    assert.match(src, /include\('\.\.\/partials\/ros-native-foot\.ejs'/, `${name} must include ros-native-foot`);
    assert.doesNotMatch(src, /<script\b/i, `${name} must not contain inline <script>`);
    assert.doesNotMatch(src, /\son[a-z]+\s*=/i, `${name} must not contain inline on*= event handlers`);
    assert.doesNotMatch(src, /javascript:/i, `${name} must not contain javascript: URLs`);
    assert.doesNotMatch(src, /ros-v12-client\.js/i, `${name} must not reference nonexistent ros-v12-client.js`);
    assert.doesNotMatch(src, /\bWSG\b|Legacy Services Group/i, `${name} must contain zero WSG references`);

    const opens = (src.match(/<%/g) || []).length;
    const closes = (src.match(/%>/g) || []).length;
    assert.equal(opens, closes, `${name} has unbalanced EJS tags (${opens} vs ${closes})`);
  }
});
