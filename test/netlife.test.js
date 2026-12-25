// Net Life Stage NL-A — DB tests: dual-hero summary correctness and the
// hardened seat-isolation suite (brief §NL.5/§NL.6). Seat B in the SAME
// workspace gets absence (null/404/empty) on every seat-A surface — store
// reads, direct-id reads, writes, export, purge — and so does the workspace
// OWNER: the owner's seat is the owner's own Net Life, never a master view.
// Run with its own database: TEST_DATABASE_URL=mysql://.../rankhub_test_netlife
// (repo AGENTS.md rule 12: one file, own database).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.NET_LIFE = '1';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
const { parseScopes } = await import('../src/security.js');
const NL = await import('../src/netlife/store.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `nl-${seq}@example.com`, password: 'longenough123', workspaceName: `NL Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `nl-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
async function member(t, role = 'member') {
  seq += 1;
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [t.workspaceId, `nl-seat-${seq}@example.com`, hashPassword('longenough123'), `Seat ${seq}`, role]);
  const userId = Number(u.insertId);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [userId, t.workspaceId, role]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { userId, user };
}
async function keyAuth(t, creator) {
  const k = await K.createKey({ workspaceId: t.workspaceId, userId: creator.userId, name: 'nl test', scopes: ['read', 'run', 'toolkit:netlife'] });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { user: creator.user, workspace: t.workspace, kind: 'api-key', scopes: parseScopes(row.scopes), apiKeyId: k.id, apiKey: row };
}

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });

async function seedSeatA(t, a) {
  await NL.saveProfile(t.workspaceId, a.userId, { primary_goal: 'debt', north_star: 'Debt-free and calm.', complete_onboarding: true });
  const cash = await NL.upsertAccount(t.workspaceId, a.userId, { name: 'Checking', kind: 'asset', category: 'cash', balance_cents: 250000 });
  const card = await NL.upsertAccount(t.workspaceId, a.userId, { name: 'Visa', kind: 'liability', category: 'credit_card', balance_cents: 500000, apr: 22, minimum_cents: 15000 });
  await NL.upsertAccount(t.workspaceId, a.userId, { name: 'Loan', kind: 'liability', category: 'loan', balance_cents: 800000, apr: 10, minimum_cents: 24000 });
  await NL.saveDebtPlan(t.workspaceId, a.userId, { strategy: 'avalanche', extra_cents: 10000 });
  await NL.rateSegment(t.workspaceId, a.userId, { segment: 'health', satisfaction: 4 });
  await NL.rateSegment(t.workspaceId, a.userId, { segment: 'money', satisfaction: 5 });
  const goal = await NL.upsertGoal(t.workspaceId, a.userId, { title: 'Emergency fund', segment: 'money', target_cents: 1000000, saved_cents: 100000 });
  const habit = await NL.upsertHabit(t.workspaceId, a.userId, { title: 'Walk', segment: 'health' });
  const todo = await NL.addTodo(t.workspaceId, a.userId, { title: 'Call the bank', priority: 'P1' });
  return { cash, card, goal, habit, todo };
}

test('dual hero: summary assembles net worth, wheel flat spot, debt-free date, safe-to-spend from one seat of data', async () => {
  const t = await tenant();
  const a = await member(t);
  await seedSeatA(t, a);
  const sum = await NL.summary(t.workspaceId, a.userId);
  assert.equal(sum.onboarded, true);
  assert.equal(sum.net_worth.net_worth_cents, 250000 - 1300000);
  assert.equal(sum.net_worth.assets_cents, 250000);
  assert.equal(sum.net_worth.liabilities_cents, 1300000);
  assert.equal(sum.wheel.flat_spot.segment, 'health');
  assert.ok(sum.debt.debt_free_date, 'debt-free date present');
  assert.equal(sum.debt.strategy, 'avalanche');
  assert.equal(sum.goals.length, 1);
  assert.equal(sum.safe_to_spend.cash_cents, 250000);
  assert.equal(sum.safe_to_spend.minimums_cents, 39000);
});

