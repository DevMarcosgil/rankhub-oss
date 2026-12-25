// A closed, fictional household and maintenance-route budget. Amounts are USD cents.
// Independent streams keep quotes and outcomes stable when replaying another choice.
function pick(seed, stream, min, max) {
  let x = (seed + Math.imul(stream, 0x9e3779b9)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return min + ((x ^ (x >>> 16)) >>> 0) % (max - min + 1);
}

const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 0 });
const withCents = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = cents => (cents % 100 ? withCents : dollars).format((cents || 0) / 100);
const signed = cents => (cents > 0 ? '+' : '') + money(cents);
const interestOn = principal => Math.round(principal / 100);
function fullInterest(principal) {
  let sum = 0;
  for (let i = 0; i < 10; i++) sum += interestOn(principal - i * principal / 10);
  return sum;
}
const payment = s => Math.min(s.installment, s.principal) + interestOn(s.principal);
const need = s => s.draw + s.overhead + payment(s);
const target = s => 2 * (s.draw + s.overhead);
const reserve = s => s.cash - s.principal;
const rounds = 8;

function start(seed) {
  seed = seed >>> 0;
  const draw = pick(seed, 1, 2175, 2375) * 100;
  const overhead = pick(seed, 2, 675, 775) * 100;
  const callBase = pick(seed, 3, 1550, 1750) * 100;
  return {
    seed, draw, overhead, callBase, margin: draw + overhead - callBase,
    cash: 2 * (draw + overhead) - 35000, principal: 0, installment: 0, ledger: [],
  };
}

// Each quote states the next-month effect. This month's installed route always earns
// its opening margin. New loan proceeds and setup costs post together at signing.
function offer(id, label, cost, gain, extra = {}) {
  const chance = extra.chance ?? 100;
  const effect = amount => amount ? `${signed(amount)}/mo` : 'no change';
  const detail = [
    cost && !extra.borrowed ? `Spend ${money(cost)} now.` : '',
    extra.calls ? `Collect ${money(extra.calls)} extra now.` : '',
    chance < 100
      ? `From next month, ${chance}% chance of ${effect(gain)}, otherwise ${effect(extra.miss)}.`
      : gain ? `${signed(gain)}/mo from next month.` : '',
    extra.note || '',
  ].filter(Boolean).join(' ');
  return { id, label, cost, gain, chance, detail, ...extra };
}

const extraCalls = amount => offer('extra', 'Take the overflow calls', 0, 0,
  { calls: amount, note: 'No new plans.' });
const payoff = s => offer('payoff', 'Clear the equipment loan', 0, 0, {
  settle: true,
  note: `Pay all ${money(s.principal)} of principal plus ${money(interestOn(s.principal))} interest this month. No penalty or further installments.`,
});

