/**
 * Fail-first pure tests for ROS Core Hub & Dispatch Native Pages (Wave 3: 6 pages + 1 POST action)
 * Runs without MySQL via node --test test/ui.ros-hub-pages.pure.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerRosHubPagesRoutes } from '../src/ros/ros-hub-pages-plugin.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function makeMockApp() {
  const routes = new Map();
  const app = {
    get(routePath, handler) {
      routes.set(`GET ${routePath}`, handler);
    },
    post(routePath, handler) {
      routes.set(`POST ${routePath}`, handler);
    },
  };

  async function invoke(method, routePath, { params = {}, query = {}, body = {}, headers = {} } = {}) {
    const handler = routes.get(`${method} ${routePath}`);
    assert.ok(handler, `Expected route ${method} ${routePath} to be registered`);
    const state = { statusCode: 200, payload: null, redirectUrl: null, template: null };
    const reply = {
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
        return { template: tpl, locals };
      },
    };
    const req = { method, url: routePath, params, query, body, headers, activeProject: { id: 10 } };
    const result = await handler(req, reply);
    return { state, result };
  }

  return { app, routes, invoke };
}

function makeFakeStore() {
  const renamed = [];
  return {
    renamed,
    async getTodayData() {
      return {
        project: { id: 10, name: 'Demo Trade Co' },
        jobs: [{ id: 55, title: 'Roof Repair', stage: 'scheduled', amount_cents: 450000 }],
        appointments: [{ id: 1, job_id: 55, title: 'Roof Repair', date: '2026-12-11', time_label: '08:00 - 12:00' }],
        invoices: [{ id: 801, status: 'sent', total_cents: 450000, paid_cents: 0, balance_cents: 450000, due_date: '2026-12-01' }],
        calls: [{ id: 1, caller_name: 'Sarah', outcome: 'missed', returned: false }],
        unattachedDrafts: [{ id: 9, label: 'Shingle photo' }],
      };
    },
    async getSettingsData() {
      return {
        project: { id: 10, name: 'Demo Trade Co' },
        projects: [{ id: 10, name: 'Demo Trade Co' }, { id: 11, name: 'Second Co' }],
      };
    },
    async renameBusiness(payload) {
      renamed.push(payload);
      return payload;
    },
    async getAskData() {
      return {
        jobs: [{ id: 55, title: 'Roof Repair', customer_name: 'Sarah Kim', stage: 'scheduled' }],
        contacts: [{ id: 77, name: 'Sarah Kim', phone: '859-555-0100' }],
        invoices: [{ id: 801, invoice_number: 'INV-801', customer_name: 'Sarah Kim', total_cents: 450000, balance_cents: 450000 }],
      };
    },
    async getGrowData() {
      return { advancedTools: [] };
    },
    async getPortalJobData({ jobId }) {
      if (jobId === 999) return null;
      return {
        companyProfile: { name: 'Demo Trade Co' },
        customer: { name: 'Sarah Kim', phone: '859-555-0100' },
        job: { id: jobId, title: 'Roof Repair', stage: 'scheduled', address: '123 Main St' },
        invoices: [{ id: 801, invoice_number: 'INV-801', status: 'sent', total_cents: 450000, paid_cents: 0, balance_cents: 450000 }],
      };
    },
    async getScheduleData() {
      return {
        events: [{ id: 1, job_id: 55, title: 'Roof Repair', customer_name: 'Sarah Kim', address: '123 Main St', date: '2026-12-11', time_label: '08:00 - 12:00' }],
        jobs: [],
      };
    },
  };
}

test('Flag OFF: registerRosHubPagesRoutes mounts 0 routes', () => {
  const { app, routes } = makeMockApp();
  const out = registerRosHubPagesRoutes(app, { enabled: false, store: makeFakeStore() });
  assert.equal(out.mounted, false);
  assert.deepEqual(out.routes, []);
  assert.equal(routes.size, 0);
});

test('Today page links KPIs to native /ros/* pages', async () => {
  const { app, invoke } = makeMockApp();
  registerRosHubPagesRoutes(app, { enabled: true, store: makeFakeStore() });

  const { result: json } = await invoke('GET', '/ros/today', { query: { project: '10', format: 'json' } });
  const byId = Object.fromEntries(json.kpis.map((k) => [k.id, k]));
  assert.equal(byId.money_waiting.href, '/ros/money/invoices?project=10');
  assert.equal(byId.jobs_today.href, '/ros/schedule?project=10');
  assert.equal(byId.missed_calls.href, '/ros/calls?project=10');
  assert.equal(byId.unattached_drafts.href, '/ros/capture?project=10');
});

test('Settings page renders business switcher and renames business cleanly', async () => {
  const { app, invoke } = makeMockApp();
  const store = makeFakeStore();
  registerRosHubPagesRoutes(app, { enabled: true, store });

  const { result: json } = await invoke('GET', '/ros/settings', { query: { project: '10', format: 'json' } });
  assert.equal(json.businesses.length, 2);

  const { state: post } = await invoke('POST', '/ros/settings/business', {
    query: { project: '10' },
    body: { name: 'Bluegrass Roofing' },
  });
  assert.equal(post.statusCode, 303);
  assert.equal(store.renamed.length, 1);
  assert.equal(store.renamed[0].name, 'Bluegrass Roofing');

  const { state: bad } = await invoke('POST', '/ros/settings/business', {
    query: { project: '10' },
    body: { name: '   ' },
  });
  assert.equal(bad.statusCode, 400);
});

test('Ask page searches live jobs/customers/invoices and links to native routes', async () => {
  const { app, invoke } = makeMockApp();
  registerRosHubPagesRoutes(app, { enabled: true, store: makeFakeStore() });

  const { result: json } = await invoke('GET', '/ros/ask', { query: { project: '10', q: 'roof', format: 'json' } });
  assert.equal(json.results.jobs.length, 1);
  assert.equal(json.results.jobs[0].href, '/ros/jobs/55?project=10');
});

test('Grow, Job Portal Preview, and Morning Dispatch Sheet render cleanly', async () => {
  const { app, invoke } = makeMockApp();
  registerRosHubPagesRoutes(app, { enabled: true, store: makeFakeStore() });

  const { result: grow } = await invoke('GET', '/ros/grow', { query: { project: '10', format: 'json' } });
  assert.equal(grow.primary_doors.length, 3);

  const { result: portal } = await invoke('GET', '/ros/jobs/:id/portal', { params: { id: '55' }, query: { project: '10', format: 'json' } });
  assert.equal(portal.portal.balance_due_cents, 450000);

  const { state: missPortal } = await invoke('GET', '/ros/jobs/:id/portal', { params: { id: '999' }, query: { project: '10' } });
  assert.equal(missPortal.statusCode, 404);

  const { result: dispatch } = await invoke('GET', '/ros/schedule/dispatch', { query: { project: '10', date: '2026-12-11', format: 'json' } });
  assert.equal(dispatch.stop_count, 1);
  assert.equal(dispatch.stops[0].job_href, '/ros/jobs/55?project=10');
});

test('Static audit: all 6 Wave 3 EJS views obey strict CSP, zero WSG, and wrap native head/foot', () => {
  const views = [
    'page-today.ejs',
    'page-settings.ejs',
    'page-ask.ejs',
    'page-grow.ejs',
    'page-job-portal.ejs',
    'page-dispatch.ejs',
  ];

  for (const name of views) {
    const full = path.join(ROOT, 'views', 'ros', name);
    assert.ok(fs.existsSync(full), `Missing view ${name}`);
    const src = fs.readFileSync(full, 'utf8');
    assert.match(src, /include\('\.\.\/partials\/ros-native-head\.ejs'/, `${name} must include ros-native-head`);
    assert.match(src, /include\('\.\.\/partials\/ros-native-foot\.ejs'/, `${name} must include ros-native-foot`);
    assert.doesNotMatch(src, /<script(?![^>]*\bsrc\s*=)\b/i, `${name} must not contain inline <script>`);
    assert.doesNotMatch(src, /\son[a-z]+\s*=/i, `${name} must not contain inline on*= event handlers`);
    assert.doesNotMatch(src, /javascript:/i, `${name} must not contain javascript: URLs`);
    assert.doesNotMatch(src, /\bWSG\b|Legacy Services Group/i, `${name} must contain zero WSG references`);
    const opens = (src.match(/<%/g) || []).length;
    const closes = (src.match(/%>/g) || []).length;
    assert.equal(opens, closes, `${name} has unbalanced EJS tags`);
  }
});