test('seat isolation: seat B in the same workspace sees ABSENCE everywhere on seat A data', async () => {
  const t = await tenant();
  const a = await member(t);
  const b = await member(t);
  const seed = await seedSeatA(t, a);
  const ws = t.workspaceId;
  // list surfaces come back empty for B
  assert.equal((await NL.listAccounts(ws, b.userId)).length, 0);
  assert.equal((await NL.listGoals(ws, b.userId)).length, 0);
  assert.equal((await NL.listTodos(ws, b.userId)).length, 0);
  assert.equal((await NL.listHabits(ws, b.userId)).length, 0);
  assert.equal((await NL.healthToday(ws, b.userId)).entries.length, 0);
  assert.equal((await NL.listSubscriptions(ws, b.userId)).subscriptions.length, 0);
  // direct-id reads resolve to nothing (absence, not a permission error)
  assert.equal(await NL.getAccount(ws, b.userId, seed.card.id), null);
  assert.equal(await NL.getGoal(ws, b.userId, seed.goal.id), null);
  // writes against A's ids are no-ops resolving to absence
  assert.equal(await NL.upsertAccount(ws, b.userId, { id: seed.card.id, name: 'Hijacked', balance_cents: 1 }), null);
  assert.equal(await NL.setTodoState(ws, b.userId, seed.todo.id, 'done'), null);
  assert.equal(await NL.logHabit(ws, b.userId, { habit_id: seed.habit.id, state: 'done' }), null);
  assert.equal(await NL.archiveAccount(ws, b.userId, seed.card.id), null);
  // A's data is untouched
  const cardAfter = await NL.getAccount(ws, a.userId, seed.card.id);
  assert.equal(cardAfter.name, 'Visa');
  assert.equal(Number(cardAfter.balance_cents), 500000);
  const todoAfter = (await NL.listTodos(ws, a.userId)).find((x) => Number(x.id) === Number(seed.todo.id));
  assert.equal(todoAfter.state, 'open');
  // B's summary is B's own empty world, not an error and not A's numbers
  const sumB = await NL.summary(ws, b.userId);
  assert.equal(sumB.net_worth.net_worth_cents, 0);
  assert.equal(sumB.onboarded, false);
  // export/purge are seat-scoped too: B's export is empty, B's purge deletes nothing of A's
  const exportB = await NL.exportAll(ws, b.userId);
  assert.equal(exportB.netlife_accounts.length, 0);
  await NL.purgeAll(ws, b.userId);
  assert.equal((await NL.listAccounts(ws, a.userId)).length, 3);
});

test('seat isolation: the workspace OWNER gets absence on a member seat too — no master view exists', async () => {
  const t = await tenant();
  const a = await member(t);
  const seed = await seedSeatA(t, a);
  const ws = t.workspaceId;
  assert.equal((await NL.listAccounts(ws, t.userId)).length, 0, 'owner list is the owner\u2019s own (empty) Net Life');
  assert.equal(await NL.getAccount(ws, t.userId, seed.card.id), null);
  assert.equal(await NL.getGoal(ws, t.userId, seed.goal.id), null);
  const sumOwner = await NL.summary(ws, t.userId);
  assert.equal(sumOwner.net_worth.net_worth_cents, 0);
});

test('workspace isolation: same user id space, different workspace — nothing crosses', async () => {
  const t1 = await tenant();
  const t2 = await tenant();
  const a = await member(t1);
  await seedSeatA(t1, a);
  assert.equal((await NL.listAccounts(t2.workspaceId, a.userId)).length, 0);
  assert.equal((await NL.summary(t2.workspaceId, a.userId)).net_worth.net_worth_cents, 0);
});

test('tools: the seat comes from the credential — a user_id argument is ignored by construction', async () => {
  const t = await tenant();
  const a = await member(t);
  const b = await member(t);
  await seedSeatA(t, a);
  const authB = await keyAuth(t, b);
  // B's key asks for the summary while TRYING to name A's user id — the
  // handler derives the seat from the credential, so B gets B's empty world.
  const resB = await runTool({ auth: authB, toolkit: 'netlife', slug: 'summary', args: { project: t.projectId, user_id: a.userId, seat: a.userId } });
  assert.notEqual(resB.status, 404);
  const sumB = resB.body?.extra?.summary;
  assert.ok(sumB, 'summary payload present');
  assert.equal(sumB.net_worth.net_worth_cents, 0, 'B sees B\u2019s numbers, never A\u2019s');
  // A's own key sees A's numbers.
  const authA = await keyAuth(t, a);
  const resA = await runTool({ auth: authA, toolkit: 'netlife', slug: 'summary', args: { project: t.projectId } });
  assert.equal(resA.body?.extra?.summary?.net_worth?.net_worth_cents, -1050000);
  // A record tool through B's key writes into B's world only.
  const todo = await runTool({ auth: authB, toolkit: 'netlife', slug: 'add-todo', args: { project: t.projectId, title: 'B only todo' }, method: 'POST' });
  assert.ok(todo.body?.extra?.todo?.id);
  assert.equal((await NL.listTodos(t.workspaceId, a.userId)).filter((x) => x.title === 'B only todo').length, 0);
  assert.equal((await NL.listTodos(t.workspaceId, b.userId)).filter((x) => x.title === 'B only todo').length, 1);
});

test('onboarding writes land in the seat\u2019s own tables and complete the profile', async () => {
  const t = await tenant();
  const a = await member(t);
  await NL.upsertAccount(t.workspaceId, a.userId, { name: 'Checking', kind: 'asset', category: 'cash', balance_cents: 100000 });
  const profile = await NL.saveProfile(t.workspaceId, a.userId, { primary_goal: 'wealth', north_star: 'Options.', complete_onboarding: true });
  assert.ok(profile.onboarded_at);
  const again = await NL.getProfile(t.workspaceId, a.userId);
  assert.equal(again.primary_goal, 'wealth');
});
