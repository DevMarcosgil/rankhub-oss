import test from 'node:test';
import assert from 'node:assert/strict';
import { matchPhotoToNearbyJobs } from '../src/field/companycam-gps-matching.js';
import { validatePhotoAnnotations, buildInsuranceEvidencePacketManifest } from '../src/field/companycam-annotations-and-claims.js';

test('CompanyCam Wave 6: auto-assigns single job inside geofence and refuses cross-tenant GPS matches', () => {
  const jobs = [
    { id: 22, workspace_id: 10, project_id: 22, job_code: 'J-22', lat: 37.5712, lng: -83.7088 },
    { id: 99, workspace_id: 999, project_id: 22, job_code: 'OTHER-TENANT', lat: 37.5712, lng: -83.7088 },
  ];
  const res = matchPhotoToNearbyJobs({
    photo: { lat: 37.57121, lng: -83.70881 },
    jobs,
    workspaceId: 10,
    projectId: 22,
  });
  assert.equal(res.decision, 'auto_assign');
  assert.equal(res.autoJob.job_id, 22);
  assert.equal(res.suggestions.some((s) => s.job_id === 99), false);

  const ambig = matchPhotoToNearbyJobs({
    photo: { lat: 37.57121, lng: -83.70881 },
    jobs: [
      { id: 22, workspace_id: 10, project_id: 22, job_code: 'J-22A', lat: 37.5712, lng: -83.7088 },
      { id: 23, workspace_id: 10, project_id: 22, job_code: 'J-22B', lat: 37.57122, lng: -83.70882 },
    ],
    workspaceId: 10,
    projectId: 22,
  });
  assert.equal(ambig.decision, 'suggest');
  assert.equal(ambig.autoJob, null);
});

test('CompanyCam Wave 8: validates vector photo annotations and builds tenant-scoped insurance evidence packet', () => {
  assert.equal(validatePhotoAnnotations([{ tool: 'script', points: [[0.1, 0.2]] }]).ok, false);
  const okAnn = validatePhotoAnnotations([
    { tool: 'arrow', color: '#FF0000', points: [[0.1, 0.2], [1.5, -0.2]], label: 'Hail hit <1>' },
  ]);
  assert.equal(okAnn.ok, true);
  assert.deepEqual(okAnn.strokes[0].points[1], [1, 0]);
  assert.equal(okAnn.strokes[0].label.includes('<'), false);

  const pkt = buildInsuranceEvidencePacketManifest({
    workspaceId: 10,
    job: { id: 22, job_code: 'J-22' },
    photos: [
      { id: 1, workspace_id: 10, stage: 'before', caption: 'South slope' },
      { id: 2, workspace_id: 10, stage: 'damage', caption: 'Creased shingle' },
      { id: 3, workspace_id: 99, stage: 'after', caption: 'Foreign tenant photo' },
    ],
    beforeAfterPairs: [{ before_photo_id: 1, after_photo_id: 4 }],
    checklistEvaluation: { readyForCloseout: true, percentComplete: 100 },
    stampsByPhotoId: { 1: { sha256: 'abc123' } },
  });
  assert.equal(pkt.ok, true);
  assert.equal(pkt.packet.total_photos, 2);
  assert.equal(pkt.packet.sections.before[0].evidence_sha256, 'abc123');
});