function brief(s) {
  const month = s.ledger.length + 1;
  const quote = (base, spread, slot = 0) => pick(s.seed, 100 + month * 10 + slot, base - spread, base + spread) * 100;
  const calls = month === 8 ? 0 : s.callBase + quote(0, 65, 1) - (month === 4 ? 45000 : month === 6 ? 20000 : 0);
  const plan = (heading, prompt, lesson, choices, shock = 0) => ({
    heading, prompt, lesson, calls, shock,
    choices: choices.map(c => {
      // Sales arrive at month-end. Equipment finance is paid directly to the vendor.
      const upfront = c.cost - (c.borrowed || 0) + (c.settle ? s.principal : 0);
      const disabled = upfront > 0 && upfront > s.cash
        ? `Need ${money(upfront)} in opening cash.` : undefined;
      return { ...c, disabled };
    }),
  });
  switch (month) {
    case 1:
      return plan('The street beside your first stop',
        'Your home maintenance route pays technicians and materials from each plan. You still sell plans and take one-off calls. Build enough regular work to face a month with no calls.',
        'A signed plan adds its margin after visit costs. A lead might never buy.',
        [
          offer('neighbors', 'Onboard the neighbors', quote(525, 15), quote(460, 10, 2)),
          offer('ads', 'Test a neighborhood mailer', quote(470, 40, 3), quote(695, 35, 4), { chance: 60 }),
          extraCalls(52500),
        ]);
    case 2: {
      const kit = quote(4300, 200);
      const gain = quote(910, 30, 2);
      return plan('A second set of tools',
        'A townhouse association will sign if you equip a second technician. A smaller cottage route fits your current kit. The two routes share a time slot.',
        'Financing keeps cash available today. Principal reduces the balance. Interest is the price of borrowing.',
        [
          offer('cash', 'Buy the kit outright', kit, gain),
          offer('loan', 'Finance the same kit', kit, gain, {
            borrowed: kit,
            note: `Borrow ${money(kit)} for setup. Starting next month pay ${money(kit / 10)} principal × 10 plus 1% monthly on the opening balance. First payment ${money(kit / 10 + interestOn(kit))}. Full-term interest ${money(fullInterest(kit))}.`,
          }),
          offer('cottages', 'Sign the cottage route', quote(625, 15, 3), 35000),
          extraCalls(57500),
        ]);
    }
    case 3:
      return plan('A half day at the supply house',
        'You can set up a referral desk or buy refillable supply bins to cut material waste on every existing plan.',
        'Lowering the cost per visit can lift recurring margin without adding stops. Divide setup cost by the monthly improvement to estimate payback.',
        [
          extraCalls(62000),
          offer('bins', 'Switch to refillable bins', quote(1150, 50, 2), 43500),
          offer('referrals', 'Host the referral desk', quote(550, 15), 30000),
        ]);
    case 4:
      return plan('The van is in the shop',
        'You have already lost some call slots. A rental protects the evening route. A partner may be able to cover it, or you can release those plans and take nearby walk-up jobs.',
        'Compare the one-time cost of keeping a customer with the recurring margin at risk.',
        [
          offer('repair', 'Reserve a replacement van', quote(500, 15), 0, { note: 'Keep every plan.' }),
          offer('standby', 'Request standby coverage', 12500, 0, { chance: 65, miss: -41500 }),
          offer('release', 'Release the evening route', 0, -25500, { calls: 39500 }),
        ]);
    case 5:
      return plan('The new subdivision',
        'A builder offers guaranteed service-plan signups for a fixed onboarding cost. A booth at the move-in fair costs less but has no guaranteed orders.',
        'One good outcome does not prove a risky offer was the better deal. Check the downside against your cash buffer.',
        [
          offer('booth', 'Run the move-in booth', quote(755, 35, 3), 72000, { chance: 65 }),
          offer('cluster', 'Equip the signed cluster', quote(1300, 20), quote(550, 10, 2)),
          extraCalls(68000),
        ]);
    case 6:
      return plan('Renewal week',
        'Several customers want narrower arrival windows. A scheduling service can secure renewals and add a small premium plan. You could also negotiate directly.',
        'Losing regular work widens the gap every month. Price the time and cash needed to keep it.',
        [
          offer('meet', 'Negotiate renewals yourself', 0, 0, { chance: 70, miss: -32500 }),
          offer('renew', 'Arrange timed visits', quote(480, 15), 17000),
          offer('release', 'Release the tightest windows', 0, -29500, { calls: 57500 }),
        ]);
    case 7:
      return plan('Last busy weekend',
        'Next month there are no one-off calls. A supplier has one last service bundle available. Check the margin gap and the cash you will have left.',
        'Savings can bridge a slow month. A recurring gap consumes those savings again next month.',
        [
          offer('bundle', 'Launch the seasonal bundle', quote(720, 15), 34000),
          extraCalls(71000),
          ...(s.principal ? [payoff(s)] : []),
        ]);
    case 8: {
      const shock = quote(500, 45);
      return plan('The phone goes quiet',
        `No call income this month. A one-time repair bill of ${money(shock)} also lands. You can renegotiate your storage lease for next month before closing the books.`,
        'A one-time repair comes out of cash. A lease change affects every future month. Check both before committing.',
        [
          offer('hold', 'Keep cash available', 0, 0, { note: 'Pay the repair and regular bills. Keep current terms.' }),
          offer('lease', 'Move to a smaller bay', quote(815, 45, 2), 0,
            { cut: 18500, note: 'Lower fixed overhead by $185/mo starting next month.' }),
          ...(s.principal ? [payoff(s)] : []),
        ], shock);
    }
    default: throw new RangeError('The route review is complete.');
  }
}

