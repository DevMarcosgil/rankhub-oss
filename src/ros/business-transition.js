// Private operating plans, diligence references and receipts reported by the
// owner. A revision records what the owner knew at the time, never a transfer.
import { fail, str } from '../crm/store.js';
import { checkRange, addDays } from '../books/financials.js';
import { topics } from './ros-boardroom-register.js';

const named = (key, label, type = 'text', optional = false) => ({ key, label, type, optional });
const optional = (key, label, type) => named(key, label, type, true);
const dollars = (key, label) => named(key, label, 'money');
const date = (key, label) => named(key, label, 'date');
const lead = named('lead','Responsible person or role');
const deferred = { Escrow:'escrow', 'Seller note':'note', Earnout:'earnout' };
const choose = (key, label, values) => ({ key, label, type:'choice', values:values.map(v=>[v,v]) });
export const sections = {
  ramp: {
    title:'First hires', singular:'role plan',
    hint:'Compare paid demand with the hours left after training. Start with a supervised work sample. Record the next coaching date and verify the work against an explicit standard.',
    fields:[
      named('title','Role or position'), lead, date('start','Training starts'), date('due','Next coaching or review date'),
      named('sample','Supervised work sample'), named('rubric','Quality standard and pass criteria'),
      choose('state','Progress',['Planning','Training','Needs coaching','Independent','Retired']),
      optional('reviewer','Reviewer'), optional('observed','Work observed on','date'), optional('finding','Outcome and next coaching step'),
      named('workload','Paid extra jobs available per month','integer'), named('hours','Paid hours per month','integer'),
      named('trainingHours','First-month training hours','integer'), named('jobHours','Delivery hours per job (whole)','integer'),
      dollars('contribution','Contribution per extra job before new hire costs'),
      dollars('payroll','Monthly pay, benefits and payroll taxes'), dollars('overhead','New monthly overhead'),
      dollars('setup','One-time setup and trainer cost'), dollars('funds','Cash allocated through first payroll'),
      dollars('firstPay','First payroll amount'), date('payDate','First payroll due'), optional('paidOn','First payroll confirmed on','date'),
    ],
  },
  duty: {
    title:'Delegation', singular:'responsibility',
    hint:'Start with a job only you do. Agree on a decision limit and quality test. Observe a primary and backup doing the work before marking them qualified.',
    fields:[
      named('title','Responsibility'), lead, named('backup','Backup person or role'), optional('procedure','Saved procedure','procedure'),
      named('authority','Decision limit and when to escalate'), named('quality','How to check the work'),
      choose('training','Training',['Shadowing','Supervised','Qualified','Retired']),
      date('due','Next training or review'), named('hours','Target hours without the owner (1–720)','integer'),
      optional('reviewer','Qualification reviewer'), optional('observed','Both observed on','date'),
    ],
  },
  drill: {
    title:'Absence drills', singular:'drill',
    hint:'Step away for the target time. Record every intervention. A pass covers the current assignment for 90 days or until its next review, whichever comes first. Record a new drill for each retest.',
    fields:[
      named('dutyId','Responsibility','duty'), date('date','Test completed on'), named('hours','Hours away (1–720)','integer'),
      named('calls','Owner interventions','integer'), choose('result','Outcome',['Blocked','Passed']),
      named('note','What happened and how quality was checked'), optional('correction','Correction if blocked'),
      optional('due','Retest by if blocked','date'),
    ],
  },
  plan: {
    title:'Cash outlook', singular:'plan',
    hint:'Choose an exit path and test a fall in monthly collections. Enter USD cash assumptions for the same business. Include normal debt payments and taxes in outflows. Exclude the additional cost of replacing yourself.',
    fields:[
      choose('route','Path',['Continue operating','Hire a manager','Family succession','Employee buyout','Sale','Wind down']),
      date('review','Review path on'), dollars('cash','Available cash'), dollars('reserve','Protected cash reserve'),
      dollars('inflow','Monthly collections'), dollars('outflow','Monthly outflows'), dollars('replacement','Extra monthly management cost'),
      named('stress','Drop in collections (0–100%)','integer'), dollars('floor','Minimum cash at closing, before tax'),
      optional('asking','Asking price (USD)','money'),
      named('rationale','Why this path and what would change it'),
    ],
  },
  document: {
    title:'Data room', singular:'reference',
    hint:'Keep documents in your secure repository. Use short reference codes only. Ask a separate reviewer to check scope and redaction. A topic counts when all its active references have a current check.',
    fields:[
      {key:'topic',label:'Diligence topic',type:'choice',values:topics.map(t=>[t.key,t.title])},
      named('title','Requested record'), named('owner','Custodian'), choose('state','Review state',['Requested','Collected','Rework','Verified','Retired']),
      optional('reference','Repository reference code'), optional('reviewer','Independent reviewer'), optional('reviewed','Review completed','date'),
      date('due','Next review or expiry'), optional('restriction','Disclosure limits or open questions'),
    ],
  },
  offer: {
    title:'Offers', singular:'offer',
    hint:'Use a buyer alias. Compare total price including delayed payments against cash at closing. Record signed terms first, then check the settlement statement and funds received separately.',
    fields:[
      named('title','Buyer alias'), choose('state','Negotiation',['Proposed','Shortlisted','Signed','Settled','Declined','Withdrawn']),
      date('due','Expiry or closing deadline'), dollars('price','Total headline price'), dollars('debt','Debt to repay'),
      dollars('fees','Closing fees'), dollars('escrow','Escrow withheld'), dollars('note','Seller note principal'),
      dollars('earnout','Maximum earnout'), named('conditions','Conditions, working capital and walk-away terms'),
      optional('proof','Funding, approval and signed agreement references'),
      optional('settled','Settlement date','date'), optional('received','Net closing cash received (USD)','money'),
      optional('confirmation','Evidence of settlement and cleared funds'),
    ],
  },
  obligation: {
    title:'Handover', singular:'obligation',
    hint:'Assign a deadline for each consent, buyer question, access change and training session. Schedule deferred principal by installment. Use completion evidence for each receipt or write-off.',
    fields:[
      named('offerId','Offer','offer'), named('title','Commitment or buyer question'), lead,
      choose('type','Category',['Consent','Buyer request','Disclosure','Access transfer','Customer transition','Training','Warranty','Support','Escrow','Seller note','Earnout','Other']),
      date('due','Due date'), choose('state','Progress',['Open','Disputed','Complete','Cancelled']),
      optional('documentId','Disclosed record','document'), optional('permission','Disclosure authorization and NDA reference'),
      optional('granted','External access began','date'),
      optional('amount','Expected deferred principal or earnout (USD)','money'), optional('received','Actual receipt (USD)','money'),
      optional('completed','Completion date','date'), optional('confirmation','Evidence, exception or cancellation reason'),
    ],
  },
};

