// R-33 Board-vs-Bank Truth Check — DB tests (own database; skip when down).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';

import { getRoutine, scanBoardVsBank } from '../src/flows/routines.js';

const SCOPE = { workspaceId: 1, projectId: 22, userId: 7 };
let pool = null;
let dbReady = false;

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

test('catalog: R-33 is a weekly scan routine', () => {
  const r = getRoutine('R-33');
  assert.ok(r);
  assert.equal(r.kind, 'scan');
  assert.equal(r.cadence, 'weekly');
});

test('scan: each disagreement class fires once; clean invoices stay silent', async (t) => {
  if (!dbReady) return t.skip('test DB unavailable');
  const W = SCOPE.workspaceId;
  const P = SCOPE.projectId;
  const [c] = await pool.query('INSERT INTO crm_contacts (workspace_id, project_id, name, phone) VALUES (?, ?, ?, ?)', [W, P, 'Casey Customer', '859-555-0177']);
  let n = 0;
  const invoice = async ({ status, total, paid, credited = 0 }) => {
    n += 1;
    const [r] = await pool.query(
      'INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, title, total_cents, paid_cents, credited_cents, public_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [W, P, 'invoice', `INV-${n}`, status, c.insertId, 'Work', total, paid, credited, `tok-r33-${n}`.padEnd(32, '0').slice(0, 32)]
    );
    return r.insertId;
  };
  const manual = async (docId, cents) => {
    await pool.query(
      'INSERT INTO crm_manual_payments (workspace_id, project_id, document_id, amount_cents, method, received_on, request_key) VALUES (?, ?, ?, ?, ?, CURDATE(), ?)',
      [W, P, docId, cents, 'check', `key-r33-${docId}`.padEnd(36, '0').slice(0, 36)]
    );
  };
  const tx = async (docId, cents, status, refunded = 0) => {
    await pool.query(
      "INSERT INTO crm_pay_transactions (workspace_id, project_id, contact_id, document_id, source, provider, amount_cents, refunded_cents, status, idem_key) VALUES (?, ?, ?, ?, 'invoice', 'stripe', ?, ?, ?, ?)",
      [W, P, c.insertId, docId, cents, refunded, status, `idem-r33-${docId}-${status}`]
    );
  };

  // 1. Clean paid invoice: status, ledger and evidence all agree -> silent.
  const clean = await invoice({ status: 'paid', total: 100000, paid: 100000 });
  await manual(clean, 100000);
  // 2. Paid but short.
  const short = await invoice({ status: 'paid', total: 100000, paid: 40000 });
  await manual(short, 40000);
  // 3. Paid with no evidence at all.
  const ghost = await invoice({ status: 'paid', total: 81000, paid: 81000 });
  // 4. Money in, board still says issued.
  const stale = await invoice({ status: 'issued', total: 50000, paid: 50000 });
  await tx(stale, 50000, 'succeeded');
  // 5. Ledger drift only: partial payment recorded twice in paid_cents.
  const drift = await invoice({ status: 'partial', total: 90000, paid: 30000 });
  await manual(drift, 20000);
  // 6. Paid on the board, charge failed at the processor.
  const failed = await invoice({ status: 'paid', total: 81000, paid: 81000 });
  await tx(failed, 81000, 'failed');
  // 7. Open invoice with a partial card payment that matches the ledger -> silent.
  const okPartial = await invoice({ status: 'partial', total: 90000, paid: 30000 });
  await tx(okPartial, 30000, 'succeeded');
  void okPartial;

  const findings = await scanBoardVsBank(pool, SCOPE, {});
  const checksFor = (docId) => findings.filter((f) => f.detail.document_id === docId).map((f) => f.check_key).sort();
  assert.deepEqual(checksFor(clean), []);
  assert.deepEqual(checksFor(short), ['paid_but_short']);
  assert.deepEqual(checksFor(ghost), ['paid_no_evidence']);
  assert.deepEqual(checksFor(stale), ['money_in_status_stale']);
  assert.deepEqual(checksFor(drift), ['ledger_drift']);
  assert.deepEqual(checksFor(failed).sort(), ['failed_at_processor', 'paid_no_evidence']);
  const shortFinding = findings.find((f) => f.detail.document_id === short);
  assert.equal(shortFinding.detail.short_cents, 60000);
  const driftFinding = findings.find((f) => f.detail.document_id === drift);
  assert.equal(driftFinding.detail.drift_cents, 10000);
});
