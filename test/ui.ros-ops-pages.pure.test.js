/**
 * Fail-first pure tests for ROS Ops & Field Native Pages (Wave 2: 6 pages + 3 POST actions)
 * Runs without MySQL via node --test test/ui.ros-ops-pages.pure.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerRosOpsPagesRoutes } from '../src/ros/ros-ops-pages-plugin.js';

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
  const calls = { workOrders: [], clockEvents: [], equipment: [] };
  return {
    calls,
    async getSettingsData() {
      return { project: { id: 10, name: 'Demo Trade Co' } };
    },
    async getPmPropertiesData() {
      return {
        properties: [{ id: 1, name: 'Oak Manor', address: '100 Main St', status: 'active' }],
        units: [{ id: 11, property_id: 1, label: 'Unit A', status: 'occupied' }],
        openWorkOrders: [{ id: 555, job_id:55, property_id: 1, title: 'Fix Roof Leak', stage: 'scheduled' }],
      };
    },
    async createQuickWorkOrder(payload) {
      calls.workOrders.push(payload);
      return { id: 56, ...payload };
    },
    async getFollowUpJobsData() {
      return {
        companyName: 'Demo Trade Co',
        jobs: [
          { id: 55, title: 'Shingle Bid', customer_name: 'Sarah', stage: 'bid_submitted', amount_cents: 450000, bid_sent_at: '2026-12-01T10:00:00Z' },
        ],
      };
    },
    async listTimecardEntries() {
      return [
        { id: 1, job_id: 55, worker_name: 'Mike', clock_in: '2026-12-11T08:00:00Z', clock_out: '2026-12-11T12:00:00Z', note: 'Tear off' },
      ];
    },
    async recordClockEvent(payload) {
      calls.clockEvents.push(payload);
      return { id: 2, ...payload };
    },
    async listEquipment() {
      return [{ id: 1, name: 'F-250 Truck', kind: 'truck', assigned_to: 'Crew A', note: 'Good' }];
    },
    async createEquipment(payload) {
      calls.equipment.push(payload);
      return { id: 2, ...payload };
    },
    async getJobPhotoReportData({ jobId }) {
      if (jobId === 999) return null;
      return {
        job: { id: jobId, title: 'Roof Replace', address: '100 Main St' },
        companyProfile: { name: 'Demo Trade Co' },
        photos: [
          { id: 1, phase: 'before', url: '/api/v1/field/photos/1/original', caption: 'Old roof' },
          { id: 2, phase: 'after', url: '/api/v1/field/photos/2/original', caption: 'New roof' },
        ],
      };
    },
    async getCompletionData(_projectId, jobId) {
      if (jobId === 999) return null;
      const stage = jobId === 55 ? 'completed' : 'scheduled';
      return {
        company: { name: 'Demo Trade Co' },
        job: { id: jobId, title: 'Roof Replace', address: '100 Main St', stage },
        customer: { name: 'Sarah Kim' },
        completedDate: '2026-12-11',
        completedItems: [{ label: 'Magnet sweep yard', done: true }],
      };
    },
  };
}

test('Flag OFF: registerRosOpsPagesRoutes mounts 0 routes', () => {
  const { app, routes } = makeMockApp();
  const out = registerRosOpsPagesRoutes(app, { enabled: false, store: makeFakeStore() });
  assert.equal(out.mounted, false);
  assert.deepEqual(out.routes, []);
  assert.equal(routes.size, 0);
});

test('Properties page renders properties + creates quick work orders', async () => {
  const { app, invoke } = makeMockApp();
  const store = makeFakeStore();
  registerRosOpsPagesRoutes(app, { enabled: true, store });

  const { result: json } = await invoke('GET', '/ros/properties', { query: { project: '10', format: 'json' } });
  assert.equal(json.count, 1);
  assert.equal(json.open_work_orders[0].id, 555);
  assert.equal(json.open_work_orders[0].href, '/ros/jobs/55?project=10');

  const { state: post } = await invoke('POST', '/ros/properties/work-order', {
    query: { project: '10' },
    body: { property_id: 1, title: 'Replace vent boot', priority: 'urgent' },
  });
  assert.equal(post.statusCode, 303);
  assert.equal(store.calls.workOrders.length, 1);
});

test('Follow-ups page builds stale bid queue linking to native /ros/jobs/:id', async () => {
  const { app, invoke } = makeMockApp();
  registerRosOpsPagesRoutes(app, { enabled: true, store: makeFakeStore() });

  const { result: json } = await invoke('GET', '/ros/follow-ups', { query: { project: '10', days: '3', format: 'json' } });
  assert.equal(json.count, 1);
  assert.equal(json.items[0].href, '/ros/jobs/55?project=10');
});

test('Timecards page computes shift hours and records clock in/out', async () => {
  const { app, invoke } = makeMockApp();
  const store = makeFakeStore();
  registerRosOpsPagesRoutes(app, { enabled: true, store });

  const { result: json } = await invoke('GET', '/ros/timecards', { query: { project: '10', format: 'json' } });
  assert.equal(json.total_hours, 4);
  assert.equal(json.entries.length, 1);

  const { state: post } = await invoke('POST', '/ros/timecards/clock', {
    query: { project: '10' },
    body: { worker_name: 'Mike', action: 'clock_in', job_id: 55 },
  });
  assert.equal(post.statusCode, 303);
  assert.equal(store.calls.clockEvents.length, 1);
});

test('Equipment page lists assets and adds new equipment', async () => {
  const { app, invoke } = makeMockApp();
  const store = makeFakeStore();
  registerRosOpsPagesRoutes(app, { enabled: true, store });

  const { result: json } = await invoke('GET', '/ros/equipment', { query: { project: '10', format: 'json' } });
  assert.equal(json.total_count, 1);

  const { state: post } = await invoke('POST', '/ros/equipment', {
    query: { project: '10' },
    body: { name: '24ft Extension Ladder', kind: 'ladder', assigned_to: 'Crew B' },
  });
  assert.equal(post.statusCode, 303);
  assert.equal(store.calls.equipment.length, 1);
});

test('Job Photo Report and Completion Record render live job data and 404 on miss', async () => {
  const { app, invoke } = makeMockApp();
  registerRosOpsPagesRoutes(app, { enabled: true, store: makeFakeStore() });

  const { result: photo } = await invoke('GET', '/ros/jobs/:id/photo-report', { params: { id: '55' }, query: { project: '10', format: 'json' } });
  assert.equal(photo.report.total_photos, 2);
  assert.equal(photo.report.ready_to_share, true);

  const { state: missPhoto } = await invoke('GET', '/ros/jobs/:id/photo-report', { params: { id: '999' }, query: { project: '10' } });
  assert.equal(missPhoto.statusCode, 404);

  const { result: compDone } = await invoke('GET', '/ros/jobs/:id/completion', { params: { id: '55' }, query: { project: '10', format: 'json' } });
  assert.equal(compDone.record.ok, true);

  const { result: compOpen } = await invoke('GET', '/ros/jobs/:id/completion', { params: { id: '56' }, query: { project: '10', format: 'json' } });
  assert.equal(compOpen.record.ok, false);
});

test('Static audit: all 6 Ops & Field EJS views obey strict CSP, zero WSG, and wrap native head/foot', () => {
  const views = [
    'page-properties.ejs',
    'page-follow-ups.ejs',
    'page-timecards.ejs',
    'page-equipment.ejs',
    'page-photo-report.ejs',
    'page-completion.ejs',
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
