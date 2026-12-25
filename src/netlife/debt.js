// Net Life — the debt payoff engine (brief §NL.2.3). Pure functions, integer
// cents, no DB, no I/O: the same math serves the shells, the harness tools
// and the tests. Five strategies (avalanche, snowball, hybrid, custom,
// minimums-only baseline), full rollover (a cleared debt's ENTIRE payment —
// minimum included — attacks the next debt; total monthly outlay stays
// constant until the last debt dies), a snowflake micro-payment layer, an
// extra-payment simulator (computePlan IS the simulator: vary extra_cents),
// and the milestone ladder.
//
// Convention (stated, so fixtures are reproducible): interest accrues
// monthly at apr/1200 on the opening balance, rounded to the cent; minimums
// are paid first, then the remaining outlay attacks debts in strategy
// order. interest_saved_cents is measured against the minimums-only
// baseline under the same convention.

export const STRATEGIES = ['avalanche', 'snowball', 'hybrid', 'custom'];

export function addMonths(dateStr, n) {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0)).getUTCDate();
  dt.setUTCDate(Math.min(d, last));
  return dt.toISOString().slice(0, 10);
}

function priorityOrder(state, strategy, customOrder) {
  const alive = state.filter((d) => d.balance > 0);
  if (strategy === 'snowball') {
    return alive.sort((a, b) => (a.balance - a.minPaid) - (b.balance - b.minPaid) || b.apr - a.apr);
  }
  if (strategy === 'hybrid') {
    const maxApr = Math.max(...alive.map((d) => d.apr), 0) || 1;
    const maxBal = Math.max(...alive.map((d) => d.balance), 0) || 1;
    const score = (d) => 0.5 * (d.apr / maxApr) + 0.5 * (1 - d.balance / maxBal);
    return alive.sort((a, b) => score(b) - score(a) || b.apr - a.apr);
  }
  if (strategy === 'custom' && Array.isArray(customOrder) && customOrder.length) {
    const rank = new Map(customOrder.map((id, i) => [id, i]));
    return alive.sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999) || b.apr - a.apr);
  }
  // avalanche (default): highest APR first, smallest balance breaks ties
  return alive.sort((a, b) => b.apr - a.apr || a.balance - b.balance);
}

function simulate(debts, { strategy = 'avalanche', extra_cents = 0, custom_order = null, snowflakes = [] } = {}) {
  const state = debts
    .filter((d) => d.balance_cents > 0)
    .map((d) => ({ id: d.id, name: d.name, balance: Math.round(d.balance_cents), apr: Number(d.apr) || 0, minimum: Math.max(0, Math.round(d.minimum_cents) || 0), minPaid: 0 }));
  const totalOutlay = state.reduce((s, d) => s + d.minimum, 0) + Math.max(0, Math.round(extra_cents) || 0);
  const flakeByMonth = new Map();
  let snowflakeTotal = 0;
  for (const f of snowflakes || []) {
    const amt = Math.max(0, Math.round(f.amount_cents) || 0);
    if (!amt || !(f.month >= 1)) continue;
    flakeByMonth.set(f.month, (flakeByMonth.get(f.month) || 0) + amt);
    snowflakeTotal += amt;
  }
  let totalInterest = 0;
  const order = [];
  const schedule = [];
  let months = null;
  for (let month = 1; month <= 1200; month++) {
    for (const d of state) {
      if (d.balance > 0) {
        const i = Math.round((d.balance * d.apr) / 1200);
        d.balance += i;
        totalInterest += i;
      }
    }
    let budget = totalOutlay + (flakeByMonth.get(month) || 0);
    const payments = new Map();
    for (const d of state) {
      d.minPaid = 0;
      if (d.balance > 0) {
        const p = Math.min(d.minimum, d.balance);
        d.minPaid = p;
        payments.set(d.id, p);
        budget -= p;
      }
    }
    for (const d of priorityOrder(state, strategy, custom_order)) {
      if (budget <= 0) break;
      const owed = d.balance - (payments.get(d.id) || 0);
      if (owed <= 0) continue;
      const add = Math.min(budget, owed);
      payments.set(d.id, (payments.get(d.id) || 0) + add);
      budget -= add;
    }
    let paidTotal = 0;
    for (const d of state) {
      const p = payments.get(d.id) || 0;
      if (p > 0) {
        d.balance -= p;
        paidTotal += p;
        if (d.balance <= 0 && !order.some((o) => o.id === d.id)) order.push({ id: d.id, name: d.name, payoff_month: month });
      }
    }
    const remaining = state.reduce((s, d) => s + Math.max(0, d.balance), 0);
    schedule.push({ month, paid_cents: paidTotal, remaining_cents: remaining, payments: state.filter((d) => (payments.get(d.id) || 0) > 0).map((d) => ({ id: d.id, paid_cents: payments.get(d.id) })) });
    if (remaining <= 0) { months = month; break; }
  }
  return { months, total_interest_cents: totalInterest, order, schedule, snowflake_total_cents: snowflakeTotal, cleared: months !== null };
}

