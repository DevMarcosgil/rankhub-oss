// A fictional office exercise. Money is always whole US cents. Days are elapsed
// scenario days, not forecasts of local approval, inspection or payment times.
const rounds = 9;
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = cents => usd.format(cents / 100);
const days = n => n + (n === 1 ? ' day' : ' days');
const future = (s, n) => 'Day ' + (s.day + n);
const row = (label, value, hint) => hint ? { label, value, hint } : { label, value };
const option = (id, label, detail, disabled) => disabled ? { id, label, detail, disabled } : { id, label, detail };
const feedback = (title, text, lesson) => ({ title, text, lesson });
const ceil = (n, d) => Math.ceil(n / d);
const total = s => s.contract + s.amendment;
const cost = s => Object.values(s.costs).reduce((acc, x) => acc + x, 0);
const margin = (price, spend) => price ? (Math.floor((price - spend) * 1000 / price) / 10).toFixed(1) + '%' : 'Pending bid';
const packs = (area, waste) => ceil(area * (100 + waste) * 3, 10000);
const labor = (j, area) => ceil(area * j.laborCents, 100);
const planned = (j, area, materials, review) => materials + labor(j, area) + j.permitCents + j.disposalCents + review;
const cardFee = amount => Math.round(amount * 29 / 1000) + 30;
const changePrice = j => ceil(j.changeCents * 100, 75);
const squareFeet = area => area.toLocaleString('en-US') + ' sq ft';

function makeJob(seed) {
  // Resolve the case once. Revisiting a choice never rerolls prices or durations.
  let x = seed;
  const draw = (min, max) => {
    x = (x + 0x9e3779b9) >>> 0;
    let z = Math.imul(x ^ (x >>> 16), 0x21f0aaad);
    z = Math.imul(z ^ (z >>> 15), 0x735a2d97);
    return min + (((z ^ (z >>> 15)) >>> 0) % (max - min + 1));
  };
  const area = draw(180, 338) * 10;
  const j = {
    area, sketch: area - draw(10, 32) * 10, waste: draw(8, 15), lot: draw(4, 8),
    bundleCents: draw(150, 204) * 25, laborCents: draw(150, 208) * 100,
    permitCents: draw(6, 14) * 2500, disposalCents: draw(22, 38) * 2500,
    permitDays: draw(3, 5), reliefDays: draw(2, 4), rainDays: draw(2, 4),
    buildDays: area > 2500 ? 3 : 2, changeCents: draw(14, 32) * 2500
  };
  const benchmark = planned(j, area, packs(area, j.waste) * j.bundleCents, 10500);
  // A fictional budget, rounded to dollars. Sometimes it is below a 30% margin quote.
  j.ceiling = ceil(benchmark, draw(68, 71)) * 100;
  const normal = 1 + j.permitDays + j.reliefDays + j.rainDays + j.buildDays + 1 + 1 + 2;
  j.deadline = normal - draw(1, 3);
  return j;
}

function start(seed) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new RangeError('Use an unsigned 32-bit seed.');
  return {
    seed, job: makeJob(seed), step: 0, day: 0, measured: 0, bundles: 0, unitCents: 0, estimate: 0, offer: 0,
    shortage: 0, contract: 0, amendment: 0, invoice: 0, collected: 0,
    approved: false, qualified: false, released: false, inspected: false,
    costs: {
      review: 0, materials: 0, labor: 0, freight: 0, disposal: 0, permit: 0, negotiation: 0,
      priority: 0, relief: 0, weather: 0, change: 0, admin: 0, fee: 0
    }
  };
}

function orderOptions(s) {
  const j = s.job, required = packs(s.measured, j.waste);
  const lot = (Math.floor(required / j.lot) + 1) * j.lot;
  return {
    net: [packs(s.measured, 0), j.bundleCents],
    takeoff: [required, j.bundleCents],
    lot: [lot, Math.round(j.bundleCents * 96 / 100)]
  };
}

function offers(s) {
  return { margin: ceil(s.estimate * 100, 70), markup: ceil(s.estimate * 130, 100), lean: ceil(s.estimate * 100, 74) };
}

