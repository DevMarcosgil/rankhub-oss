import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  JOB_JOURNEY_STAGES,
  getNextJobStep,
  validateManualCallPayload,
  validateBusinessRenamePayload,
  validateNewBusinessPayload,
  buildUnattachedDraftsTray,
  buildStartMyBooksCard,
  registerRosOverhaulRoutes,
} from '../src/ros/ros-contractor-workflows.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('7-step Job Journey advances cleanly from Needs Bid to Paid and stops at Paid', () => {
  assert.equal(JOB_JOURNEY_STAGES.length, 7);
  assert.deepEqual(getNextJobStep('needs_bid'), {
    current_stage: 'needs_bid',
    next_stage: 'bid_submitted',
    button_label: 'Send Bid',
    can_advance: true,
  });
  assert.equal(getNextJobStep('invoiced').button_label, 'Record Payment');
  assert.equal(getNextJobStep('paid').can_advance, false);
  assert.equal(getNextJobStep('paid').next_stage, null);
});

test('Manual call, business rename, and add business validators enforce project scoping and plain copy', () => {
  assert.equal(validateManualCallPayload({ caller_name: 'Dana' }).valid, false);
  const okCall = validateManualCallPayload({ project: 22, caller_name: 'Dana Miller', phone: '859-555-0142', notes: 'Needs gutter bid' });
  assert.equal(okCall.valid, true);
  assert.equal(okCall.payload.project, 22);
  assert.equal(okCall.payload.direction, 'inbound');

  assert.equal(validateBusinessRenamePayload({ project: 22, name: 'A' }).valid, false);
  assert.equal(validateBusinessRenamePayload({ project: 22, name: 'Bluegrass Test Services LLC' }).valid, true);

  const newBiz = validateNewBusinessPayload({ name: 'Central Gutter Co', brand_key: 'unknown' });
  assert.equal(newBiz.valid, true);
  assert.equal(newBiz.payload.brand_key, 'default');
});

test('Unattached Drafts tray filters strictly to active project unattached captures', () => {
  const tray = buildUnattachedDraftsTray({
    projectId: 22,
    drafts: [
      { id: 10, project_id: 22, job_id: null, kind: 'photo', label: 'South roof valley' },
      { id: 11, project_id: 22, job_id: 50, kind: 'photo', label: 'Already attached' },
      { id: 12, project_id: 2, job_id: null, kind: 'photo', label: 'Other business photo' },
    ],
  });
  assert.equal(tray.count, 1);
  assert.equal(tray.has_drafts, true);
  assert.match(tray.headline, /1 photo or scan waiting/);
  assert.equal(tray.items[0].attach_href, '/field/photos?attach_draft=10');
});

test('Start My Books 1-click setup card toggles cleanly based on existing accounts', () => {
  const fresh = buildStartMyBooksCard({ projectId: 22, hasAccounts: false, accountCount: 0 });
  assert.equal(fresh.needs_setup, true);
  assert.equal(fresh.action_url, '/api/ros/books/quick-setup');
  assert.deepEqual(fresh.action_payload, { project: 22 });

  const ready = buildStartMyBooksCard({ projectId: 22, hasAccounts: true, accountCount: 14 });
  assert.equal(ready.needs_setup, false);
  assert.equal(ready.cta_href, '/books/home');
});

test('Ship-Dark Fastify plugin stays OFF by default and mounts all 5 routes when enabled', async () => {
  const routes = {};
  const fakeApp = {
    get: (p, h) => { routes[`GET ${p}`] = h; },
    post: (p, h) => { routes[`POST ${p}`] = h; },
  };

  const dark = registerRosOverhaulRoutes(fakeApp, { enabled: false });
  assert.equal(dark.mounted, false);
  assert.equal(Object.keys(routes).length, 0);

  const live = registerRosOverhaulRoutes(fakeApp, { enabled: true, store: { advanceJobStage: async (a) => assert.equal(a.currentStage, 'needs_bid') } });
  assert.equal(live.mounted, true);
  assert.equal(live.routes.length, 5);

  // Verify POST /api/ros/jobs/:id/next-step enforces project & stage
  let statusCode = 200;
  const fakeReply = {
    code: (c) => { statusCode = c; return { send: (body) => body }; },
  };
  const nextRes = await routes['POST /api/ros/jobs/:id/next-step'](
    { params: { id: '50' }, body: { project: 22, current_stage: 'needs_bid' } },
    fakeReply
  );
  assert.equal(statusCode, 200);
  assert.equal(nextRes.stage, 'bid_submitted');

  const paidRes = await routes['POST /api/ros/jobs/:id/next-step'](
    { params: { id: '50' }, body: { project: 22, current_stage: 'paid' } },
    fakeReply
  );
  assert.equal(statusCode, 409);
  assert.equal(paidRes.ok, false);
});

test('All 6 new P1 contractor EJS partials obey strict CSP (zero inline JS)', () => {
  const partials = [
    'views/partials/ros-job-journey.ejs',
    'views/partials/ros-business-switcher-modal.ejs',
    'views/partials/ros-manual-call-modal.ejs',
    'views/partials/ros-capture-drafts-tray.ejs',
    'views/partials/ros-money-hub.ejs',
    'views/partials/ros-grow-and-settings-hubs.ejs',
  ];
  for (const rel of partials) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(html, /\bon(click|change|submit)\s*=/i, `${rel} must not contain inline handlers`);
  }
});