const scope = s => [s.workspaceId,s.projectId];
const iso = () => new Date().toISOString().slice(0,10);
const json = value => typeof value === 'string' ? JSON.parse(value) : value;
const distinct = (a,b) => a.normalize('NFKC').toLowerCase() !== b.normalize('NFKC').toLowerCase();
const active = e => !['Cancelled','Complete','Retired','Settled','Declined','Withdrawn'].includes(e.state || e.training);
function integer(value,label) {
  if (!['number','string'].includes(typeof value) || !/^\d{1,10}$/.test(value)) fail(400, label + ' requires a whole number.');
  return Number(value);
}
function valuesOf(kind,input,today) {
  const result = {};
  for (const {key,label,type,values,optional} of sections[kind].fields) {
    const value = input[key];
    if (optional && (value == null || value === '')) continue;
    if (type === 'money') {
      if (typeof value !== 'string' || !/^\d{1,10}(?:\.\d{1,2})?$/.test(value)) fail(400, label + ' requires USD with up to two decimal places.');
      const [whole,fraction=''] = value.split('.');
      result[key] = Number(whole)*100 + Number(fraction.padEnd(2,'0'));
    } else if (['integer','duty','offer','procedure','document'].includes(type)) {
      result[key] = integer(value,label);
    } else {
      if (typeof value !== 'string' || /[\x00-\x1f\x7f]/.test(value)) fail(400,'Check ' + label + '.');
      const v = str(value,{ label, min:1, max: key === 'title' ? 100 : 300 });
      if (type === 'choice' && !values.some(([k])=>k===v)) fail(400,'Choose ' + label + '.');
      if (type === 'date') {
        checkRange(v,v);
        if (v < '1900-01-01' || v > '9998-12-31' || (!['review','due','start','payDate'].includes(key) && v > today)) fail(400,'Check ' + label + '.');
      }
      if (/https?:\/\/|www\./i.test(v)) fail(400,'Use a reference code instead of a URL.');
      result[key] = v;
    }
  }
  return result;
}

