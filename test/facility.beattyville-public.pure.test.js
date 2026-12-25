import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPublicJobsFromBoard,
  buildTwoKeyPublicView,
  buildJobDetailView,
  classifyJobStatus,
  statusPill,
  formatFacilityDate,
  formatFacilityMoney,
  splitSafetyControls,
} from '../src/facility/beattyville-pilot-pack.js';
import { BEATTYVILLE_BACKLOG_JOBS } from '../src/facility/beattyville-estimates-and-forms.js';
import { resolveKeyRole, signSessionToken, verifySessionToken, buildJobPdfDoc, buildCardPdfDoc } from '../src/routes/facility-public.js';
import { hashAccessKey } from '../src/field/maintenance.js';

const programByJobId = new Map(BEATTYVILLE_BACKLOG_JOBS.map((j) => [j.jobId, j]));

// Fixtures mirror the live project-21 board read of Dec 9, 2026 (jobs 373-383,
// estimates 22-29): titles/statuses/dates from field_jobs, line items from estimate 23.
const boardJobs = [
  { id: 374, job_code: '26-02-Curb', status: 'Needs Bid', description: 'Pour small  concrete curb end caps at the shed.', date_received: '2026-12-06T00:00:00.000Z', updated_at: '2026-12-06T15:37:21.536Z', customer_name: 'Concrete Curb' },
  { id: 380, job_code: '26-08-Erosion', status: 'Bid Submitted', description: 'The draininage to the water meter needs to be adjusted', date_received: '2026-12-06T00:00:00.000Z', updated_at: '2026-12-06T17:12:36.257Z', customer_name: 'Water Meter Erosion' },
  { id: 382, job_code: '26-10-Filters', status: 'Needs Bid', description: 'We need to order the HVAC Filters and have plenty of them in storage.', date_received: '2026-12-06T00:00:00.000Z', updated_at: '2026-12-06T14:04:50.375Z', customer_name: 'HVAC Filters' },
];
const est23Items = [
  { description: 'Concrete mix, 80 lb bag', quantity: 14, unit: 'EA', unit_price_cents: 648, line_total_cents: 9072 },
  { description: 'Form boards 2x4x8 ft', quantity: 4, unit: 'EA', unit_price_cents: 896, line_total_cents: 3584 },
  { description: 'Rebar 1/2 in x 10 ft', quantity: 4, unit: 'EA', unit_price_cents: 1150, line_total_cents: 4600 },
  { description: 'Gravel base, 0.5 cu ft bag', quantity: 10, unit: 'EA', unit_price_cents: 548, line_total_cents: 5480 },
  { description: 'Form stakes and screws set', quantity: 1, unit: 'EA', unit_price_cents: 1800, line_total_cents: 1800 },
  { description: 'Concrete curing/sealing compound, 1 gal', quantity: 1, unit: 'EA', unit_price_cents: 2800, line_total_cents: 2800 },
  { description: 'Expansion joint material', quantity: 1, unit: 'EA', unit_price_cents: 1400, line_total_cents: 1400 },
];
const estimatesByJob = new Map([
  [374, { name: 'Concrete Curb - Materials Estimate', rcv_cents: 28736, items: est23Items }],
  [380, { name: 'Water Meter Erosion Repair - Materials Estimate', rcv_cents: 0, items: [] }],
]);

test('buildPublicJobsFromBoard merges board rows with program records and real estimates', () => {
  const jobs = buildPublicJobsFromBoard({ boardJobs, estimatesByJob, programByJobId });
  assert.equal(jobs.length, 3);

  const curb = jobs[0];
  assert.equal(curb.title, 'Concrete Curb Replacement'); // program title wins over terse board names
  assert.equal(curb.status, 'Needs Bid');
  assert.equal(curb.requested_on, '2026-12-06');
  assert.equal(curb.estimate_cents, 28736);
  assert.equal(curb.estimate_pending, false);
  assert.equal(curb.materials.length, 7);
  assert.equal(curb.materials_total_cents, 28736);
  assert.match(curb.safety_controls, /Silica dust protection/);

  const erosion = jobs[1];
  assert.equal(erosion.status, 'Bid Submitted');
  assert.equal(erosion.estimate_cents, null); // $0 estimate is not a bid cost
  assert.equal(erosion.estimate_pending, true);
  assert.equal(erosion.materials, null); // program lines for 380 carry null prices — never shown as priced

  const filters = jobs[2];
  assert.equal(filters.title, 'HVAC Filter Replacement');
  assert.equal(filters.estimate_pending, true);
  assert.equal(filters.materials, null);
});

