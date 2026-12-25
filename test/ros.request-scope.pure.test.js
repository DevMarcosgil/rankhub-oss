import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { installRosRequestScope } from '../src/ros/ros-request-scope.js';
import { registerRosAllRoutes } from '../src/ros/index.js';

// The parent pack resolves project membership. The child must never let a URL,
// payload, late adapter call or another request replace that decision.
const grants = ['jobs.view', 'jobs.edit', 'money.view', 'money.edit', 'documents.view', 'admin'];
async function fixture(t, options = {}) {
  const app = Fastify();
  t.after(() => app.close());
  let resolve;
  const calls = [];
  const registry = [];
  app.addHook('preHandler', async (req) => {
    const userId = Number(req.headers.actor || 4);
    const role = req.headers.role || 'member';
    req.auth = options.anonymous ? null : { workspace: { id: 7 }, user: { id: userId, role }, kind: 'session' };
    req.apps = new Set(options.apps ?? ['field', 'crm', 'books', 'pm']);
    req.packScope = { userId, workspaceId: 7, projectId: 12, canMoney: true, ...options.scope };
  });
  app.get('/classic', async () => ({ ok: true }));
  await app.register(async (ros) => {
    resolve = installRosRequestScope(ros, {
      permissionsFor: async () => new Set(options.permissions ?? grants),
      can: (auth, permission) => permission === 'read' || auth.user.role !== 'viewer',
      rosContext: async () => options.seat ?? null,
      gateDecision: ({ level, method }) => level === 'full' || (level === 'view' && method === 'GET')
        ? 'allow' : level === 'view' ? 'view-only' : 'not-found',
      areaDecision: () => options.transactions ?? 'legacy',
      canSeeJob: async () => options.assigned ?? true,
      one: async (_sql, [id, workspaceId, projectId]) => id === 25 && workspaceId === 7 && projectId === 12 ? { id } : null,
    });
    const handler = async (req) => {
      calls.push(req.auth.user.id);
      await options.wait?.(req.auth.user.id);
      return { ...resolve(req.query.lookup || { projectId: req.activeProject.id }), active: req.activeProject.id };
    };
    if (options.suite) {
      // Real routes and method templates, with no database access or writes.
      ros.addHook('onRoute', (route) => {
        if (route.method !== 'HEAD') registry.push({ method: route.method, url: route.url.replace(':id', '25') });
        route.handler = handler;
      });
      registerRosAllRoutes(ros, { enabled: true });
      return;
    }
    for (const path of ['/ros/jobs', '/ros/jobs/:id', '/api/ros/v2/jobs/:id', '/ros/service-plans', '/api/ros/v2/money', '/api/ros/v2/schedule', '/ros/capture',
      '/api/ros/v2/recurring/plans', '/api/ros/v2/jobs/:id/change-orders', '/api/ros/v2/customers/maintenance-reminders',
      '/api/ros/v2/timecards/summary', '/api/ros/v2/unclassified']) ros.get(path, handler);
    for (const path of ['/api/ros/v2/recurring/plans', '/api/ros/v2/customers/maintenance-reminder',
      '/api/ros/v2/jobs/:id/change-orders', '/api/ros/v2/jobs/:id/notes', '/api/ros/businesses/rename',
      '/api/ros/v2/payments/record', '/api/ros/books/quick-setup', '/api/ros/v2/timecards/clock', '/api/ros/v2/schedule/weather-delay']) ros.post(path, handler);
  });
  return {
    calls, resolve, registry,
    get: (url, headers) => app.inject({ url, headers }),
    post: (url, payload = {}, headers) => app.inject({ method: 'POST', url, payload: { project: 12, ...payload }, headers }),
  };
}

test('every native page and API has an explicit permission policy and requires authentication', async (t) => {
  const owner = await fixture(t, { suite: true, apps: ['field', 'crm', 'books', 'pm', 'seo'],
    permissions: [...grants, 'time.edit', 'documents.edit', 'books.view', 'books.edit', 'books.close', 'properties.view', 'properties.edit'] });
  const guest = await fixture(t, { suite: true, anonymous: true });
  assert.ok(owner.registry.length >= 66);
  for (const { method, url } of owner.registry) {
    const request = (client) => method === 'POST' ? client.post(url, {}, { role: 'owner' }) : client.get(url, { role: 'owner' });
    assert.equal((await request(owner)).statusCode, 200, method + ' ' + url);
    assert.equal((await request(guest)).statusCode, 401, method + ' ' + url);
  }
  assert.deepEqual(guest.calls, []);
});

