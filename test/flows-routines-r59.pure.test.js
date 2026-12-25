// R-59 Bid Follow-up Cadence — pure tests for the cadence math and drafts,
// plus a DB test for the scan itself (skips cleanly when no test DB).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';

import { getRoutine, bidFollowupDraft, BID_FOLLOWUP_STEPS, scanBidFollowupCadence } from '../src/flows/routines.js';

test('catalog: R-59 is a daily scan routine', () => {
  const r = getRoutine('R-59');
  assert.ok(r);
  assert.equal(r.kind, 'scan');
  assert.equal(r.cadence, 'daily');
  assert.deepEqual([...BID_FOLLOWUP_STEPS], [2, 7, 21]);
});

test('drafts: each step has its own words, personalized, no invented facts', () => {
  const d2 = bidFollowupDraft(2, { customerName: 'Sam Reyes', jobCode: '26-10-Reyes', amountCents: 450000 });
  assert.match(d2, /Sam Reyes/);
  assert.match(d2, /26-10-Reyes/);
  const d7 = bidFollowupDraft(7, { customerName: 'Sam Reyes', jobCode: '26-10-Reyes', amountCents: 450000 });
  assert.match(d7, /\$4,500/);
  assert.match(d7, /hold a spot/);
  const d21 = bidFollowupDraft(21, { customerName: 'Sam Reyes', jobCode: '26-10-Reyes', amountCents: 450000 });
  assert.match(d21, /last check-in/i);
  assert.notEqual(d2, d7);
  assert.notEqual(d7, d21);
  // No name on file still produces a sendable draft.
  assert.match(bidFollowupDraft(2, { customerName: null, jobCode: '26-11-X', amountCents: null }), /Hi there/);
});

// ---- DB scan test (own database; skipped when the test DB is unavailable) --
let pool = null;
let dbReady = false;
const SCOPE = { workspaceId: 1, projectId: 22, userId: 7 };

before(async () => {
  try {
    const { ensureTestDb, resetTables } = await import('./helpers.js');
    await ensureTestDb();
    await resetTables();
    const { getPool } = await import('../src/db.js');
    pool = getPool();
    dbReady = !!pool;
  } catch { dbReady = false; }
});

after(async () => {
  const { closePool } = await import('../src/db.js').catch(() => ({}));
  if (closePool) await closePool().catch(() => {});
});

test('scan: bids surface exactly at their furthest cadence step', async (t) => {
  if (!dbReady) return t.skip('test DB unavailable');
  const W = SCOPE.workspaceId;
  const P = SCOPE.projectId;
  const daysAgo = (d) => new Date(Date.now() - d * 86400000);
  const [c] = await pool.query('INSERT INTO crm_contacts (workspace_id, project_id, name, phone) VALUES (?, ?, ?, ?)', [W, P, 'Sam Reyes', '859-555-0119']);
  const mkBid = async (code, sentDaysAgo, status = 'Bid Submitted') => {
    const [j] = await pool.query(
      'INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id, status, price_cents) VALUES (?, ?, ?, ?, ?, ?)',
      [W, P, code, c.insertId, status, 450000]
    );
    const [d] = await pool.query(
      "INSERT INTO crm_documents (workspace_id, project_id, kind, status, contact_id, title, public_token) VALUES (?, ?, 'estimate', 'sent', ?, 'Bid', ?)",
      [W, P, c.insertId, `tok-r59-${code}`.padEnd(32, '0').slice(0, 32)]
    );
    await pool.query(
      "INSERT INTO field_proposals (workspace_id, project_id, document_id, job_id, options, status, sent_at) VALUES (?, ?, ?, ?, '[]', 'sent', ?)",
      [W, P, d.insertId, j.insertId, daysAgo(sentDaysAgo)]
    );
    return j.insertId;
  };
  const day1 = await mkBid('26-10-Day1', 1);
  const day3 = await mkBid('26-11-Day3', 3);
  const day9 = await mkBid('26-12-Day9', 9);
  const day25 = await mkBid('26-13-Day25', 25);
  await mkBid('26-14-Sold', 9, 'Sold'); // answered bids never appear

  const findings = await scanBidFollowupCadence(pool, SCOPE, { now: new Date() });
  const byJob = new Map(findings.map((f) => [f.detail.job_id, f]));
  assert.equal(findings.length, 3, 'day-3, day-9 and day-25 bids only');
  assert.ok(!byJob.has(day1), 'day-1 bid is too young');
  assert.equal(byJob.get(day3).detail.step_day, 2);
  assert.equal(byJob.get(day9).detail.step_day, 7);
  assert.equal(byJob.get(day25).detail.step_day, 21);
  assert.match(byJob.get(day9).detail.draft_message, /Sam Reyes/);
  assert.equal(byJob.get(day9).detail.amount_cents, 450000);
});
