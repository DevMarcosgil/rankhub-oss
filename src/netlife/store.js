// Net Life — the seat-scoped store (brief §NL.4/§NL.5). EVERY function takes
// (workspaceId, userId) — the seat derived by the caller from the verified
// credential/session — and EVERY query filters on both. There is no function
// here that reads across seats, and no role bypass: a workspace owner/admin
// calling with their own seat sees their own (empty) Net Life, never another
// seat's. Direct-id reads filter on the seat too, so a foreign id resolves
// to nothing (absence, the house pattern — never a permission error that
// confirms the row exists).
import { q, one } from '../db.js';
import { computePlan, compareStrategies } from './debt.js';
import { netWorth, safeToSpend, wheelSummary, SEGMENTS } from './summary.js';
import { streak } from './habits.js';

export const enabled = () => true; // flag checks live at the route/tool layer (config.netlife)

const today = () => new Date().toISOString().slice(0, 10);
const iso = (d) => (d ? String(d).slice(0, 10) : null);
const cents = (v) => (v === null || v === undefined || v === '' ? null : Math.round(Number(v)));

// ---------- profile / onboarding ----------
export async function getProfile(ws, user) {
  return one('SELECT * FROM netlife_profiles WHERE workspace_id=? AND user_id=?', [ws, user]);
}
export async function saveProfile(ws, user, patch = {}) {
  const cur = (await getProfile(ws, user)) || {};
  const next = {
    primary_goal: patch.primary_goal !== undefined ? patch.primary_goal : cur.primary_goal ?? null,
    north_star: patch.north_star !== undefined ? patch.north_star : cur.north_star ?? null,
    review_cadence: patch.review_cadence || cur.review_cadence || 'weekly',
    onboarded_at: patch.complete_onboarding ? new Date() : cur.onboarded_at ?? null,
  };
  await q(`INSERT INTO netlife_profiles (workspace_id, user_id, primary_goal, north_star, review_cadence, onboarded_at)
           VALUES (?,?,?,?,?,?)
           ON DUPLICATE KEY UPDATE primary_goal=VALUES(primary_goal), north_star=VALUES(north_star), review_cadence=VALUES(review_cadence), onboarded_at=VALUES(onboarded_at)`,
    [ws, user, next.primary_goal, next.north_star, next.review_cadence, next.onboarded_at]);
  return getProfile(ws, user);
}