test('overlapping users on the same project keep their own role, actor and default project', async (t) => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await fixture(t, { wait: async (id) => {
    if (id === 5) { entered.resolve(); await release.promise; }
  } });
  const first = f.get('/api/ros/v2/schedule', { actor: '5', role: 'viewer' }).then((r) => r.json());
  await Promise.race([entered.promise, first.then(() => assert.fail('first handler did not start'))]);
  const second = await f.get('/api/ros/v2/schedule?project=12', { actor: '9', role: 'admin' });
  release.resolve();
  const a = await first;
  assert.deepEqual([a.workspaceId, a.projectId, a.active, a.userId, a.role], [7, 12, 12, 5, 'viewer']);
  assert.equal(a.canEditJobs, false);
  assert.equal(second.json().userId, 9);
  assert.equal(second.json().role, 'admin');
  assert.throws(() => f.resolve(12), { statusCode: 403 });
});

test('unauthenticated, invalid, mismatched and unclassified requests do not reach a handler', async (t) => {
  const guest = await fixture(t, { anonymous: true });
  assert.equal((await guest.get('/api/ros/v2/money')).statusCode, 401);
  assert.equal((await guest.get('/classic')).statusCode, 200);
  const empty = await fixture(t, { scope: { projectId: null } });
  assert.equal((await empty.get('/api/ros/v2/schedule')).statusCode, 404);
  const f = await fixture(t);
  for (const query of ['project=13', 'project=12&project=12', 'project=abc', 'project_id=16']) {
    assert.equal((await f.get('/api/ros/v2/schedule?' + query)).statusCode, 404);
  }
  assert.equal((await f.post('/api/ros/v2/jobs/25/notes?project=14')).statusCode, 404);
  assert.equal((await f.post('/api/ros/v2/jobs/25/notes', { project: 42 })).statusCode, 404);
  assert.equal((await f.get('/api/ros/v2/unclassified')).statusCode, 404);
  assert.deepEqual(f.calls, []);
  assert.equal((await f.get('/api/ros/v2/schedule?lookup=13')).statusCode, 404);
});

test('team permissions gate amount-bearing views and changes without blocking unpriced service visits', async (t) => {
  const f = await fixture(t, { permissions: ['jobs.view', 'jobs.edit'], scope: { canMoney: false } });
  for (const url of ['/ros/jobs/25', '/api/ros/v2/money', '/api/ros/v2/jobs/25/change-orders']) {
    assert.equal((await f.get(url)).statusCode, 403);
  }
  for (const url of ['/ros/service-plans', '/api/ros/v2/recurring/plans', '/api/ros/v2/customers/maintenance-reminders']) {
    assert.equal((await f.get(url)).json().canMoney, false);
  }
  assert.equal((await f.post('/api/ros/v2/recurring/plans', { price_cents: 500 })).statusCode, 403);
  assert.equal((await f.post('/api/ros/v2/recurring/plans', { price_cents: null })).statusCode, 200);
  assert.equal((await f.post('/api/ros/v2/customers/maintenance-reminder')).statusCode, 200);
  const readOnly = await fixture(t, { permissions: ['jobs.view', 'money.view'] });
  assert.equal((await readOnly.get('/api/ros/v2/jobs/25/change-orders')).statusCode, 200);
  assert.equal((await readOnly.post('/api/ros/v2/jobs/25/change-orders')).statusCode, 403);
  assert.equal((await readOnly.post('/api/ros/v2/customers/maintenance-reminder')).statusCode, 403);
});

test('workspace, entitlement, granular payment and ROS seat restrictions all apply to direct routes', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.post('/api/ros/v2/jobs/25/notes', {}, { role: 'viewer' })).statusCode, 403);
  assert.equal((await f.post('/api/ros/businesses/rename')).statusCode, 403);
  assert.equal((await f.post('/api/ros/businesses/rename', {}, { role: 'owner' })).statusCode, 200);
  assert.equal((await f.post('/api/ros/books/quick-setup')).statusCode, 403);
  const noCrm = await fixture(t, { apps: ['field'] });
  assert.equal((await noCrm.get('/ros/service-plans')).statusCode, 403);
  const noPayments = await fixture(t, { transactions: false });
  assert.equal((await noPayments.post('/api/ros/v2/payments/record')).statusCode, 403);
  const seated = await fixture(t, { seat: { access: { schedule: 'view', jobs: 'hidden', money: 'full' }, approvals: { payments: false } } });
  assert.equal((await seated.get('/ros/jobs/25')).statusCode, 404);
  assert.equal((await seated.get('/ros/service-plans')).json().canEditJobs, false);
  assert.equal((await seated.post('/api/ros/v2/recurring/plans')).statusCode, 403);
  assert.equal((await seated.post('/api/ros/v2/payments/record')).statusCode, 403);
});