async function entries(db,s) {
  const rows = await db.all(`SELECT entry_id AS id, revision, kind, payload, actor_id AS actor, created_at AS at
    FROM business_transition_entries WHERE workspace_id=? AND project_id=? ORDER BY revision DESC`,scope(s));
  const result = Object.fromEntries(Object.keys(sections).map(k=>[k,[]]));
  const latest = new Map();
  for (const {kind,payload,...row} of rows) {
    const value = { ...row, ...json(payload) };
    if (latest.has(row.id)) latest.get(row.id).previous.push(value);
    else {
      const item = { ...value, previous:[] };
      result[kind].push(item);
      latest.set(item.id,item);
    }
  }
  return result;
}

function schedule(tasks,offer) {
  const assigned = { escrow:0, note:0, earnout:0 };
  let receipts = 0;
  for (const task of tasks) {
    if (task.offerId !== offer.id || task.state === 'Cancelled') continue;
    if (deferred[task.type]) assigned[deferred[task.type]] += task.amount;
    if (task.state === 'Complete') receipts += task.received || 0;
  }
  const missing = Object.entries(assigned).map(([key,value])=>[key,offer[key]-value]);
  if (missing.some(([,n])=>n<0)) fail(409,'Installments exceed the agreed amount in this category.');
  return { remaining:Object.fromEntries(missing), unassigned:missing.reduce((n,[,v])=>n+v,0), receipts };
}