function stage(s) {
  const j = s.job;
  switch (s.step) {
    case 0:
      return {
        heading: 'Which area belongs in the bid?',
        prompt: 'In this fictional job, the homeowner wants the house and a connected addition covered. A sketch lists ' + squareFeet(j.sketch) + '. Its scope note is missing.',
        lesson: 'A roofing square means 100 sq ft of roof surface. Obtain a qualified report covering the agreed scope before committing to a fixed price.',
        detail: [row('Owner budget', money(j.ceiling)), row('Target', '20% job margin after costs')],
        choices: [
          option('verify', 'Reconcile the full report', 'A qualified estimator confirms both areas tomorrow for $105.'),
          option('desk', 'Base the price on the sketch', 'No fee today. You cover any shortfall after the fixed price is signed.'),
          option('rush', 'Expedite the full report', 'Spend $195 for qualified confirmation today.')
        ]
      };
    case 1: {
      const orders = orderOptions(s);
      const packPrice = id => {
        const [n, unit] = orders[id];
        return n + ' bundles at ' + money(unit) + ' each · ' + money(n * unit);
      };
      return {
        heading: 'Allow for material waste',
        prompt: 'The supplier lists three bundles per square. The estimator recommends a ' + j.waste + '% allowance for this layout. A larger lot earns 4% off each bundle.',
        lesson: 'Apply the allowance to the full area, then round up to whole bundles. Extra stock stays on this job’s cost sheet. A shortage adds $175 freight and one day.',
        detail: [row('Bid area', squareFeet(s.measured)), row('Coverage', '3 bundles / 100 sq ft'), row('Lot size', j.lot + ' bundles')],
        choices: [
          option('lot', 'Take the next discounted lot', packPrice('lot')),
          option('takeoff', 'Use the project allowance', packPrice('takeoff')),
          option('net', 'Order for net surface only', packPrice('net'))
        ]
      };
    }
    case 2: {
      const bid = offers(s);
      return {
        heading: 'Price the signed scope',
        prompt: 'Your estimate is ' + money(s.estimate) + '. The owner can spend ' + money(j.ceiling) + ' on the original scope. Above that, a counteroffer at the ceiling adds $65 and two days.',
        lesson: 'Markup divides profit by cost. Margin divides profit by price. A 30% margin requires dividing cost by 0.70. Leave room for changes in staffing and timing.',
        detail: [row('Materials', money(s.bundles * s.unitCents)), row('Labor at ' + money(j.laborCents) + ' / square', money(labor(j, s.measured))),
        row('Disposal', money(j.disposalCents)), row('Permit allowance', money(j.permitCents)), row('Report', money(s.costs.review))],
        choices: [
          option('markup', 'Add 30% to cost', money(bid.markup) + ' · 30% markup'),
          option('lean', 'Target 26% margin', money(bid.lean) + ' · lower opening price'),
          option('margin', 'Target 30% margin', money(bid.margin) + ' · larger contingency')
        ]
      };
    }
    case 3:
      return {
        heading: 'Secure the permit',
        prompt: 'This fictional jurisdiction requires written approval and a final inspection. The ' + money(j.permitCents) + ' permit fee is already in the bid. The owner has accepted the price.',
        lesson: 'Confirm local requirements with the issuing office. A filing receipt does not authorize work. Both available routes wait for approval.',
        detail: [row('Original contract', money(s.contract)), row('Permit and build, standard', days(j.permitDays + j.buildDays)),
        row('Billing and bank clearance', days(3))],
        choices: [
          option('standard', 'Use standard review', future(s, j.permitDays) + ' · no extra cost'),
          option('priority', 'Buy an expedited review slot', future(s, 1) + ' · $95 extra'),
          option('unapproved', 'Start while approval is pending', 'Permit still open.', 'Written authorization required.')
        ]
      };
    case 4:
      return {
        heading: 'Replace a missing crew lead',
        prompt: 'The assigned lead is unavailable. A backup’s qualification record has expired. Dispatch is on hold until a qualified supervisor confirms coverage and safety readiness.',
        lesson: 'A roster entry alone cannot clear an assignment. Budget for qualified backup coverage before promising dates.',
        detail: [row('Written permit', 'Approved'), row('Build and inspection', days(j.buildDays))],
        choices: [
          option('relief', 'Reserve a verified relief lead', 'Qualified review today · $225 premium'),
          option('wait', 'Wait for the original lead', 'Recheck availability and qualifications on ' + future(s, j.reliefDays) + ' · no premium'),
          option('unverified', 'Assign the listed backup', 'Verification expired.', 'Qualified coverage and safety review required.')
        ]
      };
    case 5:
      return {
        heading: 'Honor the weather stop',
        prompt: 'A storm triggers a stop from the qualified safety lead. The next regular window opens on ' + future(s, j.rainDays) + '. A standby slot may open earlier.',
        lesson: 'Keep work stopped until the responsible qualified person confirms safe conditions and authorizes release. Paying for a slot cannot buy a safety clearance.',
        detail: [row('Crew coverage', 'Verified'), row('Build and inspection after release', days(j.buildDays))],
        choices: [
          option('defer', 'Rebook the regular window', 'Notify the client and crew · ' + days(j.rainDays) + ' delay · $75 rescheduling'),
          option('window', 'Reserve a standby slot', 'Notify everyone and wait for reassessment tomorrow · $155 standby'),
          option('override', 'Keep the original start', 'The stop is still active.', 'Only a qualified safety lead can release the hold.')
        ]
      };
    case 6:
      return {
        heading: 'Agree on the changed scope',
        prompt: 'A qualified review confirms additional work outside the signed scope. The new cost is ' + money(j.changeCents) + '. The owner will approve a documented change separately.',
        lesson: 'Agree on revised scope, price and timing in writing before the additional work. Both paths include the required inspection and a 20% progress payment on the original contract after acceptance.',
        detail: [row('Safety release', 'Confirmed'), row('Completion and inspection', days(j.buildDays)), row('Original price', money(s.contract))],
        choices: [
          option('absorb', 'Cover the extra cost', 'Sign a zero-price scope amendment today. You carry ' + money(j.changeCents) + '.'),
          option('sign', 'Request a priced change order', 'Add ' + money(changePrice(j)) + ' at 25% margin. Written approval takes one day.'),
          option('verbal', 'Add the charge later', 'Revised scope is unsigned.', 'Written agreement required before proceeding.')
        ]
      };
    case 7: {
      const due = total(s) - s.collected;
      return {
        heading: 'Reconcile the final invoice',
        prompt: 'Inspection and sign-off are complete. The client has already paid ' + money(s.collected) + '. Attach the signed scope, change record and inspection approval for prompt payment.',
        lesson: 'Deduct prior receipts from the signed total. An incomplete package can delay acceptance even when the balance is correct.',
        detail: [row('Original contract', money(s.contract)), row('Signed change', money(s.amendment)), row('Progress receipt', money(s.collected)), row('Final balance', money(due))],
        choices: [
          option('complete', 'Send a reconciled file', money(due) + ' · standard review takes one day'),
          option('express', 'Pay for same-day reconciliation', money(due) + ' · $65 admin cost'),
          option('incomplete', 'Send the invoice by itself', money(due) + ' · client requests the file later, adding four days and $90 of rework')
        ]
      };
    }
    case 8:
      return {
        heading: 'Turn the balance into cash',
        prompt: 'The client accepts the invoice and can pay by bank or card. You need cleared funds by day ' + j.deadline + '. The company pays the card fee.',
        lesson: 'An accepted invoice records a receivable. Cash arrives only after settlement. Weigh the fee against the remaining time and job margin.',
        detail: [row('Final invoice', money(s.invoice)), row('Current job profit', money(total(s) - cost(s))),
        row('Profit after card fee', money(total(s) - cost(s) - cardFee(s.invoice)))],
        choices: [
          option('bank', 'Collect by bank transfer', future(s, 2) + ' · no fee'),
          option('card', 'Accept same-day card payment', future(s, 0) + ' · ' + money(cardFee(s.invoice)) + ' fee at 2.9% plus $0.30'),
          option('later', 'Leave it for next month', money(s.invoice) + ' remains outstanding at closeout.')
        ]
      };
    default: {
      const result = finish(s);
      return {
        heading: result.title, prompt: result.text, lesson: result.lessons.join(' '),
        detail: [row('Signed total', money(total(s))), row('Cost to deliver', money(cost(s))), row('Job profit', money(total(s) - cost(s))),
        row('Cash received', money(s.collected)), row('Unpaid', money(total(s) - s.collected))],
        choices: []
      };
    }
  }
}