test('job references must belong to the resolved project and be visible to the actor', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.post('/api/ros/v2/jobs/25/notes')).statusCode, 200);
  assert.equal((await f.post('/api/ros/v2/jobs/26/notes')).statusCode, 404);
  assert.equal((await f.post('/api/ros/v2/customers/maintenance-reminder', { job_id: 26 })).statusCode, 404);
  const limited = await fixture(t, { permissions: [...grants, 'jobs.assigned_only'], assigned: false });
  assert.equal((await limited.post('/api/ros/v2/jobs/25/notes')).statusCode, 404);
  assert.equal((await limited.post('/api/ros/v2/schedule/weather-delay', { job_id: 25 })).statusCode, 404);
  assert.equal((await limited.post('/api/ros/v2/schedule/weather-delay')).statusCode, 403);
  assert.deepEqual(limited.calls, []);
});

test('crew can reopen visible jobs without a costing grant; protected price and write flags reach the adapter', async (t) => {
  const f = await fixture(t, {
    permissions: ['jobs.view', 'documents.view', 'time.edit', 'jobs.assigned_only'],
    seat: { role: { jobScope: 'assigned', costData: false }, access: { jobs: 'full', schedule: 'view', capture: 'full' } },
  });
  for (const path of ['/ros/jobs', '/ros/jobs/25', '/api/ros/v2/jobs/25', '/api/ros/v2/schedule', '/ros/capture', '/ros/service-plans', '/api/ros/v2/timecards/summary']) {
    const result = await f.get(path);
    assert.equal(result.statusCode, 200, path);
    assert.equal(result.json().canMoney, false);
    assert.equal(result.json().canEditMoney, false);
    assert.equal(result.json().canEditJobs, false);
  }
  assert.equal((await f.post('/api/ros/v2/jobs/25/notes')).statusCode, 403);
  assert.equal((await f.post('/api/ros/v2/timecards/clock', { job_id: 25 })).json().canManageTeam, false);
  assert.equal((await f.post('/api/ros/v2/timecards/clock', { job_id: 25, worker_name: 'Other worker' })).statusCode, 403);
});

test('linked ROS reads honor hidden apps, assignments, property permissions and payment areas', async (t) => {
  const hidden = await fixture(t, { suite: true, seat: { access: { calls: 'hidden', jobs: 'view' } } });
  assert.equal((await hidden.get('/ros/messages')).statusCode, 404);
  const assigned = await fixture(t, { suite: true, permissions: [...grants, 'jobs.assigned_only'] });
  for (const url of ['/ros/messages', '/ros/pipeline', '/ros/estimates', '/ros/customers/25', '/ros/money/eod']) {
    assert.equal((await assigned.get(url)).statusCode, 403, url);
  }
  const noBooks = await fixture(t, { suite: true, apps: ['crm', 'field', 'pm'] });
  assert.equal((await noBooks.get('/ros/approvals')).statusCode, 403);
  for (const url of ['/ros/money/1099', '/ros/money/tax-pack']) assert.equal((await noBooks.get(url)).statusCode, 403);
  const granular = await fixture(t, { suite: true, transactions: false });
  assert.equal((await granular.get('/ros/money/eod')).statusCode, 403);
  for (const f of [hidden, assigned, noBooks, granular]) assert.deepEqual(f.calls, []);
});

test('financial forms reflect the same grants as their write endpoints', async (t) => {
  const limited = await fixture(t, { seat: { access: { money: 'full' }, approvals: { payments: false } } });
  const view = await limited.get('/api/ros/v2/money');
  assert.equal(view.statusCode, 200);
  assert.equal(view.json().canRecordPayment, false);
  assert.equal(view.json().canStartBooks, false);
  const full = await fixture(t, { permissions: [...grants, 'books.close'] });
  const permitted = (await full.get('/api/ros/v2/money')).json();
  assert.equal(permitted.canRecordPayment, true);
  assert.equal(permitted.canStartBooks, true);
});

