import test from 'node:test';
import assert from 'node:assert/strict';
import { mountOneWaveClosure } from '../src/closure/mount-one-wave-closure.js';

function createMiniFastify() {
  const routes = [];
  const register = (method, pattern, handler) => routes.push({ method, pattern, handler });
  return {
    get: (p, h) => register('GET', p, h),
    post: (p, h) => register('POST', p, h),
    async inject({ method, url, body = {}, query = {}, headers = {}, facilityCards = [] }) {
      const [pathname] = url.split('?');
      for (const r of routes) {
        if (r.method !== method) continue;
        const keys = [];
        const regexStr = '^' + r.pattern.replace(/:([a-zA-Z0-9_]+)/g, (_, k) => {
          keys.push(k);
          return '([^/]+)';
        }) + '$';
        const m = pathname.match(new RegExp(regexStr));
        if (!m) continue;
        const params = {};
        keys.forEach((k, i) => { params[k] = m[i + 1]; });
        let statusCode = 200;
        let payload = null;
        let contentType = 'application/json';
        const reply = {
          code(c) { statusCode = c; return this; },
          type(t) { contentType = t; return this; },
          send(p) { payload = p; return this; },
        };
        await r.handler({ params, body, query, headers, facilityCards }, reply);
        return { statusCode, payload, contentType };
      }
      return { statusCode: 404, payload: { error: 'route_not_found' } };
    },
  };
}

test('Route Integration: 401 unauth, 403 money.view, 404 cross-workspace isolation, and end-to-end Cover 3 e-sign', async () => {
  const app = createMiniFastify();
  mountOneWaveClosure(app, {
    getScope: (req) => req.headers['x-scope'] || null,
    pool: null,
  });

  const ws1Owner = { workspaceId: 1, projectId: 10, canMoney: true, userEmail: 'owner@ws1.test' };
  const ws1Crew = { workspaceId: 1, projectId: 10, canMoney: false, userEmail: 'crew@ws1.test' };
  const ws2Owner = { workspaceId: 2, projectId: 20, canMoney: true, userEmail: 'owner@ws2.test' };

  const unauth = await app.inject({ method: 'GET', url: '/api/closure/plans/effective' });
  assert.equal(unauth.statusCode, 401);

  const noMoneyForecast = await app.inject({
    method: 'GET',
    url: '/api/closure/ops/cfo-forecast',
    headers: { 'x-scope': ws1Crew },
  });
  assert.equal(noMoneyForecast.statusCode, 403);

  const noMoneyPayments = await app.inject({
    method: 'POST',
    url: '/hx/closure/payments/status',
    headers: { 'x-scope': ws1Crew },
    body: { status: 'paid' },
  });
  assert.equal(noMoneyPayments.statusCode, 403);

  const created = await app.inject({
    method: 'POST',
    url: '/api/closure/proposals/create',
    headers: { 'x-scope': ws1Owner },
    body: { jobId: 26149 },
  });
  assert.equal(created.statusCode, 201);
  const propId = created.payload.proposal.id;
  const token = created.payload.proposal.customer_token;

  const crossTenant = await app.inject({
    method: 'GET',
    url: `/api/closure/proposals/${propId}`,
    headers: { 'x-scope': ws2Owner },
  });
  assert.equal(crossTenant.statusCode, 404);

  const signed = await app.inject({
    method: 'POST',
    url: `/p/cover/${token}/sign`,
    body: {
      selectedTier: 'better',
      signedByName: 'Jane Homeowner',
      signedTotalCents: 450000,
      checklistLines: [{ itemKey: 'drywall_hang', qty: 64, bothSides: true }],
    },
  });
  assert.equal(signed.statusCode, 200);
  assert.equal(signed.payload.jobStatus, 'Sold');
  assert.equal(signed.payload.takesDeposit, false);
  assert.equal(signed.payload.workOrder.schedule_hold_status, 'hold_requested');
  assert.equal(signed.payload.buyList.items[0].packsNeeded, 4);

  const facCreated = await app.inject({
    method: 'POST',
    url: '/api/closure/facility/pages',
    headers: { 'x-scope': ws1Owner },
    body: {
      facilitySlug: 'community-hall-1',
      buildingName: 'Community Hall 1',
      elderKey: 'elder-k',
      volunteerKey: 'vol-k',
    },
  });
  assert.equal(facCreated.statusCode, 201);

  const volView = await app.inject({
    method: 'GET',
    url: '/facility/p/community-hall-1',
    query: { key: 'vol-k', volunteer: 'Sam' },
    facilityCards: [{ id: 1, title: 'Check gutter', assignee: 'Sam', cost_cents: 9900 }],
  });
  assert.equal(volView.statusCode, 200);
  assert.equal(volView.payload.role, 'volunteer');
  assert.equal('cost_cents' in volView.payload.cards[0], false);

  const queued = await app.inject({
    method: 'POST',
    url: '/api/closure/ops/seo-queue',
    headers: { 'x-scope': ws1Owner },
    body: {
      actionType: 'striking_distance',
      pageUrl: '/roof-repair-lexington',
      diagnosisText: 'Position 7 with high impressions',
      draftFixText: 'Updated title draft',
    },
  });
  assert.equal(queued.statusCode, 201);
  const actionId = queued.payload.item.id;

  const crossApprove = await app.inject({
    method: 'POST',
    url: `/api/closure/ops/seo-queue/${actionId}/approve`,
    headers: { 'x-scope': ws2Owner },
  });
  assert.equal(crossApprove.statusCode, 404);

  const okApprove = await app.inject({
    method: 'POST',
    url: `/api/closure/ops/seo-queue/${actionId}/approve`,
    headers: { 'x-scope': ws1Owner },
  });
  assert.equal(okApprove.statusCode, 200);
  assert.equal(okApprove.payload.item.status, 'approved_draft');
  assert.equal(okApprove.payload.item.auto_publish, 0);
});