function view(s) {
  const price = total(s), spend = cost(s);
  const current = stage(s);
  if (price && s.step < rounds) {
    current.detail.push(row('Room above 20% margin', money(Math.floor(price * 80 / 100) - spend)));
  }
  return {
    round: Math.min(s.step + 1, rounds), progress: Math.round(100 * s.step / rounds),
    goal: 'Collect in full by day ' + s.job.deadline + ' with at least 20% job margin and all approvals.',
    metrics: [
      row('Schedule', 'Day ' + s.day + ' / ' + s.job.deadline),
      row('Signed', price ? money(price) : 'Pending'),
      row(s.step === 2 ? 'Estimate' : 'Job costs', money(s.step === 2 ? s.estimate : spend), 'Includes committed costs.'),
      row('Job margin', margin(price, spend), 'Signed price less job costs, divided by signed price.')
    ],
    ...current
  };
}

function act(state, id) {
  const chosen = stage(state).choices.find(c => c.id === id);
  if (!chosen || chosen.disabled) throw new RangeError(chosen?.disabled || 'Choose an available action for this stage.');
  const s = { ...state, job: { ...state.job }, costs: { ...state.costs } };
  const j = s.job, c = s.costs;
  let report;
  switch (s.step) {
    case 0:
      s.measured = id === 'desk' ? j.sketch : j.area;
      c.review = id === 'verify' ? 10500 : id === 'rush' ? 19500 : 0;
      if (id === 'verify') s.day++;
      report = feedback(id === 'desk' ? 'Area still provisional' : 'Scope reconciled',
        'The estimate uses ' + squareFeet(s.measured) + ' at a review cost of ' + money(c.review) + '.',
        id === 'desk' ? 'The homeowner’s price will be fixed before the addition is checked.' : 'The full report includes ' + squareFeet(j.area - j.sketch) + ' omitted from the sketch.');
      break;
    case 1:
      [s.bundles, s.unitCents] = orderOptions(s)[id];
      s.estimate = planned(j, s.measured, s.bundles * s.unitCents, c.review);
      report = feedback('Materials priced', s.bundles + ' bundles cost ' + money(s.bundles * s.unitCents) + '. Your full estimate is ' + money(s.estimate) + '.',
        'The recommended allowance calls for ' + packs(s.measured, j.waste) + ' bundles on the bid area. Compare the full order cost across unit prices.');
      break;
    case 2: {
      s.offer = offers(s)[id];
      s.contract = Math.min(s.offer, j.ceiling);
      const counter = s.contract < s.offer;
      if (counter) { s.day += 2; c.negotiation = 6500; }
      s.shortage = Math.max(0, packs(j.area, j.waste) - s.bundles);
      if (s.shortage) { s.day++; c.freight = 17500; }
      c.materials = s.bundles * s.unitCents + s.shortage * j.bundleCents;
      c.labor = labor(j, j.area);
      c.disposal = j.disposalCents;
      c.permit = j.permitCents;
      report = feedback(counter ? 'Counteroffer signed' : 'Bid accepted',
        money(s.contract) + ' signed. ' + (counter ? 'Negotiation added two days and $65. ' : '') + 'Verified surface is ' + squareFeet(j.area) + '. ' +
        (s.shortage ? s.shortage + ' extra bundles, $175 freight and one day added.' : 'The order covers the full scope.'),
        'Committed costs now total ' + money(cost(s)) + '. Margin is ' + margin(s.contract, cost(s)) + ' before scheduling and closeout.');
      break;
    }
    case 3:
      c.priority = id === 'priority' ? 9500 : 0;
      s.day += id === 'priority' ? 1 : j.permitDays;
      s.approved = true;
      report = feedback('Written permit received', 'Approval arrived on day ' + s.day + '. Review premium was ' + money(c.priority) + '.',
        'The permit allowance was in the bid. Only the premium changes job cost.');
      break;
    case 4:
      c.relief = id === 'relief' ? 22500 : 0;
      if (id === 'wait') s.day += j.reliefDays;
      s.qualified = true;
      report = feedback('Coverage confirmed', 'The supervisor verified the crew on day ' + s.day + '. Extra staffing cost is ' + money(c.relief) + '.',
        'Maintain current credentials and a backup roster to protect the schedule.');
      break;
    case 5:
      c.weather = id === 'window' ? 15500 : 7500;
      s.day += id === 'window' ? 1 : j.rainDays;
      s.released = true;
      report = feedback('Safety lead released the hold', 'Conditions were reassessed on day ' + s.day + '. The client has a revised date. Delay cost is ' + money(c.weather) + '.',
        'Stop decisions stay with the qualified lead. Include contingency time in future bids.');
      break;
    case 6:
      c.change = j.changeCents;
      if (id === 'sign') { s.amendment = changePrice(j); s.day++; }
      s.day += j.buildDays;
      s.inspected = true;
      s.collected = Math.floor(s.contract / 5);
      report = feedback('Inspection and acceptance complete', 'The signed total is ' + money(total(s)) + '. The first payment of ' + money(s.collected) + ' has cleared.',
        'The change ' + (s.amendment ? 'contributed ' + money(s.amendment - c.change) + ' to job profit.' : 'reduced job profit by ' + money(c.change) + '.'));
      break;
    case 7:
      s.invoice = total(s) - s.collected;
      s.day += id === 'complete' ? 1 : id === 'incomplete' ? 4 : 0;
      c.admin = id === 'express' ? 6500 : id === 'incomplete' ? 9000 : 0;
      report = feedback('Invoice accepted', 'Remaining balance is ' + money(s.invoice) + '. Admin costs were ' + money(c.admin) + '.',
        'Match signed value to receipts plus the open invoice. A prior payment must appear only once.');
      break;
    case 8:
      if (id === 'card') c.fee = cardFee(s.invoice);
      if (id === 'bank') s.day += 2;
      if (id !== 'later') s.collected += s.invoice;
      report = feedback(id === 'later' ? 'Invoice still open' : 'Payment cleared',
        'Collected ' + money(s.collected) + ' against ' + money(total(s)) + '. Settlement fees total ' + money(c.fee) + '.',
        'Compare cleared cash with job costs before funding the next project.');
      break;
  }
  s.step++;
  return { state: s, feedback: report };
}