test('gallery requires both apps and document access, link changes require money editing', async t => {
  const noDocs = await fixture(t, { suite: true, permissions: ['jobs.view'] });
  const noCrm = await fixture(t, { suite: true, apps: ['field'] });
  const limited = await fixture(t, { suite: true, permissions: ['jobs.view', 'documents.view', 'money.view'] });
  const assigned = await fixture(t, { suite: true, permissions: ['jobs.view', 'documents.view', 'jobs.assigned_only'] });
  for (const client of [noDocs, noCrm]) assert.equal((await client.get('/ros/capture/gallery')).statusCode, 403);
  assert.equal((await limited.post('/ros/estimates/instant/25/status')).statusCode, 403);
  assert.equal((await assigned.get('/ros/capture/gallery')).statusCode, 200);
});

test('crew can file their draft on an assigned job only with edit access to documents', async (t) => {
  const path = '/api/ros/v2/capture/attach';
  const permissions = ['jobs.view', 'jobs.assigned_only', 'documents.edit', 'documents.view'];
  const assigned = await fixture(t, { suite: true, permissions });
  assert.equal((await assigned.post(path, { job_id: 25, draft_id: 10 })).statusCode, 200);
  assert.equal((await assigned.post(path, { job_id: 26, draft_id: 10 })).statusCode, 404);
  const view = await fixture(t, { suite: true, permissions: permissions.filter(g => g !== 'documents.edit') });
  assert.equal((await view.post(path, { job_id: 25, draft_id: 10 })).statusCode, 403);
  assert.equal((await view.get('/ros/capture')).json().canAttachDraft, false);
});

test('starting a CRM invoice requires a visible job, financial and document access and an authorized seat', async t => {
  const permissions = [...grants, 'documents.edit'];
  const url = '/ros/jobs/25/invoice/start';
  const allowed = await fixture(t, { suite:true, permissions });
  assert.equal((await allowed.post(url)).statusCode, 200);
  assert.equal((await allowed.get('/ros/jobs/25/invoice')).json().canStartInvoice, true);
  assert.equal((await allowed.post('/ros/jobs/26/invoice/start')).statusCode, 404);
  assert.equal((await allowed.post(url,{project:13})).statusCode,404);
  const restrictions = [
    { apps:['field'] }, { apps:['crm'] }, { transactions:false }, { scope:{canMoney:false} },
    { seat:{ access:{jobs:'full',money:'view'}, approvals:{payments:true} } },
    { seat:{ access:{jobs:'full',money:'full'}, approvals:{payments:false} } },
    ...['money.edit','documents.edit','jobs.view'].map(p=>({permissions:permissions.filter(g=>g!==p)})),
  ];
  for(const restriction of restrictions){
    const denied = await fixture(t,{ suite:true, permissions, ...restriction });
    assert.equal((await denied.post(url)).statusCode, 403);
    assert.deepEqual(denied.calls, []);
    const view = await denied.get('/ros/jobs/25/invoice');
    if(view.statusCode===200) assert.equal(view.json().canStartInvoice,false);
  }
});

test('the invoice start redirect reopens a draft without claiming or prompting for a payment', async t => {
  const { registerRosFieldWorkflowsRoutes } = await import('../src/ros/ros-field-workflows-plugin.js');
  const app = Fastify();
  t.after(() => app.close());
  let draftId = null;
  app.addHook('preHandler', async req => {
    req.packScope = { canStartInvoice: true, canRecordPayment: true };
  });
  registerRosFieldWorkflowsRoutes(app, { enabled:true, store:{
    async startJobInvoice({ project, job_id }) {
      assert.deepEqual([project, job_id], [12,25]);
      const existing = draftId !== null;
      draftId = 37;
      return { invoice_id:draftId, existing };
    },
    async getJobDetail() {
      return { job:{id:25, quoted_cents:12000}, invoices:[], draft_invoice_id:draftId };
    },
  }});
  const url = '/ros/jobs/25/invoice/start?project=12';
  const saved = await app.inject({ method:'POST', url });
  assert.equal(saved.statusCode, 303);
  assert.equal(saved.headers.location, '/ros/jobs/25/invoice?project=12');
  const page = (await app.inject(saved.headers.location + '&format=json')).json();
  assert.equal(page.has_invoice, false);
  assert.equal(page.draft_invoice_id, 37);
  assert.equal(page.reminder, null);
  const retry = await app.inject({ method:'POST', url:url+'&format=json' });
  assert.deepEqual(retry.json(), {ok:true, invoice_id:37, existing:true});
});