const MILESTONE_WEIGHT = { first_debt_cleared: 10, payment_rolled_over: 20, pct_cleared_25: 30, pct_cleared_50: 40, pct_cleared_75: 50, debt_free: 60 };

function milestones(sim, originalTotal) {
  const out = [];
  if (!sim.cleared) return out;
  if (sim.order.length) {
    out.push({ kind: 'first_debt_cleared', month: sim.order[0].payoff_month, debt_id: sim.order[0].id });
    if (sim.order.length > 1 || sim.months > sim.order[0].payoff_month) out.push({ kind: 'payment_rolled_over', month: sim.order[0].payoff_month, debt_id: sim.order[0].id });
  }
  for (const pct of [25, 50, 75]) {
    const row = sim.schedule.find((r) => originalTotal - r.remaining_cents >= (originalTotal * pct) / 100);
    if (row) out.push({ kind: `pct_cleared_${pct}`, month: row.month });
  }
  out.push({ kind: 'debt_free', month: sim.months });
  return out.sort((a, b) => (MILESTONE_WEIGHT[a.kind] ?? 99) - (MILESTONE_WEIGHT[b.kind] ?? 99));
}

export function computePlan(debts, opts = {}) {
  const start = opts.start_date || new Date().toISOString().slice(0, 10);
  const live = (debts || []).filter((d) => d.balance_cents > 0);
  const originalTotal = live.reduce((s, d) => s + Math.round(d.balance_cents), 0);
  if (!live.length) {
    return { strategy: opts.strategy || 'avalanche', months: 0, total_interest_cents: 0, interest_saved_cents: 0, debt_free_date: start, start_date: start, order: [], schedule: [], milestones: [{ kind: 'debt_free', month: 0 }], snowflake_total_cents: 0, never_clears: false };
  }
  const sim = simulate(live, opts);
  const baseline = simulate(live, { strategy: 'avalanche', extra_cents: 0 });
  const plan = {
    strategy: opts.strategy || 'avalanche',
    months: sim.months,
    total_interest_cents: sim.total_interest_cents,
    interest_saved_cents: Math.max(0, baseline.total_interest_cents - sim.total_interest_cents),
    debt_free_date: sim.cleared ? addMonths(start, sim.months) : null,
    start_date: start,
    order: sim.order,
    schedule: sim.cleared ? sim.schedule : sim.schedule.slice(0, 12),
    milestones: milestones(sim, originalTotal),
    snowflake_total_cents: sim.snowflake_total_cents,
    never_clears: !sim.cleared,
    baseline: { months: baseline.months, total_interest_cents: baseline.total_interest_cents },
  };
  return plan;
}

export function compareStrategies(debts, opts = {}) {
  const out = {};
  let avalancheInterest = null;
  for (const strategy of STRATEGIES) {
    const plan = computePlan(debts, { ...opts, strategy });
    out[strategy] = plan;
    if (strategy === 'avalanche') avalancheInterest = plan.total_interest_cents;
  }
  for (const strategy of STRATEGIES) {
    out[strategy].vs_avalanche_interest_cents = avalancheInterest === null ? 0 : out[strategy].total_interest_cents - avalancheInterest;
  }
  return out;
}