function finish(s) {
  const price = total(s), spend = cost(s), open = price - s.collected;
  const approvals = s.approved && s.qualified && s.released && s.inspected;
  const profitable = price > 0 && spend * 100 <= price * 80;
  const timely = s.day <= s.job.deadline;
  const paid = price > 0 && !open;
  const complete = s.step === rounds;
  const won = complete && approvals && profitable && timely && paid;
  const lessons = [];
  if (!approvals) lessons.push('Complete permit, crew, safety and inspection checks.');
  if (s.shortage) lessons.push('Confirm the included area and allowance before ordering to avoid shortage freight.');
  if (!profitable) lessons.push('Check margin against the selling price and allow for delay costs.');
  if (!timely) lessons.push('Work backward from settlement and reserve time for weather and inspection.');
  if (open) lessons.push('Assign a collection date for the outstanding balance.');
  if (won) lessons.push('Keep the signed changes, inspection record and receipts together for closeout.');
  const score = won ? Math.min(100, 85 + Math.min(5, s.job.deadline - s.day) + Math.floor((price - spend) * 100 / price) - 20)
    : Math.min(79, s.step * 3 + (approvals ? 12 : 0) + (profitable ? 15 : 0) + (paid ? 15 : 0) + (timely && complete ? 10 : 0));
  return {
    won, score, title: won ? 'Job closed and paid' : complete ? 'Review the closeout' : 'Job in progress',
    text: 'Day ' + s.day + ' of ' + s.job.deadline + ' · ' + margin(price, spend) + ' job margin · ' + money(open) + ' unpaid. ' + (price ? 'Cash after costs is ' + money(s.collected - spend) + '.' : 'No signed revenue yet.'),
    lessons
  };
}

export const roof = {
  id: 'roof', title: 'Roofing from bid to payment', subtitle: 'Run a roof replacement through a crew gap, a storm and a scope change.',
  skill: 'Estimating and job margin', unit: 'Stage', rounds, start, view, act, finish
};