test('status classification and pills follow the project workflow kinds', () => {
  assert.equal(classifyJobStatus('Needs Bid'), 'open');
  assert.equal(classifyJobStatus('Bid Submitted'), 'open');
  assert.equal(classifyJobStatus('In Progress'), 'current');
  assert.equal(classifyJobStatus('Paid'), 'history');
  assert.equal(classifyJobStatus('Something New'), 'open'); // never hidden
  assert.deepEqual(statusPill('Needs Bid'), { label: 'Needs Bid', tone: 'green' });
  assert.deepEqual(statusPill('Bid Submitted'), { label: 'Bid Submitted', tone: 'amber' });
  assert.equal(statusPill('In Progress').tone, 'blue');
});

test('date and money formatting match the reference cards', () => {
  assert.equal(formatFacilityDate('2026-12-06'), 'Dec 6, 2026');
  assert.equal(formatFacilityDate('2026-12-06T17:12:36.257Z'), 'Dec 6, 2026');
  assert.equal(formatFacilityDate(null), null);
  assert.equal(formatFacilityMoney(28736), '$287.36');
  assert.equal(formatFacilityMoney(37000), '$370');
  assert.equal(formatFacilityMoney(null), null);
});

test('splitSafetyControls turns the program safety string into JHA bullets', () => {
  const bullets = splitSafetyControls('Silica dust protection (DC-82 / #53), eye protection (#52), gloves/boots (#54), team lift for 80 lb bags.');
  assert.ok(bullets.length >= 3);
  assert.match(bullets[0], /Silica dust protection/);
  assert.ok(bullets.every((b) => !b.endsWith('.')));
});

test('two-key detail: elder sees materials, volunteer sees scope/JHA/gallery only', () => {
  const jobs = buildPublicJobsFromBoard({ boardJobs, estimatesByJob, programByJobId });
  jobs[0].assigned_volunteer = 'Jason Reed';
  jobs[0].photos = [{ id: 9001, stage: 'before', caption: 'Cracked curb at shed' }];

  const elderVm = buildTwoKeyPublicView({ keyRole: 'elder', jobs });
  const elderDetail = buildJobDetailView({ vm: elderVm, jobId: 374 });
  assert.equal(elderDetail.materials.total_cents, 28736);
  assert.equal(elderDetail.materials.total_label, '$287.36');
  assert.equal(elderDetail.photos.length, 1);
  assert.ok(elderDetail.jha.controls.length >= 3);
  assert.equal(elderDetail.requested_label, 'Dec 6, 2026');

  const volVm = buildTwoKeyPublicView({ keyRole: 'volunteer', volunteerName: 'Jason Reed', jobs });
  assert.equal(volVm.jobs.length, 1);
  assert.equal(volVm.jobs[0].estimate_cents, undefined);
  assert.equal(volVm.jobs[0].materials, undefined);
  const volDetail = buildJobDetailView({ vm: volVm, jobId: 374 });
  assert.equal(volDetail.materials, null); // prices are elder-only
  assert.equal(volDetail.photos.length, 1); // gallery is allowed
  assert.ok(volDetail.scope.description.length > 0); // scope is allowed
  assert.ok(volDetail.jha.controls.length >= 3); // JHA is allowed

  // A job outside the volunteer's own list has no detail at all.
  assert.equal(buildJobDetailView({ vm: volVm, jobId: 380 }), null);
  // Elder detail for the unpriced job says estimate pending, never a fake list.
  const elder380 = buildJobDetailView({ vm: elderVm, jobId: 380 });
  assert.equal(elder380.materials, null);
  assert.equal(elder380.estimate_pending, true);
});

test('elder PIN gate: only the stored PIN opens the elder view', () => {
  const hash = hashAccessKey('521955');
  assert.equal(resolveKeyRole('521955', hash), 'elder');
  assert.equal(resolveKeyRole('elder', hash), 'volunteer'); // the old literal key is dead
  assert.equal(resolveKeyRole('000000', hash), 'volunteer');
  assert.equal(resolveKeyRole('', hash), 'volunteer');
  assert.equal(resolveKeyRole(null, hash), 'volunteer');
  assert.equal(resolveKeyRole('521955', null), 'volunteer'); // no PIN set: elder stays closed
  assert.equal(resolveKeyRole('521955', ''), 'volunteer');
});

