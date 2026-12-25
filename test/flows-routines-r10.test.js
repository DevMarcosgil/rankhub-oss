// R-10 After-Hours Coverage — emergency classifier pure tests + DB digest
// test (own database; skips when unavailable).
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';

import { isOvernightEmergency } from '../src/flows/routines.js';

test('emergency classifier: real emergencies in, routine calls out', () => {
  assert.equal(isOvernightEmergency('Caller says water coming in through the kitchen ceiling'), true);
  assert.equal(isOvernightEmergency('A tree fell on the roof during the storm'), true);
  assert.equal(isOvernightEmergency('No heat and a gas smell in the house'), true);
  assert.equal(isOvernightEmergency('Wants a quote for new gutters next month'), false);
  assert.equal(isOvernightEmergency('Asked about Saturday hours'), false);
  assert.equal(isOvernightEmergency(''), false);
});

let pool = null;
let dbReady = false;
let W;
let P;

before(async () => {
  try {
    const { ensureTestDb, resetTables } = await import('./helpers.js');
    await ensureTestDb();
    await resetTables();
    const { getPool, q } = await import('../src/db.js');
    pool = getPool();
    const { createWorkspaceWithOwner } = await import('../src/auth.js');
    const { workspaceId } = await createWorkspaceWithOwner({
      email: 'r10-owner@example.com', password: 'longenough123', workspaceName: 'R10 WS',
    });
    W = workspaceId;
    const proj = await q('INSERT INTO projects (workspace_id, name, domain, brand_key) VALUES (?,?,?,?)',
      [W, 'R10 Business', 'r10.example', 'crr']);
    P = proj.insertId;
    dbReady = !!pool;
  } catch { dbReady = false; }
});

after(async () => {
  const { closePool } = await import('../src/db.js').catch(() => ({}));
  if (closePool) await closePool().catch(() => {});
});

test('off coverage -> weekly reminder only; on coverage -> digest + emergency', async (t) => {
  if (!dbReady) return t.skip('test DB unavailable');
  const { q } = await import('../src/db.js');
  const { scanAfterHours } = await import('../src/flows/routines.js');
  // No settings at all: coverage off.
  let findings = await scanAfterHours(pool, { workspaceId: W, projectId: P });
  assert.equal(findings.length, 1);
  assert.equal(findings[0].check_key, 'after_hours_coverage_off');
  // Turn coverage on and seed two overnight calls (times relative to the
  // scan's own window: yesterday 17:00 -> today 08:00 DB time).
  await q("INSERT INTO field_receptionist_settings (workspace_id, project_id, plan_status) VALUES (?, ?, 'active')", [W, P]);
  await q(`INSERT INTO field_receptionist_calls (workspace_id, project_id, provider_call_sid, from_number, summary, created_at)
           VALUES (?, ?, 'CA-r10-a', '859-555-0111', 'Caller wants a shingle quote next week', CURDATE() - INTERVAL 2 HOUR)`, [W, P]);
  await q(`INSERT INTO field_receptionist_calls (workspace_id, project_id, provider_call_sid, from_number, summary, created_at)
           VALUES (?, ?, 'CA-r10-b', '859-555-0222', 'Water pouring in over the living room, needs help tonight', CURDATE() - INTERVAL 1 HOUR)`, [W, P]);
  findings = await scanAfterHours(pool, { workspaceId: W, projectId: P });
  const digest = findings.find((f) => f.check_key === 'overnight_digest');
  assert.ok(digest, 'digest present');
  assert.ok(digest.title.includes('2 call(s)'), digest.title);
  assert.equal(findings.filter((f) => f.check_key === 'overnight_emergency').length, 1);
});