export async function saveTransition(db,s,input,revision) {
  const {kind} = input;
  if (typeof kind !== 'string' || !Object.hasOwn(sections,kind)) fail(400,'Choose a transition tool.');
  const today = iso();
  const all = await entries(db,s);
  const editing = input.entry_id != null && input.entry_id !== '';
  const id = editing ? integer(input.entry_id,'Record') : revision;
  const prior = all[kind].find(row=>row.id===id);
  if (editing && !prior) fail(404,'Record not found.');
  const data = valuesOf(kind,input,today);
  if (data.hours != null && (data.hours < 1 || data.hours > 720)) fail(400,'Use 1 to 720 hours.');
  if (kind === 'ramp') {
    if (data.trainingHours > data.hours || !data.jobHours || !data.contribution || !data.payroll || !data.firstPay)
      fail(400,'Check training hours, job time, payroll and positive contribution per job.');
    if (data.start > data.due || data.observed < data.start || data.observed > data.due)
      fail(400,'Check the training and observation dates.');
    if (['Independent','Needs coaching'].includes(data.state) && (!data.observed || !data.reviewer || !data.finding))
      fail(400,'Record the observed attempt, reviewer and result against the standard.');
  }
  if (kind === 'duty') {
    if (!distinct(data.lead,data.backup)) fail(400,'Choose a different backup.');
    if (data.training === 'Qualified' && (!data.observed || !data.reviewer || data.observed > data.due)) fail(400,'Record the qualification check and a review date.');
    if (data.procedure != null) {
      const version = await db.get(`SELECT version FROM business_procedure_versions
        WHERE workspace_id=? AND project_id=? AND procedure_id=? ORDER BY version DESC LIMIT 1`, [...scope(s),data.procedure]);
      if (!version) fail(404,'Procedure not found.');
      data.procedureVersion = version.version;
    }
  }
  if (kind === 'drill') {
    if (prior) fail(409,'Record a new drill.');
    const duty = all.duty.find(d=>d.id===data.dutyId && d.training!=='Retired');
    if (!duty) fail(404,'Active responsibility not found.');
    if (duty.procedure) {
      const row = await db.get(`SELECT MAX(version) AS version FROM business_procedure_versions
        WHERE workspace_id=? AND project_id=? AND procedure_id=?`, [...scope(s),duty.procedure]);
      if (row?.version !== duty.procedureVersion) fail(409,'Review this assignment against the new procedure before testing.');
    }
    data.assignment = duty.revision;
    if (data.result === 'Passed') {
      if (data.calls || data.hours < duty.hours || duty.training !== 'Qualified' || data.date < duty.observed || data.date > duty.due)
        fail(400,'A pass requires current qualification, target hours and zero interventions.');
      delete data.correction;
      delete data.due;
    } else if (!data.correction || !data.due || data.due < data.date) fail(400,'Add a correction and retest date.');
  }
  if (kind === 'plan') {
    if (data.stress > 100) fail(400,'Use a percentage between zero and 100.');
    if (all.plan.length && !prior) fail(409,'Update your existing plan.');
  }
  if (kind === 'document') {
    if (data.reference && !/^[\p{L}\p{N} ._-]{1,80}$/u.test(data.reference)) fail(400,'Use a short internal reference code.');
    if (data.state === 'Verified' && (!data.reference || !data.reviewer || !distinct(data.owner,data.reviewer) ||
      !data.reviewed || data.reviewed >= data.due)) fail(400,'Verification needs a reference, separate reviewer, check date and later expiry.');
  }
  if (kind === 'offer') {
    if (!data.price || data.escrow + data.note + data.earnout > data.price) fail(400,'Check the price and deferred amounts.');
    if (all.offer.some(o=>o.id!==id && !distinct(o.title,data.title))) fail(409,'Use a unique buyer alias.');
    if (prior?.state === 'Settled' && data.state !== 'Settled') fail(409,'A settled transaction cannot return to negotiation.');
    if (prior?.state === 'Signed' && !['Signed','Settled','Withdrawn'].includes(data.state)) fail(409,'Withdraw or settle signed terms.');
    if (['Signed','Settled'].includes(data.state)) {
      if (!data.proof) fail(400,'Record funding, approval and signed agreement references.');
      if (all.offer.some(o=>o.id!==id && ['Signed','Settled'].includes(o.state))) fail(409,'Only one offer can be signed or settled.');
    }
    if (data.state === 'Settled') {
      if (!['Signed','Settled'].includes(prior?.state)) fail(409,'Record signed terms first.');
      const terms = ['title','price','escrow','earnout','note','fees','debt','conditions'];
      if (terms.some(key=>prior[key] !== data[key])) fail(409,'Settlement must match the signed terms. Record any agreed amendment before settling.');
      if (prior.settled && prior.settled !== data.settled) fail(409,'The settlement date is already recorded.');
      if (!data.settled || data.received == null || !data.confirmation) fail(400,'Confirm date, funds and evidence of settlement.');
    } else if (data.settled || data.received != null || data.confirmation) fail(400,'Only record settlement details after closing.');
    schedule(all.obligation,{id,...data});
  }
  if (kind === 'obligation') {
    const offer = all.offer.find(o=>o.id===data.offerId);
    if (!offer || (prior && prior.offerId!==offer.id)) fail(404,'Offer not found.');
    if (prior?.state==='Complete' && (data.state !== 'Complete' || data.type !== prior.type))
      fail(409,'Correct a completed record in place and keep its receipt category.');
    if (prior?.type==='Disclosure' && (data.type!=='Disclosure' || data.documentId!==prior.documentId ||
        data.granted!==prior.granted || data.state==='Cancelled')) {
      fail(409,'Keep disclosure records intact. Confirm revocation with evidence to complete one.');
    }
    if (data.type==='Disclosure') {
      const doc = all.document.find(d=>d.id===data.documentId);
      if (!doc) fail(404,'Reference not found.');
      if (!data.permission || !data.granted || data.due < data.granted || data.completed < data.granted || data.state==='Cancelled')
        fail(400,'Record permission, access date and expiry. Mark complete only after confirming revocation.');
      data.documentRevision = prior?.documentRevision ?? doc.revision;
      if (!prior || data.state!=='Complete') {
        if (doc.state!=='Verified' || doc.due<today || doc.revision!==data.documentRevision || ['Withdrawn','Declined'].includes(offer.state))
          fail(409,'Verify this reference and buyer before recording access. Revoke any previous disclosure separately.');
        if (data.due>doc.due || data.granted<doc.reviewed) fail(400,'Keep access within the reviewed period.');
      }
    } else if (data.documentId != null || data.permission || data.granted) fail(400,'Use the Disclosure category for external access.');
    const payment = deferred[data.type];
    if (payment && data.received > data.amount) fail(400,'Record principal only, up to the scheduled installment.');
    if (payment && !data.amount) fail(400,'Include a positive installment.');
    if (!payment && (data.amount != null || data.received != null)) fail(400,'Only record amounts for deferred payments.');
    if (['Disputed','Cancelled','Complete'].includes(data.state) && !data.confirmation) fail(400,'Explain the exception or completion.');
    if (data.state === 'Complete') {
      if (!data.completed) fail(400,'Record the completion date.');
      if (payment && (data.received == null || !offer.settled || data.completed < offer.settled))
        fail(400,'Confirm settlement and actual proceeds before closing an installment.');
    } else if (data.completed || data.received != null) fail(400,'Only record completion details for completed items.');
    schedule([...all.obligation.filter(t=>t.id!==id),data],offer);
  }
  await db.run(`INSERT INTO business_transition_entries (workspace_id,project_id,entry_id,revision,kind,payload,actor_id)
    VALUES (?,?,?,?,?,?,?)`,[...scope(s),id,revision,kind,JSON.stringify(data),s.userId]);
  return sections[kind].title + ' · ' + (prior?'Updated':'Added') + ' #' + id;
}