function view(s) {
  const done = s.ledger.length === rounds;
  const b = done ? null : brief(s);
  const required = need(s);
  const gap = s.margin - required;
  const cushion = reserve(s);
  const buffer = target(s);
  const effect = amount => amount ? `${signed(amount)}/mo` : 'no change';
  const detail = [];
  if (b) {
    const net = s.margin + b.calls - required - b.shock;
    detail.push({ label: 'One-off margin booked', value: money(b.calls) },
      { label: 'Cash change before your choice', value: signed(net) });
  } else {
    const sum = key => s.ledger.reduce((total, entry) => total + entry[key], 0);
    detail.push(
      { label: 'Starting cash', value: money(s.ledger[0].opening) },
      { label: 'Plan margin + calls', value: signed(sum('margin') + sum('calls')) },
      { label: 'Household draws + overhead', value: signed(-sum('draw') - sum('overhead')) },
      { label: 'Purchases + repair bill', value: signed(-sum('investment') - sum('shock')) },
      { label: 'Borrowed less principal repaid', value: signed(s.principal) },
      { label: 'Interest paid', value: signed(-sum('interest')) },
    );
  }
  for (const r of s.ledger.slice().reverse()) {
    detail.push({ label: `Month ${r.round} · ${r.label}`, value: `${signed(r.closing - r.opening)} → ${money(r.closing)}` });
  }
  return {
    round: Math.min(s.ledger.length + 1, rounds),
    heading: b?.heading ?? 'Your route after eight months',
    prompt: b?.prompt ?? 'Review each month’s cash movement and closing balance below.',
    lesson: b?.lesson ?? 'A route still takes management. This exercise simplifies demand, taxes and costs.',
    metrics: [
      { label: 'Cash on hand', value: money(s.cash), hint: `${money(s.principal)} loan principal outstanding` },
      { label: 'Plan margin / month', value: money(s.margin), hint: 'After labor, supplies and tax allowance' },
      { label: 'Bills / month', value: money(required),
        hint: `${money(s.draw)} household draw + ${money(s.overhead)} overhead + ${money(payment(s))} debt payment` },
      { label: 'Regular surplus', value: signed(gap), hint: `Cash less debt ${money(cushion)} · reserve goal ${money(buffer)}` },
    ],
    choices: b ? b.choices.map(({ id, label, detail, disabled }) => ({ id, label, detail, ...(disabled && { disabled }) })) : [],
    progress: Math.round(s.ledger.length * 100 / rounds),
    goal: 'Finish month 8 with plan margin covering next month’s bills, no cash shortfalls and two months of draw and overhead saved after subtracting loan principal.',
    detail,
  };
}

