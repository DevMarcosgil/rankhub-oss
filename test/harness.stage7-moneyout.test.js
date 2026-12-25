// Harness Stage 7a — money-out rails (ladder V74). An instruction records an
// intended payment out; creation is Tier 3 by classification, so an agent's
// create queues for the owner and only an owner decision (or the owner's own
// session) lands it approved_ready. v1 connects NO payment rail: execution
// always refuses rail_not_connected — no money can move. The duplicate-bill
// blocker refuses a second open instruction for the same payee + amount.
// The calendar read is the cash-out forecast: open instructions by due week.
// Run with its own database: TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_stage7a
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_MONEY_OUT = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-stage7';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const MO = await import('../src/harness/money-out.js');
const { classifyCall } = await import('../src/harness/policy.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `s7-${seq}@example.com`, password: 'longenough123', workspaceName: `S7 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `s7-${seq}.example`]);
  return { workspaceId, userId, projectId: Number(p.insertId) };
}

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

test('classification: payout creation is Tier 3 money authority; reads are Tier 0; cancel is Tier 1', () => {
  const create = classifyCall({ tool: 'harness/payouts', action: 'create', run: true, args: {} });
  assert.equal(create.tier, 3);
  const list = classifyCall({ tool: 'harness/payouts', action: 'list', run: false, args: {} });
  assert.equal(list.tier, 0);
  const cancel = classifyCall({ tool: 'harness/payouts', action: 'cancel', run: true, args: {} });
  assert.equal(cancel.tier, 1);
});

test('instruction lifecycle: an agent-created instruction lands as draft; owner authority lands approved_ready; execution refuses — no rail, no movement', async () => {
  const t = await tenant();
  const draft = await MO.createInstruction(t.workspaceId, t.projectId, { userId: t.userId, payee: 'ABC Supply', amount_cents: 125000, method: 'ach', due_date: '2026-12-28' }, {});
  assert.equal(draft.status, 'draft');
  assert.equal(draft.rail_state, 'not_connected');
  const ready = await MO.createInstruction(t.workspaceId, t.projectId, { userId: t.userId, payee: 'City Permit Office', amount_cents: 45000, due_date: '2026-12-29' }, { ownerAuthority: true });
  assert.equal(ready.status, 'approved_ready');
  await assert.rejects(() => MO.executeInstruction(t.workspaceId, ready.id), (e) => e.code === 'rail_not_connected');
  const after = await MO.getInstruction(t.workspaceId, ready.id);
  assert.equal(after.status, 'approved_ready', 'a refused execution changes nothing — the money never moved');
  const canceled = await MO.cancelInstruction(t.workspaceId, t.projectId, draft.id, { userId: t.userId });
  assert.equal(canceled.status, 'canceled');
});

test('duplicate-bill blocker: a second open instruction for the same payee and amount is refused, naming the first', async () => {
  const t = await tenant();
  const first = await MO.createInstruction(t.workspaceId, t.projectId, { userId: t.userId, payee: 'ABC Supply', amount_cents: 99000 }, { ownerAuthority: true });
  await assert.rejects(
    () => MO.createInstruction(t.workspaceId, t.projectId, { userId: t.userId, payee: ' abc supply ', amount_cents: 99000 }, { ownerAuthority: true }),
    (e) => e.code === 'duplicate_payout' && e.message.includes(String(first.id)));
  // a different amount is a different bill — allowed
  const other = await MO.createInstruction(t.workspaceId, t.projectId, { userId: t.userId, payee: 'ABC Supply', amount_cents: 50000 }, {});
  assert.ok(other.id > 0);
  // after canceling the first, the same payee+amount can be created again
  await MO.cancelInstruction(t.workspaceId, t.projectId, first.id, { userId: t.userId });
  const again = await MO.createInstruction(t.workspaceId, t.projectId, { userId: t.userId, payee: 'ABC Supply', amount_cents: 99000 }, {});
  assert.ok(again.id > 0);
});

test('calendar: open instructions group into due weeks with totals — the cash-out forecast; tenant isolation holds', async () => {
  const t = await tenant();
  const other = await tenant();
  await MO.createInstruction(t.workspaceId, t.projectId, { userId: t.userId, payee: 'A', amount_cents: 10000, due_date: '2026-12-28' }, { ownerAuthority: true });
  await MO.createInstruction(t.workspaceId, t.projectId, { userId: t.userId, payee: 'B', amount_cents: 25000, due_date: '2026-12-30' }, {});
  await MO.createInstruction(t.workspaceId, t.projectId, { userId: t.userId, payee: 'C', amount_cents: 7000 }, {});
  await MO.createInstruction(other.workspaceId, other.projectId, { userId: other.userId, payee: 'A', amount_cents: 99999, due_date: '2026-12-28' }, { ownerAuthority: true });
  const cal = await MO.moneyOutCalendar(t.workspaceId, t.projectId, {});
  assert.equal(cal.total_open_cents, 42000);
  assert.equal(cal.weeks.length, 1, 'both dated instructions share one due week');
  assert.equal(cal.weeks[0].total_cents, 35000);
  assert.equal(cal.unscheduled.total_cents, 7000);
  const list = await MO.listInstructions(t.workspaceId, t.projectId, {});
  assert.equal(list.length, 3);
});