export async function requireSettlement(db,s) {
  const { offer } = await entries(db,s);
  if (offer.some(o=>o.state==='Signed')) fail(409,'Record settlement for the signed offer before marking the business sold.');
}

function roleBudget(role) {
  const capacity = hours => Math.min(role.workload, Math.floor(hours/role.jobHours));
  const jobs = capacity(role.hours-role.trainingHours);
  const ongoingJobs = capacity(role.hours);
  const costs = role.payroll + role.overhead;
  return {
    jobs, ongoingJobs, breakEven:Math.ceil(costs/role.contribution),
    firstMonth:jobs*role.contribution-costs-role.setup,
    ongoing:ongoingJobs*role.contribution-costs,
    cashGap:Math.max(0,role.firstPay+role.setup-role.funds),
  };
}

function cashStress(plan) {
  const spending = plan.outflow + plan.replacement;
  const base = plan.inflow - spending;
  // Round stressed collections once to the nearest cent. Inputs capped below
  // 10^12 cents, so even the intermediate percentage fits a safe integer.
  const downside = Math.round(plan.inflow*(100-plan.stress)/100) - spending;
  const free = plan.cash - plan.reserve;
  const runway = flow => free < 0 ? 0 : flow >= 0 ? null : Math.floor(free * 10 / -flow) / 10;
  return { base, downside, free, spending, months:runway(downside), baseMonths:runway(base),
    gap90:Math.max(0,-free - 3*downside), annual:base*12 };
}

