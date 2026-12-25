import { after, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';

const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { q, closePool } = await import('../src/db.js');
const { createCalendar, localToIso } = await import('../src/crm/calendar.js');
const { runScheduledQuoteFollowups } = await import('../src/crm/followups.js');
const { getBookingLinkForBooking, saveBookingLinkRule } = await import('../src/field/booking-link.js');
const { createPortalLink } = await import('../src/field/portal.js');
const { resolveQuoteChangeRequest } = await import('../src/field/portal-client-hub.js');
const { saveQuoteFollowupPolicy } = await import('../src/field/quote-followup-policy.js');
const { createJobTx } = await import('../src/field/store.js');

const json = { accept: 'application/json' };
let app;
before(async () => { await ensureTestDb(); app = await buildApp({ logger: false }); });
beforeEach(resetTables);
after(async () => { await app?.close(); await closePool(); });

async function owner() {
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: 'owner@example.com', password: 'sample-password', workspaceName: 'Fixture Roofing',
  });
  const project = await q('INSERT INTO projects (workspace_id,name,domain) VALUES (?,?,?)',
    [workspaceId, 'Roofing', 'roofing.example']);
  return { workspaceId, projectId: project.insertId, userId, role: 'owner' };
}

async function readPortal(visitor, path) {
  const res = await visitor.get(path, json);
  assert.equal(res.statusCode, 200, res.body);
  return res.json();
}

test('a customer booking appears once in their Client Hub and follows rescheduling and cancellation', async () => {
  const scope = await owner();
  const visitor = createBrowser(app);
  const timezone = 'America/New_York';
  const calendar = await createCalendar(scope, {
    name: 'Assessments', timezone, duration_minutes: 30, lead_minutes: 0,
    availability: JSON.stringify(Array.from({ length: 7 }, (_, day) => ({ day, start: 540, end: 1020 }))),
  });
  await saveBookingLinkRule(scope, {
    calendar_id: calendar.id, mode: 'assessment', default_arrival_window_min: 90, auto_create_visit: true,
  });
  const day = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  const start = localToIso(day, '10:00', timezone);
  const booked = await visitor.post(calendar.path, {
    name: 'Sample Customer', email: 'sample-customer@example.com', phone: '555-0100',
    start_at: start, request_key: randomUUID(),
  }, json);
  assert.equal(booked.statusCode, 200, booked.body);
  const receipt = booked.json();
  const link = await getBookingLinkForBooking(scope, receipt.id);
  assert.equal(Number(link.field_visit_id), Number(receipt.id));
  const portal = await createPortalLink(scope, { job_id: link.field_job_id });
  const appointments = async () => (await readPortal(visitor, portal.path)).clientHub.appointments;
  const [visit, ...extra] = await appointments();
  assert.deepEqual(extra, []);
  assert.equal(visit.id, receipt.id);
  assert.equal(visit.kind, 'assessment');
  assert.equal(visit.starts_at, receipt.start_at);
  assert.equal(visit.ends_at, receipt.end_at);
  const html = await visitor.get(portal.path);
  assert.equal(html.statusCode, 200, html.body);
  assert.match(html.body, /Arrives between 10:00 AM and 11:30 AM/);
  assert.doesNotMatch(html.body, /Arrives between\s+Arrives between/i);

  const otherJob = await createJobTx(scope, { customer_name: 'Other Customer' });
  const other = await createPortalLink(scope, { job_id: otherJob.id });
  assert.deepEqual((await readPortal(visitor, other.path)).clientHub.appointments, []);

  const capability = new URL(receipt.manage_path, 'http://localhost').searchParams.get('t');
  const movedStart = localToIso(day, '14:00', timezone);
  const moved = await visitor.post(receipt.manage_path, {
    action: 'reschedule', t: capability, start_at: movedStart, expected_start_at: receipt.start_at,
  }, json);
  assert.equal(moved.statusCode, 200, moved.body);
  const [afterMove] = await appointments();
  assert.equal(afterMove.id, visit.id);
  assert.equal(afterMove.starts_at, new Date(movedStart).toISOString());
  assert.match(afterMove.arrival_window, /2:00 PM and 3:30 PM/);
  const cancelled = await visitor.post(receipt.manage_path, { action: 'cancel', t: capability }, json);
  assert.equal(cancelled.statusCode, 200, cancelled.body);
  assert.deepEqual(await appointments(), []);
});

test('the scheduled sweep pauses the same quotes the customer submitted for changes', async () => {
  const scope = await owner();
  const visitor = createBrowser(app);
  const job = await createJobTx(scope, { customer_name: 'Sample Customer' });
  const args = [scope.workspaceId, scope.projectId];
  // Distinct document and proposal IDs catch joins that mistakenly match the document ID.
  await q("INSERT INTO crm_documents (workspace_id,project_id,kind,number,status,contact_id) VALUES (?,?,'invoice','INV-0','draft',?)", [...args, job.contact_id]);
  const quoteIds = [];
  for (const number of ['OPEN', 'UNDER-REVIEW', 'UNCHANGED']) {
    const doc = await q("INSERT INTO crm_documents (workspace_id,project_id,kind,number,status,contact_id) VALUES (?,?,'proposal',?,'sent',?)",
      [...args, number, job.contact_id]);
    const proposal = await q(`INSERT INTO field_proposals (workspace_id,project_id,document_id,job_id,options,status,sent_at)
      VALUES (?,?,?,?,'[]','sent',NOW() - INTERVAL 3 DAY)`, [...args, doc.insertId, job.id]);
    quoteIds.push(Number(proposal.insertId));
  }
  const portal = await createPortalLink(scope, { job_id: job.id });
  const displayed = await readPortal(visitor, portal.path);
  assert.deepEqual(displayed.openProposals.map(p => p.id), quoteIds);
  for (const proposalId of quoteIds.slice(0, 2)) {
    const response = await visitor.post(portal.path + '/change-request', { proposal_id: proposalId, message: 'Use the alternate material.' }, json);
    assert.equal(response.statusCode, 200, response.body);
    if (proposalId === quoteIds[1]) await resolveQuoteChangeRequest(scope, response.json().id, { status: 'reviewed' });
  }
  await saveQuoteFollowupPolicy(scope, { enabled: true, cadence_days: [1], max_reminders: 1, stop_on_change_request: true });
  const sweep = { workspace_id: scope.workspaceId, payload: { projectId: scope.projectId } };
  assert.deepEqual((await runScheduledQuoteFollowups(sweep)).result, { queued: 1, suppressed: 2, skipped: 0 });
  await runScheduledQuoteFollowups(sweep);
  const logs = await q('SELECT proposal_id, step_number, status, suppression_reason FROM field_quote_followup_log WHERE workspace_id=? AND project_id=? ORDER BY proposal_id, step_number', args);
  assert.deepEqual(logs.map(row => [Number(row.proposal_id), Number(row.step_number), row.status, row.suppression_reason]), [
    [quoteIds[0], 0, 'suppressed', 'change_requested'],
    [quoteIds[1], 0, 'suppressed', 'change_requested'],
    [quoteIds[2], 1, 'queued', 'due'],
  ]);
});
