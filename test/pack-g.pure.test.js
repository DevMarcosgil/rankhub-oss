import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveFacilityPageUrls, renderTwoKeyFacilityView, submitVolunteerAction, buildPortfolioRollup } from '../src/facility/facility-generalized.js';
import { mountPackG } from '../src/facility/mount-pack-g.js';

test('Volunteer key strips costs, inventory, and history while Elder key shows full scope', () => {
  const jobs = [{ id: 1, assignee: 'Sam', cost_cents: 24000 }, { id: 2, assignee: 'Alex', cost_cents: 5000 }];
  const vol = renderTwoKeyFacilityView({ keyRole: 'volunteer', volunteerName: 'Sam', jobs, inventory: ['x'], history: ['y'] });
  assert.equal(vol.jobs.length, 1);
  assert.equal('cost_cents' in vol.jobs[0], false);
  assert.equal(vol.inventory.length, 0);
  const elder = renderTwoKeyFacilityView({ keyRole: 'elder', jobs, inventory: ['x'], history: ['y'] });
  assert.equal(elder.costs_visible, true);
  assert.equal(elder.jobs.length, 2);
});

test('Card-only volunteer rule rejects out-of-scope completion and routes report-issue to Needs Bid', () => {
  const blocked = submitVolunteerAction({ actionType: 'complete_card', matchesCardExactly: false });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.must_use_report_issue, true);
  const issue = submitVolunteerAction({ actionType: 'report_issue', notes: 'Roof leak', photos: ['p1.jpg'] });
  assert.equal(issue.new_job_status, 'Needs Bid');
});

test('Subdomain + path fallback and portfolio rollup calculate accurately', () => {
  const u = resolveFacilityPageUrls('Main Street Hall');
  assert.equal(u.subdomain_url, 'https://main-street-hall.verticalagent.app');
  assert.equal(u.fallback_path, '/facility/main-street-hall');
  const roll = buildPortfolioRollup([{ facility_slug: 'b1', building_name: 'B1', open_needs_bid: 3, total_cards: 10, completed_cards: 8 }]);
  assert.equal(roll.total_open_needs_bid, 3);
  assert.equal(roll.buildings[0].compliance_pct, 80);
});

test('Pack G routes enforce 401, 403 money.view on Elder preview, and 404 cross-workspace', async () => {
  const routes = new Map();
  mountPackG({ get: (p, h) => routes.set(`GET ${p}`, h), post: (p, h) => routes.set(`POST ${p}`, h) }, { getScope: (r) => r._scope });
  const run = async (k, req) => {
    let statusCode = 200; let payload = null;
    const reply = { code(c) { statusCode = c; return this; }, send(p) { payload = p; return p; } };
    await routes.get(k)(req, reply);
    return { statusCode, payload };
  };
  assert.equal((await run('POST /api/facility/pages', { _scope: null })).statusCode, 401);
  assert.equal((await run('POST /api/facility/two-key-preview', { _scope: { workspaceId: 1, canMoney: false }, body: { keyRole: 'elder' } })).statusCode, 403);
  const c = await run('POST /api/facility/pages', { _scope: { workspaceId: 1, canMoney: true }, body: { slug: 'north-campus' } });
  assert.equal((await run('GET /api/facility/pages/:id', { _scope: { workspaceId: 2, canMoney: true }, params: { id: c.payload.id } })).statusCode, 404);
});
