import assert from 'node:assert/strict';
import { test } from 'node:test';
import ejs from 'ejs';
import { identity as tr } from '../src/i18n.js';
import { reviewOwnedEvidence } from '../src/seo/aiseo-owned-evidence.js';

const project = { name: 'Example Roofing', domain: 'example.com' };
const date = { ownedDate: '2026-11-30' };
const intake = { intakeService: 'Requested roof inspection', intakeArea: 'Richmond, Kentucky', intakeHours: 'Mon–Fri', intakeSource: '/inspection', intakeHandoff: 'https://ops.example.com/book/roofing/inspection', intakeApproved: '1' };

test('page review requires first-party evidence and keeps opt-in coverage independent', () => {
  const log = [
    ['/roof-repair', 'yes', '', '', 'pending', 'email', '/newsletter', 'confirmed'],
    ['/roof-inspection', 'no', 'Documented process confirmed in field', 'Approved field guide', 'approved', 'none', '', 'pending'],
  ].map(row => row.join('\t')).join('\n');
  const result = reviewOwnedEvidence({ ...date, ownedPageLog: log }, project);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(result.pages.map(row => [row.moat, row.audience]), [['replace-public-summary', 'opt-in-evidenced'], ['first-party-evidenced', 'missing-offer']]);
  assert.equal(reviewOwnedEvidence({ ...date, ownedPageLog: log.replace('/roof-repair', 'https://elsewhere.test/roof-repair') }, project).pages.length, 1);
});

test('intake facts require approved, public-only handoff and exclude private fields', () => {
  const ready = reviewOwnedEvidence({ ...date, ...intake, customerAddress: 'PRIVATE_FIXTURE' }, project);
  const manifest = JSON.parse(ready.intakeJson);
  assert.equal(manifest.intake.mode, 'human-handoff');
  assert.equal(manifest.intake.appointmentConfirmed, false);
  assert.doesNotMatch(ready.intakeJson, /PRIVATE_FIXTURE|schedule_save/u);
  for (const url of ['https://elsewhere.test/inspection', 'https://ops.example.com/b/o/secret-key', 'https://ops.example.com/book/roofing/inspection?token=fixture']) {
    const result = reviewOwnedEvidence({ ...date, ...intake, intakeHandoff: url }, project);
    assert.equal(result.intakeJson, '');
    assert.ok(result.errors.length);
  }
  assert.equal(reviewOwnedEvidence({ ...date, ...intake, intakeSource: '/account/private' }, project).intakeJson, '');
  assert.equal(reviewOwnedEvidence({ ...date, ...intake, intakeApproved: '' }, project).intakeJson, '');
});

test('workbench input and draft escape facts and carry no active booking controls', async () => {
  const fields = { ...date, ...intake, intakeService: 'Check a flat <roof>' };
  const view = 'views/partials/aiseo-owned-evidence.ejs';
  const html = await ejs.renderFile(view, { tr, phase: 'result', result: reviewOwnedEvidence(fields, project) });
  assert.match(html, /Copy the intake facts/u);
  assert.match(html, /flat &lt;roof&gt;/u);
  assert.doesNotMatch(html, /<form|<a |<roof>/u);
  const input = await ejs.renderFile(view, { tr, phase: 'fields', fields });
  assert.match(input, /name="intakeApproved"/u);
  assert.doesNotMatch(input, /<roof>/u);
});
