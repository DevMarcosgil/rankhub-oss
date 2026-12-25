import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeDeveloperSettingsViewModel,
  loadJobNotesSafely,
  buildOwnerApprovalsViewModel,
  resolveCompanySettingsForProject,
  buildCompanySettingsSavePayload,
  buildSketchProEstimateLink,
} from '../src/ros/ros-route-fixes.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('/settings/developer view model never crashes on undefined.join and strips server paths', () => {
  const vm = normalizeDeveloperSettingsViewModel({
    apiKeys: [{ id: 1, name: 'Test Key', scopes: undefined }],
    webhooks: [{ id: 2, url: 'https://example.test/hook', events: null, active: true }],
    ipAllowlist: undefined,
    statusMessage: 'Error at /var/www/rankhub/src/routes/developer.js',
  });
  assert.equal(vm.apiKeys[0].scopesText, 'Read only');
  assert.equal(vm.webhooks[0].eventsText, 'None selected');
  assert.equal(vm.ipAllowlistText, '');
  assert.doesNotMatch(vm.statusMessage, /\/var\/www/);
});

test('/field/jobs/:id/notes degrades gracefully on Polymath failure with working retry link', async () => {
  const degraded = await loadJobNotesSafely({
    jobId: 42,
    projectId: 22,
    fetchNotes: async () => { throw new Error('Polymath timeout'); },
  });
  assert.equal(degraded.ok, false);
  assert.equal(degraded.degraded, true);
  assert.equal(degraded.retry_href, '/field/jobs/42/notes?retry=1');
  assert.match(degraded.error_message, /Notes could not load/i);

  const ok = await loadJobNotesSafely({
    jobId: 42,
    projectId: 22,
    fetchNotes: async () => [{ id: 1, body: 'Called homeowner at 9am', author: 'Marcos' }],
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.notes.length, 1);
  assert.equal(ok.notes[0].body, 'Called homeowner at 9am');
});

test('/pm/owner-approvals scopes to active project and blocks $0 approval buttons', () => {
  const vm = buildOwnerApprovalsViewModel({
    projectId: 22,
    approvals: [
      { id: 1, project_id: 22, title: 'Gutter Replacement', amount_cents: 0, status: 'pending' },
      { id: 2, project_id: 22, title: 'Ridge Vent Repair', amount_cents: 85000, status: 'pending' },
      { id: 3, project_id: 2, title: 'Other Company Job', amount_cents: 99000, status: 'pending' },
    ],
  });
  assert.equal(vm.items.length, 2);
  assert.equal(vm.items[0].can_approve, false);
  assert.equal(vm.items[0].action_label, 'Finish Pricing');
  assert.equal(vm.items[1].can_approve, true);
  assert.equal(vm.items[1].amount_display, '$850.00');
});

test('/settings/company isolates per-project branding and requires project id on save', () => {
  const missing = resolveCompanySettingsForProject({ projectId: null });
  assert.equal(missing.valid, false);

  const p22 = resolveCompanySettingsForProject({
    projectId: 22,
    projectRow: { name: 'Bluegrass Test Services LLC', brand_key: 'default', phone: '859-555-0199' },
  });
  assert.equal(p22.valid, true);
  assert.equal(p22.settings.project_id, 22);
  assert.equal(p22.settings.company_name, 'Bluegrass Test Services LLC');

  const payload = buildCompanySettingsSavePayload({
    projectId: 22,
    input: { company_name: 'Bluegrass Test Services LLC', brand_key: 'crr' },
  });
  assert.equal(payload.project, 22);
  assert.equal(payload.brand_key, 'crr');
  assert.throws(() => buildCompanySettingsSavePayload({ projectId: null, input: {} }));
});

test('Sketch Pro Price Work link stays in ROS without Classic ejection params', () => {
  const url = buildSketchProEstimateLink({ sketchId: 15, jobId: 50, projectId: 22 });
  assert.equal(url, '/field/estimates?from=sketch&sketch_id=15&job_id=50&project=22');
  assert.doesNotMatch(url, /classic/i);
});

test('All new EJS templates strictly obey CSP (zero inline onclick/onchange/onsubmit)', () => {
  const files = [
    'views/pm-owner-approvals.ejs',
    'views/partials/ros-page-head-snippet.ejs',
    'views/partials/ros-tool-foot-snippet.ejs',
  ];
  for (const rel of files) {
    const content = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(content, /\bon(click|change|submit)\s*=/i, `${rel} must not contain inline handlers`);
  }
});