function priceOffer(offer,tasks,plan) {
  const maximum = offer.price - offer.fees - offer.debt;
  const immediate = maximum - offer.escrow - offer.note - offer.earnout;
  const {remaining,unassigned,receipts} = schedule(tasks,offer);
  return { maximum, immediate, gap:plan ? immediate - plan.floor : null, remaining, unassigned,
    variance:offer.received == null ? null : offer.received-immediate,
    collected:offer.received == null ? null : offer.received + receipts };
}

export async function readTransition(db,s,procedures,today=iso()) {
  const all = await entries(db,s);
  const { plan:[plan], duty, drill, document, offer, obligation } = all;
  const actions = [];
  function action(kind,item,title,date) {
    actions.push({ kind, id:item.id, title, date, overdue:date < today });
  }
  for (const role of all.ramp) {
    Object.assign(role,roleBudget(role));
    if (!active(role)) continue;
    action('ramp',role,'Review training · ' + role.title,role.due);
    if (!role.paidOn) action('ramp',role,'Check first payroll · ' + role.title,role.payDate);
  }
  if (plan) {
    Object.assign(plan,cashStress(plan));
    action('plan',plan,'Review exit path and cash assumptions',plan.review);
  }
  const live = duty.filter(active);
  for (const item of live) {
    const last = drill.filter(d=>d.assignment===item.revision).sort((a,b)=>b.date.localeCompare(a.date) || b.id-a.id)[0];
    const current = !item.procedure || procedures.get(item.procedure)?.version === item.procedureVersion;
    const expiry = last ? addDays(last.date,90) : null;
    item.latest = last?.id;
    item.covered = !!(current && item.training==='Qualified' && item.due >= today && last?.result==='Passed' && expiry >= today);
    item.next = !current ? 'Recheck changed procedure' : item.training!=='Qualified' ? 'Finish training' :
      item.due < today ? 'Renew qualification' : last?.result==='Blocked' ? 'Resolve and retest' :
        item.covered ? 'Renew coverage' : 'Run an absence drill';
    const nextDate = [item.due,last?.due,last?.result==='Passed' && expiry].filter(Boolean).sort()[0];
    action('duty',item,item.next + ' · ' + item.title,nextDate);
  }
  for (const item of document.filter(active)) {
    item.checked = item.state==='Verified' && item.due >= today;
    action('document',item,(item.checked?'Renew':'Check') + ' · ' + item.title,item.due);
  }
  const readiness = topics.map(topic=>{
    const docs = document.filter(item=>item.topic===topic.key && active(item));
    return { ...topic, count:docs.length, checked:docs.length > 0 && docs.every(item=>item.checked) };
  });
  for (const bid of offer) {
    Object.assign(bid,priceOffer(bid,obligation,plan));
    if (active(bid)) action('offer',bid,(bid.state==='Signed'?'Confirm closing':'Review offer') + ' · ' + bid.title,bid.due);
  }
  for (const task of obligation) {
    if (task.type==='Disclosure') {
      const doc = document.find(d=>d.id===task.documentId);
      const buyer = offer.find(o=>o.id===task.offerId);
      task.revoke = active(task) && (!doc?.checked || doc.revision!==task.documentRevision ||
        task.due<=today || ['Withdrawn','Declined'].includes(buyer?.state));
    }
    if (active(task)) {
      const date = task.revoke && task.due>today ? today : task.due;
      action('obligation',task,(task.revoke?'Revoke access · ':'')+task.title+' · '+task.lead,date);
    }
  }
  actions.sort((a,b)=>a.date.localeCompare(b.date)||a.id-b.id);
  return { ...all, actions, today, readiness, verified:readiness.filter(t=>t.checked).length,
    total:live.length, covered:live.filter(d=>d.covered).length, outstanding:obligation.filter(active).length };
}
