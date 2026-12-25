// Net Life Stage NL-A — harness tools (NET_LIFE only; this module loads only
// while the flag is on, and the ia.js toolkit block exists only then too, so
// flag-off these tools do not exist and dispatch answers 404 unknown_tool).
//
// THE SEAT RULE (brief §NL.4.3/§NL.5): the seat is ctx.user.id — the user the
// verified credential/session belongs to. No tool here accepts a user_id,
// seat, or owner argument; one in the input is ignored by construction. A
// key bound to seat B physically cannot read seat A's Net Life through these
// tools, and neither can the workspace owner's key: the owner's seat is the
// owner's own (empty) Net Life.
import { registerTool } from './registry.js';
import * as NL from '../netlife/store.js';

const seatOf = (ctx) => ({ ws: ctx.workspace.id, user: ctx.user?.id ?? ctx.req?.auth?.user?.id ?? null });
const noSeat = () => ({ state: 'empty', statusCode: 404, message: 'Net Life is not available for this credential.' });
const ok = (extra) => ({ state: 'ok', ...extra });
const money = (c) => `$${(Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function guard(ctx) {
  const s = seatOf(ctx);
  return s.user ? s : null;
}

async function summaryTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const sum = await NL.summary(s.ws, s.user);
  return ok({
    title: 'Net Life — Summary',
    kpis: [
      { label: 'Net worth', value: money(sum.net_worth.net_worth_cents), sub: `Assets ${money(sum.net_worth.assets_cents)} · Debts ${money(sum.net_worth.liabilities_cents)}` },
      { label: 'Wheel balance', value: sum.wheel.balance ?? '—', sub: sum.wheel.flat_spot ? `Flat spot: ${sum.wheel.flat_spot.segment} (${sum.wheel.flat_spot.satisfaction}/10)` : 'Not rated yet' },
      { label: 'Safe to spend', value: money(sum.safe_to_spend.safe_to_spend_cents) },
      { label: 'Debt-free date', value: sum.debt.debt_free_date || '—', sub: sum.debt.months ? `${sum.debt.months} months · ${money(sum.debt.interest_saved_cents)} interest saved vs minimums` : 'No debts on the board' },
    ],
    extra: { summary: sum },
    computed: 'Net worth = assets − liabilities from your own Net Life accounts. Wheel balance = mean of your latest segment ratings. Safe-to-spend = cash − minimums − sinking funds due − budget spent this cycle. All figures are this seat only.',
  });
}

async function netWorthTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const accounts = await NL.listAccounts(s.ws, s.user);
  const snaps = await NL.listSnapshots(s.ws, s.user);
  const { netWorth } = await import('../netlife/summary.js');
  const nw = netWorth(accounts.map((a) => ({ ...a, balance_cents: Number(a.balance_cents) })), snaps);
  return ok({
    title: 'Net Life — Net Worth',
    kpis: [{ label: 'Net worth', value: money(nw.net_worth_cents) }, { label: 'Assets', value: money(nw.assets_cents) }, { label: 'Liabilities', value: money(nw.liabilities_cents) }],
    tables: [{ title: 'Accounts', columns: [{ key: 'name', label: 'Account' }, { key: 'kind', label: 'Kind' }, { key: 'category', label: 'Category' }, { key: 'balance', label: 'Balance', align: 'right' }], rows: accounts.map((a) => ({ name: a.name, kind: a.kind, category: a.category, balance: money(a.balance_cents) })) }],
    extra: { net_worth: nw, accounts },
  });
}

async function debtPlanTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const board = await NL.debtBoard(s.ws, s.user);
  return ok({
    title: 'Net Life — Debt Plan',
    kpis: [
      { label: 'Strategy', value: board.strategy },
      { label: 'Debt-free date', value: board.plan.debt_free_date || '—' },
      { label: 'Total interest', value: money(board.plan.total_interest_cents) },
      { label: 'Interest saved vs minimums', value: money(board.plan.interest_saved_cents) },
    ],
    tables: [{ title: 'Debts (payoff order)', columns: [{ key: 'name', label: 'Debt' }, { key: 'balance', label: 'Balance', align: 'right' }, { key: 'apr', label: 'APR', align: 'right' }, { key: 'minimum', label: 'Minimum', align: 'right' }, { key: 'payoff', label: 'Payoff month', align: 'right' }], rows: board.plan.order.map((o) => { const d = board.debts.find((x) => x.id === o.id) || {}; return { name: o.name, balance: money(d.balance_cents), apr: `${d.apr ?? 0}%`, minimum: money(d.minimum_cents), payoff: o.payoff_month }; }) }],
    extra: { board },
    computed: 'The pure payoff engine: minimums first, then the whole outlay (minimums + extra) attacks debts in strategy order; a cleared debt\u2019s entire payment rolls into the next. Interest accrues monthly at APR/1200 on the opening balance.',
  });
}

async function goalsTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const goals = await NL.listGoals(s.ws, s.user);
  return ok({ title: 'Net Life — Goals', tables: [{ title: 'Goals', columns: [{ key: 'title', label: 'Goal' }, { key: 'segment', label: 'Segment' }, { key: 'saved', label: 'Saved', align: 'right' }, { key: 'target', label: 'Target', align: 'right' }, { key: 'date', label: 'By' }], rows: goals.map((g) => ({ title: g.title, segment: g.segment || '', saved: money(g.saved_cents), target: g.target_cents ? money(g.target_cents) : '—', date: g.target_date ? String(g.target_date).slice(0, 10) : '' })) }], extra: { goals } });
}

async function budgetStatusTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const status = await NL.budgetStatus(s.ws, s.user);
  return ok({ title: 'Net Life — Budget', kpis: [{ label: 'Safe to spend', value: money(status.safe_to_spend.safe_to_spend_cents) }], tables: [{ title: `Budgets — ${status.month}`, columns: [{ key: 'category', label: 'Category' }, { key: 'spent', label: 'Spent', align: 'right' }, { key: 'limit', label: 'Limit', align: 'right' }, { key: 'remaining', label: 'Remaining', align: 'right' }], rows: status.budgets.map((b) => ({ category: b.category, spent: money(b.spent_cents), limit: money(b.limit_cents), remaining: money(b.remaining_cents) })) }], extra: { status } });
}

async function habitsTodayTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const habits = await NL.listHabits(s.ws, s.user);
  const sum = await NL.summary(s.ws, s.user);
  return ok({ title: 'Net Life — Habits Today', tables: [{ title: 'Habits', columns: [{ key: 'title', label: 'Habit' }, { key: 'streak', label: 'Current streak', align: 'right' }, { key: 'best', label: 'Previous best', align: 'right' }, { key: 'today', label: 'Today' }], rows: habits.map((h) => ({ title: h.title, streak: h.streak.current, best: h.streak.previous_best, today: sum.habits_today.find((x) => x.id === Number(h.id))?.logged_today ? 'logged' : 'open' })) }], extra: { habits } });
}

async function wheelTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  if (ctx.req?.method === 'POST' || ctx.input?.action === 'rate' || ctx.req?.body?.segment) return null; // handled by wheel-rate
  const w = await NL.wheel(s.ws, s.user);
  return ok({ title: 'Net Life — Wheel of Life', kpis: [{ label: 'Balance', value: w.balance ?? '—' }, { label: 'Flat spot', value: w.flat_spot ? `${w.flat_spot.segment} (${w.flat_spot.satisfaction}/10)` : '—' }], tables: [{ title: 'Segments', columns: [{ key: 'segment', label: 'Segment' }, { key: 'satisfaction', label: 'Satisfaction', align: 'right' }, { key: 'rated_on', label: 'Rated' }], rows: w.segments.map((x) => ({ segment: x.segment, satisfaction: x.satisfaction ?? '—', rated_on: x.rated_on || '' })) }], extra: { wheel: w } });
}

async function healthTodayTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const h = await NL.healthToday(s.ws, s.user);
  return ok({ title: 'Net Life — Health Today', extra: { health: h }, tables: [{ title: `Entries — ${h.date}`, columns: [{ key: 'metric', label: 'Metric' }, { key: 'value', label: 'Value', align: 'right' }, { key: 'unit', label: 'Unit' }], rows: h.entries.map((e) => ({ metric: e.metric, value: e.value, unit: e.unit || '' })) }] });
}

async function commitmentsDueTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const in30 = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
  const due = await NL.listCommitments(s.ws, s.user, { dueBefore: in30 });
  const todos = await NL.listTodos(s.ws, s.user, { state: 'open' });
  return ok({ title: 'Net Life — Commitments Due', tables: [
    { title: 'Commitments due in 30 days', columns: [{ key: 'title', label: 'Commitment' }, { key: 'who', label: 'With' }, { key: 'due', label: 'Due' }], rows: due.map((c) => ({ title: c.title, who: c.counterparty || '', due: c.due_date ? String(c.due_date).slice(0, 10) : '' })) },
    { title: 'Open to-dos', columns: [{ key: 'title', label: 'To-do' }, { key: 'priority', label: 'Priority' }, { key: 'due', label: 'Due' }], rows: todos.slice(0, 25).map((t) => ({ title: t.title, priority: t.priority, due: t.due_date ? String(t.due_date).slice(0, 10) : '' })) },
  ], extra: { commitments: due, todos } });
}

async function subscriptionsTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const subs = await NL.listSubscriptions(s.ws, s.user);
  return ok({ title: 'Net Life — Subscriptions', kpis: [{ label: 'Monthly burn', value: money(subs.monthly_burn_cents) }, { label: 'Yearly burn', value: money(subs.yearly_burn_cents) }], tables: [{ title: 'Subscriptions', columns: [{ key: 'name', label: 'Name' }, { key: 'amount', label: 'Amount', align: 'right' }, { key: 'cadence', label: 'Cadence' }, { key: 'renewal', label: 'Renews' }, { key: 'state', label: 'State' }], rows: subs.subscriptions.map((x) => ({ name: x.name, amount: money(x.amount_cents), cadence: x.cadence, renewal: x.renewal_date ? String(x.renewal_date).slice(0, 10) : '', state: x.state })) }], extra: { subscriptions: subs } });
}

// ---- record tools (the seat writes its own data; nothing here can name
// another seat — see the seat rule above) ----
function bodyOf(ctx) { return { ...(ctx.req?.body || {}), ...(ctx.input || {}) }; }

async function logHabitTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const b = bodyOf(ctx);
  const r = await NL.logHabit(s.ws, s.user, { habit_id: Number(b.habit_id), state: b.state || 'done', log_date: b.log_date || null, note: b.note || null });
  if (!r) return { state: 'empty', statusCode: 404, message: 'Habit not found.' };
  return ok({ title: 'Net Life — Habit Logged', flash: `Logged ${r.state} for ${r.log_date}. Current streak ${r.streak.current}.`, extra: { result: r } });
}

async function logHealthTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const b = bodyOf(ctx);
  const r = await NL.logHealth(s.ws, s.user, { metric: b.metric, value: b.value, unit: b.unit || null, logged_on: b.logged_on || null });
  return ok({ title: 'Net Life — Health Logged', flash: `${r.metric}: ${r.value}${r.unit ? ' ' + r.unit : ''} on ${String(r.logged_on).slice(0, 10)}.`, extra: { entry: r } });
}

async function logTransactionTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const b = bodyOf(ctx);
  const r = await NL.addTransaction(s.ws, s.user, { account_id: b.account_id ? Number(b.account_id) : null, category: b.category || null, amount_cents: b.amount_cents, note: b.note || null, occurred_on: b.occurred_on || null });
  if (!r) return { state: 'empty', statusCode: 404, message: 'Account not found.' };
  return ok({ title: 'Net Life — Transaction Logged', extra: { transaction: r } });
}

async function addTodoTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const b = bodyOf(ctx);
  const r = await NL.addTodo(s.ws, s.user, { title: b.title, segment: b.segment || null, priority: b.priority || 'P3', due_date: b.due_date || null, delegated_to: b.delegated_to || null });
  return ok({ title: 'Net Life — To-Do Added', extra: { todo: r } });
}

async function completeTodoTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const b = bodyOf(ctx);
  const r = await NL.setTodoState(s.ws, s.user, Number(b.todo_id || b.id), 'done');
  if (!r) return { state: 'empty', statusCode: 404, message: 'To-do not found.' };
  return ok({ title: 'Net Life — To-Do Done', extra: { todo: r } });
}

async function wheelRateTool(ctx) {
  const s = guard(ctx); if (!s) return noSeat();
  const b = bodyOf(ctx);
  const w = await NL.rateSegment(s.ws, s.user, { segment: b.segment, satisfaction: b.satisfaction, note: b.note || null, rated_on: b.rated_on || null });
  return ok({ title: 'Net Life — Segment Rated', flash: w.flat_spot ? `Flat spot now: ${w.flat_spot.segment} (${w.flat_spot.satisfaction}/10).` : 'Rated.', extra: { wheel: w } });
}

registerTool('netlife/summary', summaryTool);
registerTool('netlife/net-worth', netWorthTool);
registerTool('netlife/debt-plan', debtPlanTool);
registerTool('netlife/goals', goalsTool);
registerTool('netlife/budget-status', budgetStatusTool);
registerTool('netlife/habits-today', habitsTodayTool);
registerTool('netlife/wheel', wheelTool);
registerTool('netlife/health-today', healthTodayTool);
registerTool('netlife/commitments-due', commitmentsDueTool);
registerTool('netlife/subscriptions', subscriptionsTool);
registerTool('netlife/log-habit', logHabitTool);
registerTool('netlife/log-health', logHealthTool);
registerTool('netlife/log-transaction', logTransactionTool);
registerTool('netlife/add-todo', addTodoTool);
registerTool('netlife/complete-todo', completeTodoTool);
registerTool('netlife/wheel-rate', wheelRateTool);
