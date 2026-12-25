// Net Life Stage NL-A — both shells, one renderer, one store (flag NET_LIFE,
// default off; both shells 404 while off):
//   ROS:     GET/POST /ros/net-life?project=N
//   Classic: GET/POST /net-life
// THE SEAT RULE: the seat is the signed-in user (session auth in Classic,
// req.auth.user in ROS) — there is no ?user= parameter, no admin view, no
// workspace view. An owner/admin opening Net Life sees their OWN Net Life.
// The project (ROS) is shell context only; Net Life data never touches it.
import { config } from '../config.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import * as NL from '../netlife/store.js';
import { SEGMENTS } from '../netlife/summary.js';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const money = (c) => `$${(Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dollars = (v) => Math.round(Number(v || 0) * 100);
const iso = (d) => (d ? String(d).slice(0, 10) : '');
export const netLifeEnabled = () => !!config.netlife?.enabled;

const CSS = `<style>
.nl{max-width:920px;margin:0 auto;padding:8px 4px 48px;font-family:system-ui,sans-serif}
.nl h1{font-size:26px;margin:6px 0}.nl h2{font-size:18px;margin:22px 0 8px}.nl h3{font-size:15px;margin:14px 0 6px}
.nl .heroes{display:grid;grid-template-columns:1fr 1fr;gap:14px}@media(max-width:640px){.nl .heroes{grid-template-columns:1fr}}
.nl .hero{border:1px solid #d6d3cd;border-radius:12px;padding:16px}
.nl .hero .big{font-size:30px;font-weight:700}.nl .hero .sub{opacity:.8;font-size:13px}
.nl table{border-collapse:collapse;width:100%;font-size:14px}.nl th,.nl td{border-bottom:1px solid #e7e5e0;padding:5px 8px;text-align:left}
.nl td.r,.nl th.r{text-align:right}
.nl label{display:block;margin:8px 0;font-size:14px}.nl input,.nl select,.nl textarea{padding:5px 8px;border:1px solid #d6d3cd;border-radius:6px}
.nl .row{display:flex;gap:10px;flex-wrap:wrap;align-items:end}.nl .err{border:1px solid #b91c1c;color:#b91c1c;border-radius:8px;padding:8px 12px}
.nl .note{border:1px solid #15803d;color:#14532d;border-radius:8px;padding:8px 12px}
.nl .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:10px}
.nl .card{border:1px solid #d6d3cd;border-radius:10px;padding:12px}.nl .card a{font-weight:600}
.nl .pill{display:inline-block;border:1px solid #d6d3cd;border-radius:999px;padding:1px 9px;font-size:12px;margin-right:4px}
.nl nav a{margin-right:12px}.nl .muted{opacity:.75;font-size:13px}
</style>`;

const page = (title, inner) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title></head><body>${inner}</body></html>`;

function nav(base, projectQ) {
  const links = [['', 'Home'], ['accounts', 'Accounts'], ['debt', 'Debt'], ['goals', 'Goals'], ['budget', 'Budget'], ['habits', 'Habits & To-Dos'], ['wheel', 'Wheel'], ['health', 'Health'], ['subscriptions', 'Subscriptions'], ['documents', 'Documents'], ['contacts', 'People']];
  return `<nav>${links.map(([k, label]) => `<a href="${base}${k ? '/' + k : ''}${projectQ}">${label}</a>`).join('')}</nav>`;
}

export function renderHome(sum, base, projectQ) {
  const w = sum.wheel;
  const flat = w.flat_spot ? `${esc(w.flat_spot.segment)} at ${w.flat_spot.satisfaction}/10 — the flat spot` : 'Rate your segments to find the flat spot';
  const movers = sum.net_worth.movers.slice(0, 3).map((m) => `<div class="sub">${esc(m.name || 'Account')}: ${m.change_cents >= 0 ? '+' : ''}${money(m.change_cents)}</div>`).join('');
  const habits = sum.habits_today.map((h) => `<li>${esc(h.title)} — streak ${h.streak.current}${h.logged_today ? ' · logged today' : ''} <form method="post" action="${base}/habits/log${projectQ}" style="display:inline"><input type="hidden" name="habit_id" value="${h.id}"><input type="hidden" name="state" value="done"><button type="submit">Done</button></form> <form method="post" action="${base}/habits/log${projectQ}" style="display:inline"><input type="hidden" name="habit_id" value="${h.id}"><input type="hidden" name="state" value="skipped"><button type="submit">Skip</button></form> <form method="post" action="${base}/habits/log${projectQ}" style="display:inline"><input type="hidden" name="habit_id" value="${h.id}"><input type="hidden" name="state" value="frozen"><button type="submit">Freeze</button></form></li>`).join('');
  const todos = sum.todos_open.map((t) => `<li>${esc(t.title)} <span class="pill">${esc(t.priority)}</span>${t.due_date ? `<span class="muted">due ${iso(t.due_date)}</span>` : ''} <form method="post" action="${base}/todos/complete${projectQ}" style="display:inline"><input type="hidden" name="id" value="${t.id}"><button type="submit">Done</button></form></li>`).join('');
  const due = sum.commitments_due.map((c) => `<li>${esc(c.title)}${c.counterparty ? ` — ${esc(c.counterparty)}` : ''} <span class="muted">due ${iso(c.due_date)}</span></li>`).join('');
  return `${CSS}<div class="nl"><h1>Net Life</h1>${nav(base, projectQ)}
<div class="heroes">
<section class="hero"><div class="sub">Net worth</div><div class="big">${money(sum.net_worth.net_worth_cents)}</div><div class="sub">Assets ${money(sum.net_worth.assets_cents)} · Debts ${money(sum.net_worth.liabilities_cents)}</div>${movers}${sum.debt.debt_free_date ? `<div class="sub">Debt-free: <strong>${sum.debt.debt_free_date}</strong> (${sum.debt.months} months, ${money(sum.debt.interest_saved_cents)} interest saved vs minimums)</div>` : ''}</section>
<section class="hero"><div class="sub">Wheel of life</div><div class="big">${w.balance ?? '—'}<span style="font-size:16px">/10 balance</span></div><div class="sub">${flat}</div><div class="sub">${w.segments.map((s) => `${esc(s.segment)} ${s.satisfaction ?? '–'}`).join(' · ')}</div><div class="sub"><a href="${base}/wheel${projectQ}">Rate / re-rate</a></div></section>
</div>
<h2>Today</h2>
<p>Safe to spend: <strong>${money(sum.safe_to_spend.safe_to_spend_cents)}</strong> <span class="muted">(cash − minimums − sinking funds − budget spent)</span></p>
<h3>Habits</h3>${habits ? `<ul>${habits}</ul>` : '<p class="muted">No habits yet — add one under Habits &amp; To-Dos.</p>'}
<h3>Priorities</h3>${todos ? `<ul>${todos}</ul>` : '<p class="muted">No open to-dos.</p>'}
${due ? `<h3>Commitments due in 30 days</h3><ul>${due}</ul>` : ''}
<h2>Modules</h2><div class="grid">
<div class="card"><a href="${base}/accounts${projectQ}">Accounts</a><p class="muted">Every asset and debt, balances and snapshots.</p></div>
<div class="card"><a href="${base}/debt${projectQ}">Debt board</a><p class="muted">Payoff order, simulator, milestones. ${sum.subscriptions.count ? `Subscriptions burn ${money(sum.subscriptions.monthly_burn_cents)}/mo.` : ''}</p></div>
<div class="card"><a href="${base}/goals${projectQ}">Goals</a><p class="muted">${sum.goals.length} active goal${sum.goals.length === 1 ? '' : 's'}.</p></div>
<div class="card"><a href="${base}/budget${projectQ}">Budget</a><p class="muted">Envelopes, sinking funds, safe-to-spend.</p></div>
<div class="card"><a href="${base}/wheel${projectQ}">Wheel &amp; domains</a><p class="muted">Rate → goal → habit → review, per segment.</p></div>
<div class="card"><a href="${base}/health${projectQ}">Health</a><p class="muted">Thirty-second manual quick-log.</p></div>
</div></div>`;
}

export function renderOnboarding(base, projectQ, error = null) {
  return `${CSS}<div class="nl"><h1>Net Life — five-minute setup</h1>
<p>Manual first, on purpose: you type the numbers, you own the numbers. Bank sync is a later stage. Everything here is yours alone — no one else in this workspace, not even the owner, can see it.</p>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="${base}/onboard${projectQ}">
<h2>1 · Your accounts</h2>
<p class="muted">One row per account to start — you can add the rest after. Balances in dollars.</p>
${[0, 1, 2].map((i) => `<div class="row"><label>Name <input type="text" name="acc_name_${i}" placeholder="e.g. Checking / Visa / Mortgage"></label><label>Kind <select name="acc_kind_${i}"><option value="asset">Asset</option><option value="liability">Debt</option></select></label><label>Balance $ <input type="number" step="0.01" name="acc_balance_${i}"></label><label>APR % (debts) <input type="number" step="0.01" name="acc_apr_${i}"></label><label>Minimum $ (debts) <input type="number" step="0.01" name="acc_min_${i}"></label></div>`).join('')}
<h2>2 · First wheel rating</h2>
<p class="muted">One honest number per segment, 1–10. It is a snapshot, not a judgment.</p>
<div class="row">${SEGMENTS.map((s) => `<label>${esc(s)} <input type="number" name="wheel_${s}" min="1" max="10" style="width:64px"></label>`).join('')}</div>
<h2>3 · One goal</h2>
<label>Goal <input type="text" name="goal_title" placeholder="e.g. Debt-free by Christmas" style="min-width:280px"></label>
<label>Target $ <input type="number" step="0.01" name="goal_target"></label>
<label>By <input type="date" name="goal_date"></label>
<h2>4 · One habit</h2>
<label>Habit <input type="text" name="habit_title" placeholder="e.g. Walk 20 minutes" style="min-width:280px"></label>
<label>Segment <select name="habit_segment">${SEGMENTS.map((s) => `<option value="${s}">${s}</option>`).join('')}</select></label>
<h2>5 · Your north star</h2>
<label>Primary goal <select name="primary_goal"><option value="debt">Kill debt</option><option value="wealth">Build wealth</option><option value="balance">Balance the wheel</option><option value="health">Health first</option></select></label>
<label>North star (one line) <input type="text" name="north_star" style="min-width:320px"></label>
<p><button type="submit">Start my Net Life</button></p></form></div>`;
}

function table(headers, rows) {
  return `<table><tr>${headers.map((h, i) => `<th class="${i > 0 ? 'r' : ''}">${h}</th>`).join('')}</tr>${rows}</table>`;
}

export async function renderModule(view, ws, user, base, projectQ, notice = null, error = null) {
  const head = `${CSS}<div class="nl"><h1>Net Life</h1>${nav(base, projectQ)}${error ? `<p class="err">${esc(error)}</p>` : ''}${notice ? `<p class="note">${esc(notice)}</p>` : ''}`;
  const tail = `</div>`;
  if (view === 'accounts') {
    const accounts = await NL.listAccounts(ws, user);
    const rows = accounts.map((a) => `<tr><td>${esc(a.name)}</td><td>${a.kind}</td><td>${esc(a.category)}</td><td class="r">${money(a.balance_cents)}</td><td class="r">${a.apr ?? ''}</td><td class="r">${a.minimum_cents ? money(a.minimum_cents) : ''}</td><td><form method="post" action="${base}/accounts/archive${projectQ}"><input type="hidden" name="id" value="${a.id}"><button type="submit">Archive</button></form></td></tr>`).join('');
    return `${head}<h2>Accounts</h2>${table(['Name', 'Kind', 'Category', 'Balance', 'APR %', 'Minimum', ''], rows)}
<h3>Add / update</h3><form method="post" action="${base}/accounts/save${projectQ}"><div class="row">
<label>Name <input type="text" name="name" required></label><label>Kind <select name="kind"><option value="asset">Asset</option><option value="liability">Debt</option></select></label>
<label>Category <input type="text" name="category" value="cash"></label><label>Balance $ <input type="number" step="0.01" name="balance" required></label>
<label>APR % <input type="number" step="0.01" name="apr"></label><label>Minimum $ <input type="number" step="0.01" name="minimum"></label>
<label>Institution <input type="text" name="institution"></label></div><button type="submit">Save account</button></form>${tail}`;
  }
  if (view === 'debt') {
    const board = await NL.debtBoard(ws, user);
    const orderRows = board.plan.order.map((o) => { const d = board.debts.find((x) => x.id === o.id) || {}; return `<tr><td>${esc(o.name)}</td><td class="r">${money(d.balance_cents)}</td><td class="r">${d.apr ?? 0}%</td><td class="r">${money(d.minimum_cents)}</td><td class="r">month ${o.payoff_month}</td></tr>`; }).join('');
    const cmp = board.comparison;
    const cmpRows = ['avalanche', 'snowball', 'hybrid', 'custom'].map((s) => `<tr><td>${s}</td><td class="r">${cmp[s].months ?? '—'}</td><td class="r">${money(cmp[s].total_interest_cents)}</td><td class="r">${s === 'avalanche' ? '—' : (cmp[s].vs_avalanche_interest_cents > 0 ? '+' : '') + money(cmp[s].vs_avalanche_interest_cents)}</td></tr>`).join('');
    const miles = board.plan.milestones.map((m) => `<span class="pill">${esc(m.kind.replaceAll('_', ' '))} · month ${m.month}</span>`).join('');
    return `${head}<h2>Debt board</h2>
<p>Strategy: <strong>${esc(board.strategy)}</strong> · Extra: <strong>${money(board.extra_cents)}/mo</strong> · Debt-free: <strong>${board.plan.debt_free_date || '—'}</strong> · Interest saved vs minimums-only: <strong>${money(board.plan.interest_saved_cents)}</strong></p>
${board.plan.never_clears ? '<p class="err">On minimums alone at least one debt never clears — raise the extra payment.</p>' : ''}
${table(['Debt', 'Balance', 'APR', 'Minimum', 'Paid off'], orderRows)}
<h3>Strategy comparison (same debts, same extra)</h3>${table(['Strategy', 'Months', 'Total interest', 'vs avalanche'], cmpRows)}
<h3>Milestones ahead</h3><p>${miles || '<span class="muted">Add a debt to see the ladder.</span>'}</p>
<h3>Plan settings + simulator</h3><form method="post" action="${base}/debt/save${projectQ}"><div class="row">
<label>Strategy <select name="strategy">${['avalanche', 'snowball', 'hybrid', 'custom'].map((s) => `<option value="${s}" ${board.strategy === s ? 'selected' : ''}>${s}</option>`).join('')}</select></label>
<label>Extra $/mo <input type="number" step="0.01" name="extra" value="${(board.extra_cents / 100).toFixed(2)}"></label>
<label>Custom order (debt ids, comma-separated) <input type="text" name="custom_order" value="${esc(board.debts.map((d) => d.id).join(','))}"></label></div>
<button type="submit">Save + reprice</button></form>
<p class="muted">Simulator: change the extra and save — the debt-free date, interest and milestones above reprice instantly. Snowflake micro-payments ride the same engine through the harness tools.</p>${tail}`;
  }
  if (view === 'goals') {
    const goals = await NL.listGoals(ws, user);
    const rows = goals.map((g) => { const pct = g.target_cents ? Math.min(100, Math.round((Number(g.saved_cents) / Number(g.target_cents)) * 100)) : null; return `<tr><td>${esc(g.title)}</td><td>${esc(g.segment || '')}</td><td class="r">${money(g.saved_cents)}</td><td class="r">${g.target_cents ? money(g.target_cents) : '—'}</td><td class="r">${pct === null ? '' : pct + '%'}</td><td>${iso(g.target_date)}</td><td>${esc(g.status)}</td></tr>`; }).join('');
    return `${head}<h2>Goals</h2>${table(['Goal', 'Segment', 'Saved', 'Target', 'Progress', 'By', 'Status'], rows)}
<h3>Add a goal</h3><form method="post" action="${base}/goals/save${projectQ}"><div class="row">
<label>Title <input type="text" name="title" required style="min-width:240px"></label><label>Segment <select name="segment">${SEGMENTS.map((s) => `<option value="${s}">${s}</option>`).join('')}</select></label>
<label>Target $ <input type="number" step="0.01" name="target"></label><label>Saved $ <input type="number" step="0.01" name="saved"></label><label>By <input type="date" name="target_date"></label></div>
<label>Why (your words) <input type="text" name="why" style="min-width:320px"></label><button type="submit">Add goal</button></form>${tail}`;
  }
  if (view === 'budget') {
    const status = await NL.budgetStatus(ws, user);
    const rows = status.budgets.map((b) => `<tr><td>${esc(b.category)}${b.is_sinking ? ' <span class="pill">sinking fund</span>' : ''}</td><td class="r">${money(b.spent_cents)}</td><td class="r">${money(b.limit_cents)}</td><td class="r">${money(b.remaining_cents)}</td></tr>`).join('');
    const tx = await NL.listTransactions(ws, user, { limit: 20 });
    const txRows = tx.map((t) => `<tr><td>${iso(t.occurred_on)}</td><td>${esc(t.category || '')}</td><td>${esc(t.note || '')}</td><td class="r">${money(t.amount_cents)}</td></tr>`).join('');
    return `${head}<h2>Budget — ${esc(status.month)}</h2><p>Safe to spend: <strong>${money(status.safe_to_spend.safe_to_spend_cents)}</strong></p>${table(['Category', 'Spent', 'Limit', 'Remaining'], rows)}
<h3>Set a budget</h3><form method="post" action="${base}/budget/save${projectQ}"><div class="row">
<label>Category <input type="text" name="category" required></label><label>Limit $/mo <input type="number" step="0.01" name="limit"></label>
<label><input type="checkbox" name="is_sinking" value="1"> Sinking fund</label><label>Sinking target $ <input type="number" step="0.01" name="sinking_target"></label><label>Due <input type="date" name="sinking_due"></label></div><button type="submit">Save budget</button></form>
<h3>Log a transaction</h3><form method="post" action="${base}/budget/tx${projectQ}"><div class="row">
<label>Category <input type="text" name="category"></label><label>Amount $ (negative = spend) <input type="number" step="0.01" name="amount" required></label><label>Note <input type="text" name="note"></label><label>Date <input type="date" name="occurred_on"></label></div><button type="submit">Log transaction</button></form>
<h3>Recent transactions</h3>${table(['Date', 'Category', 'Note', 'Amount'], txRows)}${tail}`;
  }
  if (view === 'habits') {
    const habits = await NL.listHabits(ws, user);
    const rows = habits.map((h) => `<tr><td>${esc(h.title)}</td><td>${esc(h.segment || '')}</td><td class="r">${h.streak.current}</td><td class="r">${h.streak.previous_best}</td><td class="r">${h.freezes_left}</td><td>
<form method="post" action="${base}/habits/log${projectQ}" style="display:inline"><input type="hidden" name="habit_id" value="${h.id}"><input type="hidden" name="state" value="done"><button>Done</button></form>
<form method="post" action="${base}/habits/log${projectQ}" style="display:inline"><input type="hidden" name="habit_id" value="${h.id}"><input type="hidden" name="state" value="skipped"><button>Skip</button></form>
<form method="post" action="${base}/habits/log${projectQ}" style="display:inline"><input type="hidden" name="habit_id" value="${h.id}"><input type="hidden" name="state" value="frozen"><button>Freeze</button></form></td></tr>`).join('');
    const todos = await NL.listTodos(ws, user);
    const todoRows = todos.map((t) => `<tr><td>${esc(t.title)}</td><td>${esc(t.priority)}</td><td>${iso(t.due_date)}</td><td>${esc(t.delegated_to || '')}</td><td>${esc(t.state)}</td><td>${t.state === 'open' ? `<form method="post" action="${base}/todos/complete${projectQ}"><input type="hidden" name="id" value="${t.id}"><button>Done</button></form>` : ''}</td></tr>`).join('');
    const commitments = await NL.listCommitments(ws, user);
    const cRows = commitments.map((c) => `<tr><td>${esc(c.title)}</td><td>${esc(c.counterparty || '')}</td><td>${iso(c.due_date)}</td><td>${esc(c.cadence || '')}</td><td>${esc(c.state)}</td></tr>`).join('');
    return `${head}<h2>Habits</h2><p class="muted">Forgiving streaks: a freeze or a named skip holds the chain; a miss breaks it and your previous best stays on the board.</p>${table(['Habit', 'Segment', 'Streak', 'Prev best', 'Freezes left', 'Log'], rows)}
<form method="post" action="${base}/habits/save${projectQ}"><div class="row"><label>New habit <input type="text" name="title" required></label><label>Segment <select name="segment">${SEGMENTS.map((s) => `<option value="${s}">${s}</option>`).join('')}</select></label></div><button type="submit">Add habit</button></form>
<h2>To-dos</h2>${table(['To-do', 'Priority', 'Due', 'Delegated to', 'State', ''], todoRows)}
<form method="post" action="${base}/todos/save${projectQ}"><div class="row"><label>To-do <input type="text" name="title" required style="min-width:240px"></label><label>Priority <select name="priority"><option>P1</option><option>P2</option><option selected>P3</option></select></label><label>Due <input type="date" name="due_date"></label><label>Delegated to <input type="text" name="delegated_to"></label></div><button type="submit">Add to-do</button></form>
<h2>Commitments</h2>${table(['Commitment', 'With', 'Due', 'Cadence', 'State'], cRows)}
<form method="post" action="${base}/commitments/save${projectQ}"><div class="row"><label>Commitment <input type="text" name="title" required style="min-width:240px"></label><label>With <input type="text" name="counterparty"></label><label>Due <input type="date" name="due_date"></label><label>Cadence <input type="text" name="cadence" placeholder="weekly / monthly"></label></div><button type="submit">Add commitment</button></form>${tail}`;
  }
  if (view === 'wheel') {
    const w = await NL.wheel(ws, user);
    const rows = w.segments.map((s) => `<tr><td>${esc(s.segment)}</td><td class="r">${s.satisfaction ?? '—'}</td><td>${s.rated_on || ''}</td><td>${s.at_score_since || ''}</td></tr>`).join('');
    const goals = await NL.listGoals(ws, user);
    const bySegment = SEGMENTS.map((s) => { const g = goals.filter((x) => x.segment === s); return g.length ? `<h3>${esc(s)}</h3><ul>${g.map((x) => `<li>${esc(x.title)} — ${money(x.saved_cents)} of ${x.target_cents ? money(x.target_cents) : '—'}</li>`).join('')}</ul>` : ''; }).join('');
    return `${head}<h2>Wheel of life</h2><p>Balance: <strong>${w.balance ?? '—'}/10</strong> · Flat spot: <strong>${w.flat_spot ? `${esc(w.flat_spot.segment)} (${w.flat_spot.satisfaction}/10)` : '—'}</strong> · Days since last re-rate: ${w.days_since_rerate ?? '—'}</p>${table(['Segment', 'Satisfaction', 'Rated', 'At this score since'], rows)}
<h3>Rate / re-rate</h3><form method="post" action="${base}/wheel/rate${projectQ}"><div class="row"><label>Segment <select name="segment">${SEGMENTS.map((s) => `<option value="${s}">${s}</option>`).join('')}</select></label><label>Satisfaction 1–10 <input type="number" name="satisfaction" min="1" max="10" required style="width:70px"></label><label>Note <input type="text" name="note"></label></div><button type="submit">Rate</button></form>
<h3>Domain goals (rate → goal → habit → review)</h3>${bySegment || '<p class="muted">No goals yet — add one per segment under Goals.</p>'}${tail}`;
  }
  if (view === 'health') {
    const h = await NL.healthToday(ws, user);
    const rows = h.latest_by_metric.map((e) => `<tr><td>${esc(e.metric)}</td><td class="r">${e.value}</td><td>${esc(e.unit || '')}</td><td>${iso(e.logged_on)}</td></tr>`).join('');
    return `${head}<h2>Health — quick log</h2><p class="muted">Manual first: thirty seconds, no wearable required. Trends build from what you log.</p>${table(['Metric', 'Latest', 'Unit', 'On'], rows)}
<form method="post" action="${base}/health/log${projectQ}"><div class="row">
<label>Metric <select name="metric">${['weight', 'sleep_hours', 'bp_systolic', 'bp_diastolic', 'glucose', 'mood', 'energy', 'resting_hr', 'steps'].map((m) => `<option value="${m}">${m}</option>`).join('')}</select></label>
<label>Value <input type="number" step="0.01" name="value" required></label><label>Unit <input type="text" name="unit" style="width:70px"></label><label>Date <input type="date" name="logged_on"></label></div><button type="submit">Log</button></form>${tail}`;
  }
  if (view === 'subscriptions') {
    const subs = await NL.listSubscriptions(ws, user);
    const rows = subs.subscriptions.map((s) => `<tr><td>${esc(s.name)}</td><td class="r">${money(s.amount_cents)}</td><td>${esc(s.cadence)}</td><td>${iso(s.renewal_date)}</td><td>${iso(s.last_used)}</td><td>${esc(s.state)}</td><td>${s.state === 'active' ? `<form method="post" action="${base}/subscriptions/cancel${projectQ}" style="display:inline"><input type="hidden" name="id" value="${s.id}"><button>Mark canceled</button></form> <form method="post" action="${base}/subscriptions/snowball${projectQ}" style="display:inline"><input type="hidden" name="amount" value="${s.amount_cents}"><button>Send to debt plan</button></form>` : ''}</td></tr>`).join('');
    return `${head}<h2>Subscriptions</h2><p>Burn: <strong>${money(subs.monthly_burn_cents)}/mo</strong> · <strong>${money(subs.yearly_burn_cents)}/yr</strong>. Found money: cancel one and send its amount to the debt plan or a goal — the win lands the same tap.</p>${table(['Name', 'Amount', 'Cadence', 'Renews', 'Last used', 'State', ''], rows)}
<h3>Add subscription</h3><form method="post" action="${base}/subscriptions/save${projectQ}"><div class="row">
<label>Name <input type="text" name="name" required></label><label>Amount $ <input type="number" step="0.01" name="amount"></label>
<label>Cadence <select name="cadence"><option>monthly</option><option>yearly</option><option>weekly</option></select></label>
<label>Renews <input type="date" name="renewal_date"></label><label>Last used <input type="date" name="last_used"></label></div><button type="submit">Add subscription</button></form>${tail}`;
  }
  if (view === 'documents') {
    const docs = await NL.listDocuments(ws, user);
    const rows = docs.map((d) => `<tr><td>${esc(d.doc_type)}</td><td>${esc(d.title)}</td><td>${esc(d.issuer || '')}</td><td>${iso(d.renewal_date)}</td><td>${esc(d.location_note || '')}</td></tr>`).join('');
    return `${head}<h2>Documents &amp; estate vault</h2><p class="muted">Metadata only in this stage: what exists, where it lives, when it renews. File storage arrives in a later stage.</p>${table(['Type', 'Title', 'Issuer', 'Renews', 'Where it lives'], rows)}
<h3>Add document</h3><form method="post" action="${base}/documents/save${projectQ}"><div class="row">
<label>Type <select name="doc_type">${['will', 'poa', 'insurance', 'deed', 'title', 'tax', 'id', 'other'].map((t) => `<option value="${t}">${t}</option>`).join('')}</select></label>
<label>Title <input type="text" name="title" required></label><label>Issuer <input type="text" name="issuer"></label><label>Renews <input type="date" name="renewal_date"></label><label>Where it lives <input type="text" name="location_note"></label></div>
<label>Handoff notes <input type="text" name="handoff_notes" style="min-width:320px"></label><button type="submit">Add document</button></form>${tail}`;
  }
  if (view === 'contacts') {
    const contacts = await NL.listContacts(ws, user);
    const rows = contacts.map((c) => `<tr><td>${esc(c.name)}</td><td>${esc(c.relationship || '')}</td><td>${esc(c.birthday || '')}</td><td>${iso(c.last_touch)}</td><td class="r">${c.cadence_days ?? ''}</td></tr>`).join('');
    return `${head}<h2>People</h2><p class="muted">Your personal contacts — separate from the business CRM, visible only to you.</p>${table(['Name', 'Relationship', 'Birthday', 'Last touch', 'Cadence (days)'], rows)}
<h3>Add person</h3><form method="post" action="${base}/contacts/save${projectQ}"><div class="row">
<label>Name <input type="text" name="name" required></label><label>Relationship <input type="text" name="relationship"></label>
<label>Birthday <input type="text" name="birthday" placeholder="MM-DD"></label><label>Last touch <input type="date" name="last_touch"></label><label>Every N days <input type="number" name="cadence_days"></label></div>
<label>Notes <input type="text" name="notes" style="min-width:320px"></label><button type="submit">Add person</button></form>${tail}`;
  }
  return `${head}<p>Unknown module.</p>${tail}`;
}

// ---------- POST actions (shared by both shells) ----------
export async function handlePost(action, ws, user, body, base, projectQ) {
  const back = (view, extra = '') => `${base}${view ? '/' + view : ''}${projectQ}${projectQ ? '&' : '?'}${extra}`;
  try {
    if (action === 'onboard') {
      for (let i = 0; i < 3; i++) {
        const name = String(body[`acc_name_${i}`] || '').trim();
        if (!name) continue;
        await NL.upsertAccount(ws, user, { name, kind: body[`acc_kind_${i}`] || 'asset', category: body[`acc_kind_${i}`] === 'liability' ? 'debt' : 'cash', balance_cents: dollars(body[`acc_balance_${i}`]), apr: body[`acc_apr_${i}`] || null, minimum_cents: body[`acc_min_${i}`] ? dollars(body[`acc_min_${i}`]) : null });
      }
      for (const s of SEGMENTS) if (body[`wheel_${s}`]) await NL.rateSegment(ws, user, { segment: s, satisfaction: Number(body[`wheel_${s}`]) });
      if (body.goal_title) await NL.upsertGoal(ws, user, { title: body.goal_title, target_cents: body.goal_target ? dollars(body.goal_target) : null, target_date: body.goal_date || null, segment: 'money' });
      if (body.habit_title) await NL.upsertHabit(ws, user, { title: body.habit_title, segment: body.habit_segment || 'health' });
      await NL.saveProfile(ws, user, { primary_goal: body.primary_goal || null, north_star: body.north_star || null, complete_onboarding: true });
      return { redirect: back('', 'saved=1') };
    }
    if (action === 'accounts/save') { await NL.upsertAccount(ws, user, { id: body.id ? Number(body.id) : null, name: body.name, kind: body.kind, category: body.category || 'cash', balance_cents: dollars(body.balance), apr: body.apr || null, minimum_cents: body.minimum ? dollars(body.minimum) : null, institution: body.institution || null }); return { redirect: back('accounts', 'saved=1') }; }
    if (action === 'accounts/archive') { const r = await NL.archiveAccount(ws, user, Number(body.id)); if (!r) return { status: 404 }; return { redirect: back('accounts', 'saved=1') }; }
    if (action === 'debt/save') { await NL.saveDebtPlan(ws, user, { strategy: body.strategy, extra_cents: dollars(body.extra), custom_order: String(body.custom_order || '').split(',').map((x) => Number(x.trim())).filter(Boolean) }); return { redirect: back('debt', 'saved=1') }; }
    if (action === 'goals/save') { await NL.upsertGoal(ws, user, { title: body.title, segment: body.segment || null, target_cents: body.target ? dollars(body.target) : null, saved_cents: body.saved ? dollars(body.saved) : 0, target_date: body.target_date || null, why: body.why || null }); return { redirect: back('goals', 'saved=1') }; }
    if (action === 'budget/save') { await NL.upsertBudget(ws, user, { category: body.category, limit_cents: dollars(body.limit), is_sinking: !!body.is_sinking, sinking_target_cents: body.sinking_target ? dollars(body.sinking_target) : null, sinking_due: body.sinking_due || null }); return { redirect: back('budget', 'saved=1') }; }
    if (action === 'budget/tx') { const r = await NL.addTransaction(ws, user, { category: body.category || null, amount_cents: dollars(body.amount), note: body.note || null, occurred_on: body.occurred_on || null }); if (!r) return { status: 404 }; return { redirect: back('budget', 'saved=1') }; }
    if (action === 'habits/save') { await NL.upsertHabit(ws, user, { title: body.title, segment: body.segment || null }); return { redirect: back('habits', 'saved=1') }; }
    if (action === 'habits/log') { const r = await NL.logHabit(ws, user, { habit_id: Number(body.habit_id), state: body.state || 'done' }); if (!r) return { status: 404 }; return { redirect: back('', 'saved=1') }; }
    if (action === 'todos/save') { await NL.addTodo(ws, user, { title: body.title, priority: body.priority || 'P3', due_date: body.due_date || null, delegated_to: body.delegated_to || null }); return { redirect: back('habits', 'saved=1') }; }
    if (action === 'todos/complete') { const r = await NL.setTodoState(ws, user, Number(body.id), 'done'); if (!r) return { status: 404 }; return { redirect: back('', 'saved=1') }; }
    if (action === 'commitments/save') { await NL.upsertCommitment(ws, user, { title: body.title, counterparty: body.counterparty || null, due_date: body.due_date || null, cadence: body.cadence || null }); return { redirect: back('habits', 'saved=1') }; }
    if (action === 'wheel/rate') { await NL.rateSegment(ws, user, { segment: body.segment, satisfaction: Number(body.satisfaction), note: body.note || null }); return { redirect: back('wheel', 'saved=1') }; }
    if (action === 'health/log') { await NL.logHealth(ws, user, { metric: body.metric, value: Number(body.value), unit: body.unit || null, logged_on: body.logged_on || null }); return { redirect: back('health', 'saved=1') }; }
    if (action === 'subscriptions/save') { await NL.upsertSubscription(ws, user, { name: body.name, amount_cents: dollars(body.amount), cadence: body.cadence || 'monthly', renewal_date: body.renewal_date || null, last_used: body.last_used || null }); return { redirect: back('subscriptions', 'saved=1') }; }
    if (action === 'subscriptions/cancel') { const r = await NL.upsertSubscription(ws, user, { id: Number(body.id), name: body.name || (await NL.listSubscriptions(ws, user)).subscriptions.find((s) => Number(s.id) === Number(body.id))?.name, state: 'canceled' }); if (!r) return { status: 404 }; return { redirect: back('subscriptions', 'saved=1') }; }
    if (action === 'subscriptions/snowball') { const plan = await NL.getDebtPlanRow(ws, user); await NL.saveDebtPlan(ws, user, { extra_cents: Number(plan?.extra_cents || 0) + Math.max(0, Math.round(Number(body.amount) || 0)) }); return { redirect: back('debt', 'saved=1') }; }
    if (action === 'documents/save') { await NL.upsertDocument(ws, user, { doc_type: body.doc_type, title: body.title, issuer: body.issuer || null, renewal_date: body.renewal_date || null, location_note: body.location_note || null, handoff_notes: body.handoff_notes || null }); return { redirect: back('documents', 'saved=1') }; }
    if (action === 'contacts/save') { await NL.upsertContact(ws, user, { name: body.name, relationship: body.relationship || null, birthday: body.birthday || null, cadence_days: body.cadence_days ? Number(body.cadence_days) : null, last_touch: body.last_touch || null, notes: body.notes || null }); return { redirect: back('contacts', 'saved=1') }; }
    if (action === 'export') { const data = await NL.exportAll(ws, user); return { json: data, download: 'net-life-export.json' }; }
    if (action === 'purge') { if (body.confirm !== 'PURGE') return { redirect: back('', 'error=' + encodeURIComponent('Type PURGE to confirm deletion of your Net Life.')) }; const r = await NL.purgeAll(ws, user); return { redirect: back('', `saved=1&purged=${r.deleted_rows}`) }; }
    return { status: 404 };
  } catch (err) {
    return { redirect: back('', 'error=' + encodeURIComponent(err.message || 'error')) };
  }
}

const VIEWS = ['', 'accounts', 'debt', 'goals', 'budget', 'habits', 'wheel', 'health', 'subscriptions', 'documents', 'contacts'];
const ACTIONS = ['onboard', 'accounts/save', 'accounts/archive', 'debt/save', 'goals/save', 'budget/save', 'budget/tx', 'habits/save', 'habits/log', 'todos/save', 'todos/complete', 'commitments/save', 'wheel/rate', 'health/log', 'subscriptions/save', 'subscriptions/cancel', 'subscriptions/snowball', 'documents/save', 'contacts/save', 'export', 'purge'];

// ---------- Classic shell: /net-life (session auth, no project needed) ----------
export function registerNetLifeClassicRoutes(app) {
  const scopeOf = (req) => {
    if (!netLifeEnabled()) return null;
    const auth = req.auth || req.session?.auth;
    if (!auth?.workspace?.id || !auth?.user?.id || auth.kind !== 'session') return null;
    return { ws: auth.workspace.id, user: auth.user.id };
  };
  for (const view of VIEWS) {
    app.get('/net-life' + (view ? '/' + view : ''), async (req, reply) => {
      const s = scopeOf(req);
      if (!s) return reply.code(404).send({ error: 'not_found' });
      const sum = await NL.summary(s.ws, s.user);
      if (!view && !sum.onboarded) return reply.type('text/html').send(page('Net Life — setup', renderOnboarding('/net-life', '')));
      const html = !view ? renderHome(sum, '/net-life', '') : await renderModule(view, s.ws, s.user, '/net-life', '', req.query.saved ? 'Saved.' : null, req.query.error || null);
      return reply.type('text/html').send(page('Net Life', html));
    });
  }
  for (const action of ACTIONS) {
    app.post('/net-life/' + action, async (req, reply) => {
      const s = scopeOf(req);
      if (!s) return reply.code(404).send({ error: 'not_found' });
      const r = await handlePost(action, s.ws, s.user, req.body || {}, '/net-life', '');
      if (r.status === 404) return reply.code(404).send({ error: 'not_found' });
      if (r.json) return reply.header('Content-Disposition', `attachment; filename="${r.download}"`).send(r.json);
      return reply.redirect(r.redirect, 303);
    });
  }
}

// ---------- ROS shell: /ros/net-life?project=N (project = shell context) ----------
export function registerNetLifeRosRoutes(app, store) {
  async function guard(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!netLifeEnabled()) return reply.code(404).send({ error: 'not_found' });
    if (!req.auth?.user?.id || !req.packScope?.workspaceId) return reply.code(404).send({ error: 'not_found' });
    if (req.query.project != null && req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }
  const base = '/ros/net-life';
  for (const view of VIEWS) {
    app.get(base + (view ? '/' + view : ''), { preHandler: guard }, async (req, reply) => {
      const ws = req.packScope.workspaceId;
      const user = req.auth.user.id;
      const projectQ = '?project=' + req.packScope.projectId;
      const settings = await store.getSettingsData({ projectId: req.packScope.projectId });
      const shell = buildRosNativeShellLocals(req, settings, { projectId: req.packScope.projectId, classicHref: '/net-life', backHref: '/ros/home?project=' + req.packScope.projectId, backLabel: 'Home' });
      const sum = await NL.summary(ws, user);
      let netLifeHtml;
      if (!view && !sum.onboarded) netLifeHtml = renderOnboarding(base, projectQ);
      else if (!view) netLifeHtml = renderHome(sum, base, projectQ);
      else netLifeHtml = await renderModule(view, ws, user, base, projectQ, req.query.saved ? 'Saved.' : null, req.query.error || null);
      return reply.view('ros/page-net-life.ejs', { ...shell, projectId: req.packScope.projectId, netLifeHtml });
    });
  }
  for (const action of ACTIONS) {
    app.post(base + '/' + action, { preHandler: guard }, async (req, reply) => {
      const projectQ = '?project=' + req.packScope.projectId;
      const r = await handlePost(action, req.packScope.workspaceId, req.auth.user.id, req.body || {}, base, projectQ);
      if (r.status === 404) return reply.code(404).send({ error: 'not_found' });
      if (r.json) return reply.header('Content-Disposition', `attachment; filename="${r.download}"`).send(r.json);
      return reply.redirect(r.redirect, 303);
    });
  }
}
