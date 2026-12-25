import test from 'node:test';
import assert from 'node:assert/strict';

import { validateApprovalSignaturePayload } from '../src/ros/ros-signature-engine.js';
import { buildBeforeAfterReportViewModel } from '../src/ros/ros-photo-report-engine.js';

test('Approval Signature validator blocks $0 sign-offs and accepts valid signed payloads', () => {
  assert.equal(validateApprovalSignaturePayload({ project: 22, entity_id: 1, amount_cents: 0, signer_name: 'Jane Doe' }).valid, false);
  const ok = validateApprovalSignaturePayload({
    project: 22,
    entity_type: 'proposal',
    entity_id: 1,
    amount_cents: 120000,
    signer_name: 'Jane Doe',
    signature_data_url: 'data:image/png;base64,AAAA',
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.payload.signer_name, 'Jane Doe');
});

test('Before/After Photo Report separates phases and flags incomplete photo sets', () => {
  const incomplete = buildBeforeAfterReportViewModel({
    project: { id: 22, name: 'Bluegrass Test Services LLC' },
    companyProfile: { project_id: 22, name: 'Bluegrass Test Services LLC', phone: '859-555-0100' },
    photos: [{ id: 1, phase: 'before', caption: 'Missing shingle' }],
  });
  assert.equal(incomplete.ready_to_share, false);

  const complete = buildBeforeAfterReportViewModel({
    project: { id: 22, name: 'Bluegrass Test Services LLC' },
    companyProfile: { project_id: 22, name: 'Bluegrass Test Services LLC', phone: '859-555-0100' },
    photos: [
      { id: 1, phase: 'before', caption: 'Missing shingle' },
      { id: 2, phase: 'after', caption: 'Replaced and sealed' },
    ],
  });
  assert.equal(complete.ready_to_share, true);
  assert.equal(complete.before.length, 1);
  assert.equal(complete.after.length, 1);
});