// ---------- accounts + snapshots ----------
export async function listAccounts(ws, user, { includeArchived = false } = {}) {
  return q(`SELECT * FROM netlife_accounts WHERE workspace_id=? AND user_id=? ${includeArchived ? '' : 'AND archived_at IS NULL'} ORDER BY kind, name`, [ws, user]);
}
export async function getAccount(ws, user, id) {
  return one('SELECT * FROM netlife_accounts WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, id]);
}
export async function upsertAccount(ws, user, a = {}) {
  const fields = {
    name: String(a.name || '').slice(0, 120),
    kind: a.kind === 'liability' ? 'liability' : 'asset',
    category: String(a.category || 'cash').slice(0, 40),
    balance_cents: cents(a.balance_cents) ?? 0,
    apr: a.apr === undefined || a.apr === '' || a.apr === null ? null : Number(a.apr),
    minimum_cents: cents(a.minimum_cents),
    due_day: a.due_day ? Math.min(31, Math.max(1, Math.round(Number(a.due_day)))) : null,
    institution: a.institution ? String(a.institution).slice(0, 120) : null,
  };
  if (!fields.name) throw Object.assign(new Error('account name required'), { statusCode: 422 });
  if (a.id) {
    const cur = await getAccount(ws, user, a.id);
    if (!cur) return null;
    await q('UPDATE netlife_accounts SET name=?, kind=?, category=?, balance_cents=?, apr=?, minimum_cents=?, due_day=?, institution=? WHERE workspace_id=? AND user_id=? AND id=?',
      [fields.name, fields.kind, fields.category, fields.balance_cents, fields.apr, fields.minimum_cents, fields.due_day, fields.institution, ws, user, a.id]);
    if (cents(a.balance_cents) !== null && Number(cur.balance_cents) !== fields.balance_cents) {
      await q('INSERT INTO netlife_balance_snapshots (workspace_id, user_id, account_id, balance_cents, captured_at, note) VALUES (?,?,?,?,?,?)',
        [ws, user, a.id, fields.balance_cents, today(), 'manual update']);
    }
    return getAccount(ws, user, a.id);
  }
  const r = await q('INSERT INTO netlife_accounts (workspace_id, user_id, name, kind, category, balance_cents, apr, minimum_cents, due_day, institution) VALUES (?,?,?,?,?,?,?,?,?,?)',
    [ws, user, fields.name, fields.kind, fields.category, fields.balance_cents, fields.apr, fields.minimum_cents, fields.due_day, fields.institution]);
  const id = Number(r.insertId);
  await q('INSERT INTO netlife_balance_snapshots (workspace_id, user_id, account_id, balance_cents, captured_at, note) VALUES (?,?,?,?,?,?)',
    [ws, user, id, fields.balance_cents, today(), 'opening balance']);
  return getAccount(ws, user, id);
}
export async function archiveAccount(ws, user, id) {
  const cur = await getAccount(ws, user, id);
  if (!cur) return null;
  await q('UPDATE netlife_accounts SET archived_at=NOW(3) WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, id]);
  return { archived: true, id: Number(id) };
}
export async function listSnapshots(ws, user) {
  return q('SELECT * FROM netlife_balance_snapshots WHERE workspace_id=? AND user_id=? ORDER BY captured_at, id', [ws, user]);
}

// ---------- debt ----------
export async function getDebtPlanRow(ws, user) {
  return one('SELECT * FROM netlife_debt_plans WHERE workspace_id=? AND user_id=?', [ws, user]);
}
export async function saveDebtPlan(ws, user, patch = {}) {
  const cur = (await getDebtPlanRow(ws, user)) || {};
  const strategy = ['avalanche', 'snowball', 'hybrid', 'custom'].includes(patch.strategy) ? patch.strategy : cur.strategy || 'avalanche';
  const extra = patch.extra_cents !== undefined ? Math.max(0, cents(patch.extra_cents) ?? 0) : cur.extra_cents ?? 0;
  const custom = patch.custom_order !== undefined ? JSON.stringify(patch.custom_order || []) : cur.custom_order_json ?? null;
  await q(`INSERT INTO netlife_debt_plans (workspace_id, user_id, strategy, extra_cents, custom_order_json) VALUES (?,?,?,?,?)
           ON DUPLICATE KEY UPDATE strategy=VALUES(strategy), extra_cents=VALUES(extra_cents), custom_order_json=VALUES(custom_order_json)`,
    [ws, user, strategy, extra, custom]);
  return getDebtPlanRow(ws, user);
}
export async function debtBoard(ws, user, { extraOverride = null, strategyOverride = null } = {}) {
  const accounts = await listAccounts(ws, user);
  const debts = accounts.filter((a) => a.kind === 'liability' && Number(a.balance_cents) > 0)
    .map((a) => ({ id: Number(a.id), name: a.name, balance_cents: Number(a.balance_cents), apr: Number(a.apr) || 0, minimum_cents: Number(a.minimum_cents) || 0, due_day: a.due_day }));
  const row = await getDebtPlanRow(ws, user);
  const strategy = strategyOverride || row?.strategy || 'avalanche';
  const extra = extraOverride !== null ? Math.max(0, Math.round(extraOverride)) : Number(row?.extra_cents || 0);
  let customOrder = null;
  try { customOrder = row?.custom_order_json ? JSON.parse(row.custom_order_json) : null; } catch { customOrder = null; }
  const plan = computePlan(debts, { strategy, extra_cents: extra, custom_order: customOrder, start_date: today() });
  const comparison = compareStrategies(debts, { extra_cents: extra, custom_order: customOrder, start_date: today() });
  return { debts, strategy, extra_cents: extra, plan, comparison };
}

// ---------- goals + milestones ----------
export async function listGoals(ws, user) {
  return q('SELECT * FROM netlife_goals WHERE workspace_id=? AND user_id=? ORDER BY (status="active") DESC, id', [ws, user]);
}
export async function getGoal(ws, user, id) {
  return one('SELECT * FROM netlife_goals WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, id]);
}
export async function upsertGoal(ws, user, g = {}) {
  const title = String(g.title || '').slice(0, 200);
  if (!title) throw Object.assign(new Error('goal title required'), { statusCode: 422 });
  if (g.id) {
    const cur = await getGoal(ws, user, g.id);
    if (!cur) return null;
    await q('UPDATE netlife_goals SET segment=?, title=?, target_cents=?, saved_cents=?, target_date=?, why=?, status=? WHERE workspace_id=? AND user_id=? AND id=?',
      [g.segment ?? cur.segment, title, cents(g.target_cents) ?? cur.target_cents, cents(g.saved_cents) ?? Number(cur.saved_cents), iso(g.target_date) ?? iso(cur.target_date), g.why ?? cur.why, g.status || cur.status, ws, user, g.id]);
    return getGoal(ws, user, g.id);
  }
  const r = await q('INSERT INTO netlife_goals (workspace_id, user_id, segment, title, target_cents, saved_cents, target_date, why, smart_json) VALUES (?,?,?,?,?,?,?,?,?)',
    [ws, user, g.segment || null, title, cents(g.target_cents), cents(g.saved_cents) ?? 0, iso(g.target_date), g.why || null, g.smart ? JSON.stringify(g.smart) : null]);
  return getGoal(ws, user, Number(r.insertId));
}
export async function listMilestones(ws, user) {
  return q('SELECT * FROM netlife_milestones WHERE workspace_id=? AND user_id=? ORDER BY id DESC LIMIT 50', [ws, user]);
}

// ---------- budget + transactions ----------
export async function listBudgets(ws, user) {
  return q('SELECT * FROM netlife_budgets WHERE workspace_id=? AND user_id=? ORDER BY category', [ws, user]);
}
export async function upsertBudget(ws, user, b = {}) {
  const category = String(b.category || '').slice(0, 60);
  if (!category) throw Object.assign(new Error('budget category required'), { statusCode: 422 });
  await q(`INSERT INTO netlife_budgets (workspace_id, user_id, category, limit_cents, is_sinking, sinking_target_cents, sinking_due) VALUES (?,?,?,?,?,?,?)
           ON DUPLICATE KEY UPDATE limit_cents=VALUES(limit_cents), is_sinking=VALUES(is_sinking), sinking_target_cents=VALUES(sinking_target_cents), sinking_due=VALUES(sinking_due)`,
    [ws, user, category, cents(b.limit_cents) ?? 0, b.is_sinking ? 1 : 0, cents(b.sinking_target_cents), iso(b.sinking_due)]);
  return one('SELECT * FROM netlife_budgets WHERE workspace_id=? AND user_id=? AND category=?', [ws, user, category]);
}
export async function addTransaction(ws, user, t = {}) {
  const amount = cents(t.amount_cents);
  if (amount === null) throw Object.assign(new Error('amount_cents required'), { statusCode: 422 });
  let accountId = null;
  if (t.account_id) { const acc = await getAccount(ws, user, t.account_id); if (!acc) return null; accountId = Number(acc.id); }
  const r = await q('INSERT INTO netlife_transactions (workspace_id, user_id, account_id, category, amount_cents, note, occurred_on) VALUES (?,?,?,?,?,?,?)',
    [ws, user, accountId, t.category ? String(t.category).slice(0, 60) : null, amount, t.note ? String(t.note).slice(0, 240) : null, iso(t.occurred_on) || today()]);
  return one('SELECT * FROM netlife_transactions WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, Number(r.insertId)]);
}
export async function listTransactions(ws, user, { month = null, limit = 100 } = {}) {
  if (month) return q('SELECT * FROM netlife_transactions WHERE workspace_id=? AND user_id=? AND DATE_FORMAT(occurred_on, "%Y-%m")=? ORDER BY occurred_on DESC, id DESC LIMIT ?', [ws, user, month, limit]);
  return q('SELECT * FROM netlife_transactions WHERE workspace_id=? AND user_id=? ORDER BY occurred_on DESC, id DESC LIMIT ?', [ws, user, limit]);
}
export async function budgetStatus(ws, user, month = null) {
  const m = month || today().slice(0, 7);
  const budgets = await listBudgets(ws, user);
  const tx = await q('SELECT category, SUM(amount_cents) AS spent FROM netlife_transactions WHERE workspace_id=? AND user_id=? AND amount_cents<0 AND DATE_FORMAT(occurred_on, "%Y-%m")=? GROUP BY category', [ws, user, m]);
  const spentBy = new Map(tx.map((r) => [r.category, Math.abs(Number(r.spent))]));
  const rows = budgets.map((b) => ({ ...b, spent_cents: spentBy.get(b.category) || 0, remaining_cents: Number(b.limit_cents) - (spentBy.get(b.category) || 0) }));
  const accounts = await listAccounts(ws, user);
  const cash = accounts.filter((a) => a.kind === 'asset' && a.category === 'cash').reduce((s, a) => s + Number(a.balance_cents), 0);
  const minimums = accounts.filter((a) => a.kind === 'liability').reduce((s, a) => s + (Number(a.minimum_cents) || 0), 0);
  const sinkingDue = budgets.filter((b) => b.is_sinking).reduce((s, b) => s + Math.max(0, (Number(b.sinking_target_cents) || 0) - (spentBy.get(b.category) || 0)) / 12, 0);
  const spentTotal = rows.reduce((s, r) => s + r.spent_cents, 0);
  const sts = safeToSpend({ cash_cents: cash, minimums_cents: minimums, sinking_due_cents: Math.round(sinkingDue), budget_spent_cents: spentTotal, budget_total_cents: rows.reduce((s, r) => s + Number(r.limit_cents), 0) });
  return { month: m, budgets: rows, safe_to_spend: sts };
}

// ---------- habits ----------
export async function listHabits(ws, user) {
  const habits = await q('SELECT * FROM netlife_habits WHERE workspace_id=? AND user_id=? AND archived_at IS NULL ORDER BY id', [ws, user]);
  const out = [];
  for (const h of habits) {
    const logs = await q('SELECT log_date, state FROM netlife_habit_logs WHERE workspace_id=? AND user_id=? AND habit_id=? ORDER BY log_date', [ws, user, h.id]);
    out.push({ ...h, streak: streak(logs.map((l) => ({ log_date: iso(l.log_date), state: l.state })), today()), logs: logs.slice(-14) });
  }
  return out;
}
export async function upsertHabit(ws, user, h = {}) {
  const title = String(h.title || '').slice(0, 200);
  if (!title) throw Object.assign(new Error('habit title required'), { statusCode: 422 });
  if (h.id) {
    const cur = await one('SELECT * FROM netlife_habits WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, h.id]);
    if (!cur) return null;
    await q('UPDATE netlife_habits SET title=?, segment=?, cadence=? WHERE workspace_id=? AND user_id=? AND id=?', [title, h.segment ?? cur.segment, h.cadence || cur.cadence, ws, user, h.id]);
    return one('SELECT * FROM netlife_habits WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, h.id]);
  }
  const r = await q('INSERT INTO netlife_habits (workspace_id, user_id, segment, title, cadence) VALUES (?,?,?,?,?)', [ws, user, h.segment || null, title, h.cadence || 'daily']);
  return one('SELECT * FROM netlife_habits WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, Number(r.insertId)]);
}
export async function logHabit(ws, user, { habit_id, state = 'done', log_date = null, note = null } = {}) {
  const habit = await one('SELECT * FROM netlife_habits WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, habit_id]);
  if (!habit) return null;
  const st = ['done', 'frozen', 'skipped', 'missed'].includes(state) ? state : 'done';
  if (st === 'frozen' && Number(habit.freezes_left) <= 0) throw Object.assign(new Error('no freezes left this period'), { statusCode: 422 });
  const day = iso(log_date) || today();
  const existing = await one('SELECT * FROM netlife_habit_logs WHERE workspace_id=? AND user_id=? AND habit_id=? AND log_date=?', [ws, user, habit_id, day]);
  await q(`INSERT INTO netlife_habit_logs (workspace_id, user_id, habit_id, log_date, state, note) VALUES (?,?,?,?,?,?)
           ON DUPLICATE KEY UPDATE state=VALUES(state), note=VALUES(note)`,
    [ws, user, habit_id, day, st, note ? String(note).slice(0, 240) : null]);
  if (st === 'frozen' && (!existing || existing.state !== 'frozen')) {
    await q('UPDATE netlife_habits SET freezes_left=GREATEST(0, freezes_left-1) WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, habit_id]);
  }
  const logs = await q('SELECT log_date, state FROM netlife_habit_logs WHERE workspace_id=? AND user_id=? AND habit_id=? ORDER BY log_date', [ws, user, habit_id]);
  return { habit_id: Number(habit_id), log_date: day, state: st, streak: streak(logs.map((l) => ({ log_date: iso(l.log_date), state: l.state })), today()) };
}

// ---------- todos + commitments ----------
export async function listTodos(ws, user, { state = null } = {}) {
  if (state) return q('SELECT * FROM netlife_todos WHERE workspace_id=? AND user_id=? AND state=? ORDER BY due_date IS NULL, due_date, id', [ws, user, state]);
  return q('SELECT * FROM netlife_todos WHERE workspace_id=? AND user_id=? ORDER BY (state="open") DESC, due_date IS NULL, due_date, id LIMIT 200', [ws, user]);
}
export async function addTodo(ws, user, t = {}) {
  const title = String(t.title || '').slice(0, 240);
  if (!title) throw Object.assign(new Error('todo title required'), { statusCode: 422 });
  const r = await q('INSERT INTO netlife_todos (workspace_id, user_id, title, segment, priority, due_date, delegated_to) VALUES (?,?,?,?,?,?,?)',
    [ws, user, title, t.segment || null, ['P1', 'P2', 'P3'].includes(t.priority) ? t.priority : 'P3', iso(t.due_date), t.delegated_to ? String(t.delegated_to).slice(0, 120) : null]);
  return one('SELECT * FROM netlife_todos WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, Number(r.insertId)]);
}
export async function setTodoState(ws, user, id, state) {
  const cur = await one('SELECT * FROM netlife_todos WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, id]);
  if (!cur) return null;
  await q('UPDATE netlife_todos SET state=? WHERE workspace_id=? AND user_id=? AND id=?', [state, ws, user, id]);
  return one('SELECT * FROM netlife_todos WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, id]);
}
export async function listCommitments(ws, user, { dueBefore = null } = {}) {
  if (dueBefore) return q('SELECT * FROM netlife_commitments WHERE workspace_id=? AND user_id=? AND state="open" AND due_date IS NOT NULL AND due_date<=? ORDER BY due_date', [ws, user, dueBefore]);
  return q('SELECT * FROM netlife_commitments WHERE workspace_id=? AND user_id=? ORDER BY (state="open") DESC, due_date IS NULL, due_date LIMIT 200', [ws, user]);
}
export async function upsertCommitment(ws, user, c = {}) {
  const title = String(c.title || '').slice(0, 240);
  if (!title) throw Object.assign(new Error('commitment title required'), { statusCode: 422 });
  if (c.id) {
    const cur = await one('SELECT * FROM netlife_commitments WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, c.id]);
    if (!cur) return null;
    await q('UPDATE netlife_commitments SET title=?, counterparty=?, due_date=?, cadence=?, state=? WHERE workspace_id=? AND user_id=? AND id=?',
      [title, c.counterparty ?? cur.counterparty, iso(c.due_date) ?? iso(cur.due_date), c.cadence ?? cur.cadence, c.state || cur.state, ws, user, c.id]);
    return one('SELECT * FROM netlife_commitments WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, c.id]);
  }
  const r = await q('INSERT INTO netlife_commitments (workspace_id, user_id, title, counterparty, due_date, cadence, stake_json) VALUES (?,?,?,?,?,?,?)',
    [ws, user, title, c.counterparty || null, iso(c.due_date), c.cadence || null, c.stake ? JSON.stringify(c.stake) : null]);
  return one('SELECT * FROM netlife_commitments WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, Number(r.insertId)]);
}

// ---------- wheel ----------
export async function rateSegment(ws, user, { segment, satisfaction, note = null, rated_on = null } = {}) {
  if (!SEGMENTS.includes(segment)) throw Object.assign(new Error('unknown segment'), { statusCode: 422 });
  const sat = Math.min(10, Math.max(1, Math.round(Number(satisfaction))));
  if (!Number.isFinite(sat)) throw Object.assign(new Error('satisfaction 1..10 required'), { statusCode: 422 });
  await q('INSERT INTO netlife_wheel_ratings (workspace_id, user_id, segment, satisfaction, note, rated_on) VALUES (?,?,?,?,?,?)',
    [ws, user, segment, sat, note ? String(note).slice(0, 2000) : null, iso(rated_on) || today()]);
  return wheel(ws, user);
}
export async function wheel(ws, user) {
  const ratings = await q('SELECT segment, satisfaction, rated_on FROM netlife_wheel_ratings WHERE workspace_id=? AND user_id=? ORDER BY rated_on, id', [ws, user]);
  return wheelSummary(ratings.map((r) => ({ segment: r.segment, satisfaction: Number(r.satisfaction), rated_on: iso(r.rated_on) })), today());
}

// ---------- health ----------
export async function logHealth(ws, user, { metric, value, unit = null, logged_on = null } = {}) {
  const m = String(metric || '').slice(0, 32);
  const v = Number(value);
  if (!m || !Number.isFinite(v)) throw Object.assign(new Error('metric and numeric value required'), { statusCode: 422 });
  const r = await q('INSERT INTO netlife_health_logs (workspace_id, user_id, metric, value, unit, logged_on) VALUES (?,?,?,?,?,?)',
    [ws, user, m, v, unit ? String(unit).slice(0, 16) : null, iso(logged_on) || today()]);
  return one('SELECT * FROM netlife_health_logs WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, Number(r.insertId)]);
}
export async function healthToday(ws, user, day = null) {
  const d = iso(day) || today();
  const rows = await q('SELECT * FROM netlife_health_logs WHERE workspace_id=? AND user_id=? AND logged_on=? ORDER BY id', [ws, user, d]);
  const latest = await q(`SELECT h.* FROM netlife_health_logs h JOIN (SELECT metric, MAX(id) AS max_id FROM netlife_health_logs WHERE workspace_id=? AND user_id=? GROUP BY metric) x ON x.max_id=h.id WHERE h.workspace_id=? AND h.user_id=? ORDER BY h.metric`, [ws, user, ws, user]);
  return { date: d, entries: rows, latest_by_metric: latest };
}

// ---------- subscriptions / documents / contacts ----------
export async function listSubscriptions(ws, user) {
  const rows = await q('SELECT * FROM netlife_subscriptions WHERE workspace_id=? AND user_id=? ORDER BY (state="active") DESC, renewal_date IS NULL, renewal_date', [ws, user]);
  const monthly = (s) => s.cadence === 'yearly' ? Number(s.amount_cents) / 12 : s.cadence === 'weekly' ? Number(s.amount_cents) * 52 / 12 : Number(s.amount_cents);
  const burn = rows.filter((s) => s.state === 'active').reduce((sum, s) => sum + monthly(s), 0);
  return { subscriptions: rows, monthly_burn_cents: Math.round(burn), yearly_burn_cents: Math.round(burn * 12) };
}
export async function upsertSubscription(ws, user, s = {}) {
  const name = String(s.name || '').slice(0, 160);
  if (!name) throw Object.assign(new Error('subscription name required'), { statusCode: 422 });
  if (s.id) {
    const cur = await one('SELECT * FROM netlife_subscriptions WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, s.id]);
    if (!cur) return null;
    await q('UPDATE netlife_subscriptions SET name=?, amount_cents=?, cadence=?, renewal_date=?, last_used=?, state=? WHERE workspace_id=? AND user_id=? AND id=?',
      [name, cents(s.amount_cents) ?? Number(cur.amount_cents), s.cadence || cur.cadence, iso(s.renewal_date) ?? iso(cur.renewal_date), iso(s.last_used) ?? iso(cur.last_used), s.state || cur.state, ws, user, s.id]);
    return one('SELECT * FROM netlife_subscriptions WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, s.id]);
  }
  const r = await q('INSERT INTO netlife_subscriptions (workspace_id, user_id, name, amount_cents, cadence, renewal_date, last_used) VALUES (?,?,?,?,?,?,?)',
    [ws, user, name, cents(s.amount_cents) ?? 0, s.cadence || 'monthly', iso(s.renewal_date), iso(s.last_used)]);
  return one('SELECT * FROM netlife_subscriptions WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, Number(r.insertId)]);
}
export async function listDocuments(ws, user) {
  return q('SELECT * FROM netlife_documents WHERE workspace_id=? AND user_id=? ORDER BY renewal_date IS NULL, renewal_date, id', [ws, user]);
}
export async function upsertDocument(ws, user, d = {}) {
  const title = String(d.title || '').slice(0, 200);
  if (!title || !d.doc_type) throw Object.assign(new Error('document type and title required'), { statusCode: 422 });
  if (d.id) {
    const cur = await one('SELECT * FROM netlife_documents WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, d.id]);
    if (!cur) return null;
    await q('UPDATE netlife_documents SET doc_type=?, title=?, issuer=?, renewal_date=?, location_note=?, handoff_notes=? WHERE workspace_id=? AND user_id=? AND id=?',
      [String(d.doc_type).slice(0, 40), title, d.issuer ?? cur.issuer, iso(d.renewal_date) ?? iso(cur.renewal_date), d.location_note ?? cur.location_note, d.handoff_notes ?? cur.handoff_notes, ws, user, d.id]);
    return one('SELECT * FROM netlife_documents WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, d.id]);
  }
  const r = await q('INSERT INTO netlife_documents (workspace_id, user_id, doc_type, title, issuer, renewal_date, location_note, handoff_notes) VALUES (?,?,?,?,?,?,?,?)',
    [ws, user, String(d.doc_type).slice(0, 40), title, d.issuer || null, iso(d.renewal_date), d.location_note || null, d.handoff_notes || null]);
  return one('SELECT * FROM netlife_documents WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, Number(r.insertId)]);
}
export async function listContacts(ws, user) {
  return q('SELECT * FROM netlife_contacts_personal WHERE workspace_id=? AND user_id=? ORDER BY name', [ws, user]);
}
export async function upsertContact(ws, user, c = {}) {
  const name = String(c.name || '').slice(0, 160);
  if (!name) throw Object.assign(new Error('contact name required'), { statusCode: 422 });
  if (c.id) {
    const cur = await one('SELECT * FROM netlife_contacts_personal WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, c.id]);
    if (!cur) return null;
    await q('UPDATE netlife_contacts_personal SET name=?, relationship=?, birthday=?, cadence_days=?, last_touch=?, notes=? WHERE workspace_id=? AND user_id=? AND id=?',
      [name, c.relationship ?? cur.relationship, c.birthday ?? cur.birthday, c.cadence_days ?? cur.cadence_days, iso(c.last_touch) ?? iso(cur.last_touch), c.notes ?? cur.notes, ws, user, c.id]);
    return one('SELECT * FROM netlife_contacts_personal WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, c.id]);
  }
  const r = await q('INSERT INTO netlife_contacts_personal (workspace_id, user_id, name, relationship, birthday, cadence_days, last_touch, notes) VALUES (?,?,?,?,?,?,?,?)',
    [ws, user, name, c.relationship || null, c.birthday || null, c.cadence_days ? Math.round(Number(c.cadence_days)) : null, iso(c.last_touch), c.notes || null]);
  return one('SELECT * FROM netlife_contacts_personal WHERE workspace_id=? AND user_id=? AND id=?', [ws, user, Number(r.insertId)]);
}

// ---------- the dual-hero summary (one source for shells + tools) ----------
export async function summary(ws, user) {
  const [profile, accounts, snapshots, board, goals, budget, habits, todos, commitments, wheelData, subs] = await Promise.all([
    getProfile(ws, user), listAccounts(ws, user), listSnapshots(ws, user), debtBoard(ws, user),
    listGoals(ws, user), budgetStatus(ws, user), listHabits(ws, user), listTodos(ws, user, { state: 'open' }),
    listCommitments(ws, user), wheel(ws, user), listSubscriptions(ws, user),
  ]);
  const nw = netWorth(accounts.map((a) => ({ ...a, balance_cents: Number(a.balance_cents) })), snapshots);
  const accountById = new Map(accounts.map((a) => [Number(a.id), a]));
  nw.movers = nw.movers.map((m) => ({ ...m, name: accountById.get(m.account_id)?.name || null }));
  const in30 = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  return {
    profile: profile || null,
    onboarded: !!profile?.onboarded_at,
    net_worth: nw,
    wheel: wheelData,
    debt: { strategy: board.strategy, extra_cents: board.extra_cents, debt_free_date: board.plan.debt_free_date, months: board.plan.months, total_interest_cents: board.plan.total_interest_cents, interest_saved_cents: board.plan.interest_saved_cents, next_milestone: board.plan.milestones.find((m) => m.month >= 0) || null, debts: board.debts },
    goals: goals.filter((g) => g.status === 'active').slice(0, 8),
    safe_to_spend: budget.safe_to_spend,
    habits_today: habits.map((h) => ({ id: Number(h.id), title: h.title, segment: h.segment, streak: h.streak, logged_today: h.logs.some((l) => iso(l.log_date) === today()) })),
    todos_open: todos.slice(0, 10),
    commitments_due: commitments.filter((c) => c.state === 'open' && c.due_date && iso(c.due_date) <= in30).slice(0, 10),
    subscriptions: { count: subs.subscriptions.filter((s) => s.state === 'active').length, monthly_burn_cents: subs.monthly_burn_cents },
  };
}

// ---------- export + purge (§NL.5 rules 6/7: the seat's data is theirs) ----------
export async function exportAll(ws, user) {
  const tables = ['netlife_profiles', 'netlife_accounts', 'netlife_balance_snapshots', 'netlife_debt_plans', 'netlife_goals', 'netlife_milestones', 'netlife_budgets', 'netlife_transactions', 'netlife_habits', 'netlife_habit_logs', 'netlife_todos', 'netlife_commitments', 'netlife_wheel_ratings', 'netlife_health_logs', 'netlife_contacts_personal', 'netlife_documents', 'netlife_subscriptions'];
  const out = {};
  for (const t of tables) out[t] = await q(`SELECT * FROM ${t} WHERE workspace_id=? AND user_id=?`, [ws, user]);
  return out;
}
export async function purgeAll(ws, user) {
  const tables = ['netlife_balance_snapshots', 'netlife_habit_logs', 'netlife_milestones', 'netlife_transactions', 'netlife_wheel_ratings', 'netlife_health_logs', 'netlife_accounts', 'netlife_debt_plans', 'netlife_goals', 'netlife_budgets', 'netlife_habits', 'netlife_todos', 'netlife_commitments', 'netlife_contacts_personal', 'netlife_documents', 'netlife_subscriptions', 'netlife_profiles'];
  let deleted = 0;
  for (const t of tables) { const r = await q(`DELETE FROM ${t} WHERE workspace_id=? AND user_id=?`, [ws, user]); deleted += Number(r.affectedRows) || 0; }
  return { deleted_rows: deleted };
}