test('login session token: roundtrip, tamper, expiry and wrong secret', () => {
  const secret = 'test-secret';
  const now = 1_800_000_000_000;
  const elder = signSessionToken({ role: 'elder', name: '' }, secret, now);
  assert.deepEqual(verifySessionToken(elder, secret, now + 1000), { role: 'elder', name: '' });
  const vol = signSessionToken({ role: 'volunteer', name: 'Sam Miller' }, secret, now);
  assert.deepEqual(verifySessionToken(vol, secret, now + 1000), { role: 'volunteer', name: 'Sam Miller' });
  // tampered payload and tampered signature both fail
  const [payload, sig] = vol.split('.');
  assert.equal(verifySessionToken(`${payload}x.${sig}`, secret, now + 1000), null);
  assert.equal(verifySessionToken(`${payload}.${sig}x`, secret, now + 1000), null);
  // wrong secret and garbage fail
  assert.equal(verifySessionToken(vol, 'other-secret', now + 1000), null);
  assert.equal(verifySessionToken('not-a-token', secret, now + 1000), null);
  assert.equal(verifySessionToken('', secret, now + 1000), null);
  // expired (31 days later) fails
  assert.equal(verifySessionToken(vol, secret, now + 31 * 24 * 60 * 60 * 1000), null);
});

test('pdf docs: elder job doc carries the estimate table in dollars; volunteer doc has no costs', () => {
  const base = {
    job: { id: 374, job_code: '26-02', title: 'Parking Lot Repair', status: 'Needs Bid', assigned_volunteer: null },
    requested_label: 'Nov 20, 2026',
    scope: { description: 'Patch and seal.', notes: null },
    jha: { controls: ['Cones out'], gates: [], card_only_rule: '' },
    estimate_pending: false,
  };
  const elder = buildJobPdfDoc({ ...base, materials: { lines: [{ description: 'Asphalt patch', quantity: 2, unit: 'ton', unit_price_cents: 5100, line_total_cents: 10200 }], total_cents: 10200, total_label: '$102.00' } });
  const est = elder.sections.find((s) => s.title === 'Estimate & materials');
  assert.ok(est, 'elder doc has an estimate section');
  assert.equal(est.tables[0].rows[0].unit_price, 51);
  assert.equal(est.tables[0].rows[0].line_total, 102);
  const volunteer = buildJobPdfDoc({ ...base, materials: null });
  assert.equal(volunteer.sections.some((s) => s.title === 'Estimate & materials'), false);
});

test('pdf docs: card doc follows the Drive card format when a body exists', () => {
  const doc = buildCardPdfDoc({ card_code: 'SF1-01', sf_group: 'SF1', task_name: 'Fall Cleanup', assigned_volunteer: 'Alex Merritt', frequency: 'Yearly', card_only_rule: 'Do only this card.', safety_gates: [] });
  assert.equal(doc.title, 'Fall Cleanup');
  assert.deepEqual(doc.sections.map((s) => s.title), ['Task', 'Safety Reminders', 'Task Instructions', 'Notes/Additional Repairs Needed', 'Task Version']);
  const kpis = Object.fromEntries(doc.sections[0].kpis.map((k) => [k.label, k.value]));
  assert.equal(kpis.Frequency, 'Yearly');
  assert.equal(kpis['Building Address'], '100 Facility Way, Sampletown, KY 40001');
  assert.equal(kpis.Assigned, 'Alex Merritt');
  const safetyRows = doc.sections[1].tables.flatMap((t) => t.rows.map((r) => r.line)).join('\n');
  assert.match(safetyRows, /Volunteers should not perform work/);
  assert.match(safetyRows, /\[ \] Have you reviewed the DC-82/);
  assert.match(safetyRows, /\[ \] Does the task involve a measure of risk/);
  const instructionRows = doc.sections[2].tables[0].rows.map((r) => r.line).join('\n');
  assert.match(instructionRows, /vegetation near the buildings/);
  const version = Object.fromEntries(doc.sections[4].kpis.map((k) => [k.label, k.value]));
  assert.equal(version['Task Version Created By'], 'Local Design/Construction—Branch Office');
  assert.equal(version['Version Creation Date'], 'December 13, 2023');
});

test('pdf docs: card doc falls back to the generic rendering without a body', () => {
  const doc = buildCardPdfDoc({ card_code: 'SF9-99', sf_group: 'SF9', task_name: 'Check HVAC filters', assigned_volunteer: null, frequency: 'Monthly', card_only_rule: 'Do only this card.', safety_gates: ['Power off first'] });
  assert.equal(doc.title, 'Check HVAC filters');
  const kpis = Object.fromEntries(doc.sections[0].kpis.map((k) => [k.label, k.value]));
  assert.equal(kpis.Card, 'SF9-99');
  assert.equal(kpis.Assigned, '(unassigned)');
});