function act(s, choiceId) {
  const b = brief(s);
  const choice = b.choices.find(c => c.id === choiceId);
  if (!choice || choice.disabled) throw new RangeError(choice?.disabled || 'Choose an available action.');
  const round = s.ledger.length + 1;
  const success = pick(s.seed, 300 + round, 1, 100) <= choice.chance;
  const change = success ? choice.gain : choice.miss || 0;
  const borrowed = choice.borrowed || 0;
  const interest = interestOn(s.principal);
  const repaid = choice.settle ? s.principal : Math.min(s.principal, s.installment);
  const calls = b.calls + (choice.calls || 0);
  const closing = s.cash + s.margin + calls + borrowed
    - s.draw - s.overhead - repaid - interest - b.shock - choice.cost;
  const row = {
    round, id: choice.id, label: choice.label, opening: s.cash, margin: s.margin, calls,
    borrowed, draw: s.draw, overhead: s.overhead, repaid, interest, shock: b.shock,
    investment: choice.cost, closing, change,
  };
  const principal = s.principal + borrowed - repaid;
  const state = {
    ...s, principal, installment: borrowed ? borrowed / 10 : principal ? s.installment : 0,
    cash: closing, margin: s.margin + change, overhead: s.overhead - (choice.cut || 0),
    ledger: [...s.ledger, row],
  };
  const pieces = [
    `Plans ${money(s.margin)} + calls ${money(calls)}.`,
    borrowed && `Loan received ${money(borrowed)}.`,
    `Draw and overhead ${money(s.draw + s.overhead)}.`,
    choice.cost && `Spent ${money(choice.cost)}.`,
    b.shock && `Repair ${money(b.shock)}.`,
    repaid && `Paid ${money(repaid)} principal and ${money(interest)} interest.`,
    `Cash ${signed(closing - s.cash)} to ${money(closing)}.`,
    closing < 0 && 'Unfunded bills carry forward as a cash deficit.',
    change && `Monthly plan margin ${signed(change)}.`,
    choice.cut && `Monthly overhead falls ${money(choice.cut)}.`,
    `Next month after regular bills, ${signed(state.margin - need(state))} before calls.`,
  ];
  const title = choice.chance < 100
    ? (success ? 'The offer worked out' : 'The offer fell through') : choice.label;
  let lesson = b.lesson;
  if (choice.borrowed) {
    lesson = `The new contract contributes ${money(change - payment(state))} after the first payment. The next payment shrinks as principal falls.`;
  } else if (choice.settle) {
    lesson = `You free up next month’s payment. Paying down principal reduces cash and debt together, so the reserve after debt is unchanged.`;
  } else if (choice.chance < 100) {
    const average = Math.round((choice.chance * choice.gain + (100 - choice.chance) * (choice.miss || 0)) / 100);
    lesson = `Across many similar offers the average change would be ${signed(average)}/mo before setup costs. A single attempt can land on either side of that average.`;
  } else if (choice.cost && (change > 0 || choice.cut)) {
    const months = Math.ceil(choice.cost / (change || choice.cut));
    lesson = `At this rate it takes ${months} full months to recover the upfront cost. Check how long the improvement is likely to last.`;
  } else if (choice.calls && change < 0) {
    lesson = `The ${money(choice.calls)} extra today is outweighed by lost renewals in ${Math.floor(choice.calls / -change) + 1} months.`;
  }
  return { state, feedback: { title, text: pieces.filter(Boolean).join(' '), lesson } };
}

function finish(s) {
  const balance = s.margin - need(s);
  const savings = reserve(s) - target(s);
  const short = s.ledger.filter(r => r.closing < 0).length;
  const won = s.ledger.length === rounds && balance >= 0 && savings >= 0 && !short;
  const ratio = (actual, goal) => Math.max(0, Math.min(1, actual / goal));
  const score = Math.floor(50 * ratio(s.margin, need(s)) + 40 * ratio(reserve(s), target(s))
    + 10 * (s.ledger.length - short) / rounds);
  const interest = s.ledger.reduce((sum, r) => sum + r.interest, 0);
  const principal = s.ledger.reduce((sum, r) => sum + r.repaid, 0);
  const title = won ? 'Your route covers the draw'
    : balance < 0 ? 'One-off calls still pay part of the bills'
      : savings < 0 ? 'Your route needs a larger reserve' : 'Protect your cash through every month';
  return {
    won, score, title,
    text: `Regular monthly balance ${signed(balance)}. Cash after subtracting debt ${money(reserve(s))} against a ${money(target(s))} target. ${short} ${short === 1 ? 'month' : 'months'} below zero.`,
    lessons: [
      balance < 0 ? `Find ${money(-balance)} more monthly margin through signed work or lower ongoing costs. Check what each visit costs to deliver.`
        : `You could lose ${money(balance)} of monthly margin before needing one-off calls again.`,
      savings < 0 ? `The reserve is short by ${money(-savings)}. Try keeping an extra call slot before your next large purchase.`
        : `Your reserve is ${money(savings)} above target after allowing for the outstanding principal.`,
      principal ? `You repaid ${money(principal)} in principal and spent ${money(interest)} on interest. Principal still due is ${money(s.principal)}.`
        : 'Paying cash avoids interest but ties up money you might need during a slow month.',
      'This practice route still requires your time. Real budgets need taxes, insurance, changing demand and a reserve suited to your circumstances.',
    ],
  };
}

export const runway = {
  id: 'runway', title: 'Cover the Draw',
  subtitle: 'Grow a maintenance route that can pay the household bills when the phone goes quiet.',
  skill: 'Cash reserves and recurring margin', unit: 'Month', rounds, start, view, act, finish,
};
