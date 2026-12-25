// Second Shift. A fictional heat-pump service business, in eight 13-week
// quarters. All ledger amounts are integer USD cents. Rates are integers.
// No clock, provider, account, saved project or external state is consulted.
const START = 1800000;
const TARGET = 12000000;
const FIXED = 1900000; // $13,500 owner replacement pay plus $5,500 shop overhead
const PART = 17500;
const VAN = 1050000;
const priceBook = {
  route: {price:79000, parts:21500, close:68, throughput:118},
  standard: {price:99500, parts:25500, close:56, throughput:100},
  premium: {price:128500, parts:42500, close:43, throughput:84},
};
const usd = new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
const money = cents => usd.format(cents/100);
const percent = (value,rate) => Math.round(value*rate/100);
const total = (rows,field) => rows.reduce((n,r)=>n+r[field],0);
const row = (label,value,hint) => hint ? {label,value:String(value),hint} : {label,value:String(value)};
const goal = 'Build a team that can run without you and reach $120,000 in sale proceeds or independent business value.';
const choice = (id,label,detail,disabled) => disabled ? {id,label,detail,disabled} : {id,label,detail};
const staff = s => s.hire==='technician' || s.hire==='apprentice';
const last = s => s.history.at(-1);

// Quarter-specific draws stay fixed when the player tries a different choice.
function draw(seed,q,salt,range) {
  let x=(seed^Math.imul(q+1,0x9e3779b9)^Math.imul(salt,0x85ebca6b))>>>0;
  x=Math.imul(x^(x>>>16),0x7feb352d);
  x=Math.imul(x^(x>>>15),0x846ca68b);
  return ((x^(x>>>16))>>>0)%range;
}
function market(s) {
  const i=s.turn;
  const event=draw(s.seed,i,1,5);
  const shift=[
    'A cold snap adds 12 inquiries.',
    'Road closures cost four delivery slots.',
    s.board==='audit'?'Better collections hold deferred invoices to 9%.':'Commercial buyers defer 35% of invoices.',
    'A parts shortage adds $55 per unstocked job.',
    'A quiet spell cuts eight inquiries.',
  ][event];
  const base=[62,70,85,96,87,99,116,123][i]+draw(s.seed,i,2,15)-7;
  return {
    shift,base,leads:base+(event===0?12:event===4?-8:0),
    slots:event===1?-4:0,terms:event===2?35:18,shortage:event===3?5500:0,
    crewRisk:draw(s.seed,i,3,3),
  };
}

const stages = [
  ['The first customer', 'You open a heat-pump repair shop with $18,000. One van, no list, 47 visits a quarter. Who hears about you first?',
    'Compare the time to the first sale with the cost of winning the next one. A search page takes two quarters to mature.'],
  ['What belongs in the quote?', 'Set one service package for the next seven quarters. Every quote includes parts, travel and a warranty.',
    'Price changes both acceptance and service time. More signed quotes help only when you can complete the work.'],
  ['The van or the shelf?', 'Your supplier wants a commitment. Decide how the shop will get parts and how many extra jobs a new employee could reach.',
    'Inventory uses cash before it becomes a cost. A van loses value each quarter, even when it sits still.'],
  ['The first payroll', 'A neighbor asks when you are hiring. Decide whether to add a second pair of hands or protect your cash.',
    'Payroll continues through slow quarters. A partner costs more per job but takes only the overflow. A buyer will need a second operator.'],
  ['A callback on Monday', 'Start year two by deciding how work gets done when the shop is busy. Last quarter’s callbacks take priority.',
    'Training takes time today. A consistent repair process protects future slots and gives a buyer something they can teach.'],
  ['Hand over the keys', 'A customer needs an answer while you are on another call. Who can take responsibility for tomorrow’s route?',
    'An independent shop needs both a delivery team and someone with authority to make daily decisions.'],
  ['The board asks for proof', 'Your advisers have one quarter to prepare the shop for a buyer. Which risk should they tackle?',
    'A clean close helps collections. A handoff drill proves continuity. Recurring work helps only if the shop can deliver it.'],
  ['The offer at the table', 'Review one final operating quarter. Compare certain cash, a retention bet and keeping the company.',
    'Buyers value repeatable earnings after paying for your replacement. A contingent payment counts only if customers stay.'],
];

function start(seed) {
  if (!Number.isInteger(seed) || seed<0 || seed>0xffffffff) throw new RangeError('Use an unsigned 32-bit seed.');
  return {seed,turn:0,cash:START,receivable:0,stock:0,fleetBook:0,channel:null,package:'standard',
    supply:null,hire:'solo',process:null,lead:null,board:null,exit:null,history:[]};
}

function options(s) {
  switch (s.turn) {
    case 0:return [
      choice('prospect','Walk the neighborhood','$450 and nine slots for 36 inquiries now. Warm introductions add 12 next quarter.'),
      choice('search','Build a local search page','$2,200 and seven slots today. Verified repair examples bring 26 extra inquiries per quarter from quarter 3.'),
      choice('partners','Join a supplier referral list','$900 buys access to 16 inquiries each quarter. Pay 8% on completed referral work.'),
    ];
    case 1:return [
      choice('route','Quick repairs · $790','68% accept. Standardized jobs raise capacity 18%. Parts normally cost $215.'),
      choice('standard','Full diagnosis · $995','56% accept. Keep your normal pace and spend $255 on parts per job.'),
      choice('premium','Extended service · $1,285','43% accept. More testing cuts capacity 16%. Parts cost $425, with fewer callbacks.'),
    ];
    case 2:return [
      choice('van','Buy a second van','$10,500 now, $750 upkeep and $500 depreciation every quarter. Up to 42 extra employee slots.'),
      choice('stock','Prepay for common parts','72 kits for $12,600 save $40 per job and avoid shortages. Reorder at 35 kits if funded. Up to 26 employee slots.'),
      choice('supplier','Use supplier delivery','$565 each quarter. Skip the up-front investment and accept a 30-slot employee limit.'),
    ];
    case 3:return [
      choice('technician','Hire a technician','$1,900 onboarding plus $12,500 quarterly. Adds 17 slots now and 35 later, subject to transport.'),
      choice('apprentice','Train an apprentice','$850 onboarding plus $8,400 quarterly. Adds 7 slots now and 19 later. Field training unlocks another 14.'),
      choice('subcontract','Reserve a partner crew','Up to 28 overflow visits at $390 each. They bring transport. You supply parts and handle callbacks.'),
      choice('solo','Keep the route yourself','No payroll or extra seats. Keep the income, but a buyer would still depend on your labor.'),
    ];
    case 4:return [
      choice('training','Write and teach the field guide','$2,200 and eight slots now. Next quarter, reduce callbacks by four points and improve team output.'),
      choice('dispatch','Install a dispatch workflow','$1,350 setup plus $695 quarterly. Record procedures, save six slots and reduce callbacks by two points.'),
      choice('advertise','Promote repair stories','$2,650 adds 34 inquiries today and 15 per quarter from quarter 7. You still need a written process.'),
    ];
    case 5:return [
      choice('promote','Promote a working lead','$1,200 now and $1,900 more per quarter. Frees six slots and protects five inquiries each quarter.',
        !staff(s)?'Requires an employee.':s.hire==='apprentice' && s.process!=='training'?'An apprentice needs field training first.':''),
      choice('manager','Contract a service manager','$950 setup and $45 per job. Recover ten inquiries and five routing slots per quarter. A team is still required to sell.'),
      choice('sell','Lead sales yourself','Win 26 extra inquiries per quarter at a cost of six slots. Customers and staff still rely on you.'),
    ];
    case 6:return [
      choice('audit','Reconcile the books','$2,350 to document earnings and tighten collections. Only 9% of new invoices carry over.'),
      choice('continuity','Run an owner-away drill','$500 and 12 slots to document the handoff and test service without you. Improves buyer confidence.',
        s.lead==='sell'||s.hire==='solo'?'Requires a delivery team and a delegated lead.':''),
      choice('pipeline','Pitch annual service plans','$2,700 for a renewal campaign. Add 20 inquiries next quarter and improve customer retention.'),
    ];
    default:return [];
  }
}

const decisions=['channel','package','supply','hire','process','lead','board'];
const startup={prospect:45000,search:220000,partners:90000,technician:190000,apprentice:85000,
  training:220000,dispatch:135000,advertise:265000,promote:120000,manager:95000,audit:235000,continuity:50000,pipeline:270000};
function operate(previous,id) {
  const q=previous.turn+1;
  const s={...previous};
  if (q<=7) s[decisions[q-1]]=id;
  const env=market(s);
  const offer=priceBook[s.package];
  const prior=last(s);
  const callbacks=prior?.callbacks || 0;
  const referrals=prior?Math.floor((prior.jobs-callbacks)*0.24):0;
  const searchLeads=(s.channel==='search'&&q>=3?26:0)+(s.process==='advertise'&&q>=7?15:0);
  const introductions=s.channel==='prospect'?(q===1?36:q===2?12:0):s.channel==='partners'?16:0;
  const response=s.lead==='sell'?26:s.lead==='manager'?10:s.lead==='promote'?5:0;
  const inquiries=env.leads+referrals+searchLeads+introductions+response+(id==='advertise'?34:0)+(s.board==='pipeline'&&q===8?20:0);
  const orders=percent(inquiries,offer.close);
  const trained=s.process==='training'&&q>=6;
  const software=s.process==='dispatch';
  const van=s.supply==='van';
  const hasStock=s.supply==='stock';
  const buy=hasStock && (q===3 || (s.stock<=35 && s.cash>=72*PART)) ? 72 : 0;
  s.stock+=buy;
  const equipment=id==='van'?VAN:0;
  s.fleetBook+=equipment;
  const depreciation=Math.min(s.fleetBook,50000);
  s.fleetBook-=depreciation;

  const trainingTime={prospect:9,search:7,training:8,continuity:12}[id]||0;
  const leadership=s.lead==='promote'?6:s.lead==='manager'?5:s.lead==='sell'?-6:0;
  const ownerSlots=47+env.slots+leadership+(software?6:0)-trainingTime-callbacks;
  const ownerCapacity=Math.max(0,percent(ownerSlots,offer.throughput));
  const trainee=s.hire==='apprentice';
  const output=trainee?(q===4?7:19)+(trained?14:0):(q===4?17:35)+(trained?5:0);
  const employee=staff(s)?Math.min(output,van?42:hasStock?26:30):0;
  const capacity=ownerCapacity+percent(employee,offer.throughput)+(s.hire==='subcontract'?28:0);
  const jobs=Math.min(orders,capacity);
  const overflow=s.hire==='subcontract'?Math.max(0,jobs-ownerCapacity):0;
  const callbackRate=Math.max(2,6+env.crewRisk+(jobs===capacity?2:0)+(trainee&&!trained?3:0)
    -(trained?4:software?2:0)-(s.package==='premium'?2:0));
  const nextCallbacks=percent(jobs,callbackRate);

  const sales=jobs*offer.price;
  const receivable=percent(sales,s.board==='audit'?9:env.terms);
  const collections=s.receivable+sales-receivable;
  const payroll=(trainee?840000:s.hire==='technician'?1250000:0)+(s.lead==='promote'?190000:0);
  const recurring=FIXED+payroll+(van?75000:s.supply==='supplier'?56500:0)+(software?69500:0);
  const used=Math.min(s.stock,jobs);
  s.stock-=used;
  const purchasedParts=jobs*(offer.parts-21500)+(jobs-used)*(21500+env.shortage);
  const commission=s.channel==='partners'?percent(Math.round(sales*16/inquiries),8):0;
  const delivery=jobs*6500+overflow*39000+callbacks*7500+commission+(s.lead==='manager'?jobs*4500:0);
  const interest=percent(Math.max(-s.cash,0),4);
  const operatingCash=recurring+purchasedParts+delivery+(startup[id]||0)+interest;
  const cashOut=operatingCash+equipment+buy*PART;
  const profit=sales-operatingCash-used*PART-depreciation;
  s.cash+=collections-cashOut;
  s.receivable=receivable;
  const entry={quarter:q,choice:id,inquiries,searchLeads,referrals,orders,capacity,jobs,overflow,
    callbacks:nextCallbacks,callbackRate,payroll,recurring,sales,profit,collections,cashOut,receivable,
    cash:s.cash,partsBook:s.stock*PART,fleetBook:s.fleetBook,depreciation,interest};
  return {...s,turn:q,history:[...s.history,entry]};
}

function handoff(s) {
  const team=s.hire!=='solo';
  const process=['training','dispatch'].includes(s.process)||s.board==='continuity';
  const lead=s.lead==='promote'||s.lead==='manager';
  const missing=[!team&&'delivery team',!process&&'written process',!lead&&'daily lead'].filter(Boolean);
  return {checks:3-missing.length,missing};
}

function buyer(s) {
  const year=s.history.slice(-4);
  const annual=total(year,'profit');
  const quality=100-Math.round(100*total(year,'callbacks')/Math.max(1,total(year,'jobs')));
  const {checks,missing}=handoff(s);
  const buffer=Math.ceil(last(s).recurring/3);
  const blocked=missing.length?'Missing '+missing.join(', ')+'.':annual<=0?'No positive trailing earnings.'
    :s.cash<buffer?'The shop lacks a month of fixed costs in cash.':quality<92?'More than 8% of jobs need callbacks.':'';
  const multiple=205+(s.board==='audit'?35:s.board==='continuity'?25:15);
  const value=blocked?0:percent(annual,multiple);
  const net=price=>Math.max(0,price-400000);
  const cash=net(percent(value,92));
  const initial=net(percent(value,70));
  const bonus=percent(value,46);
  // Simulated six-month retention after the handoff. Only the range is
  // known when deciding. The same market seed gives the same downside.
  const floor=quality-17+(s.board==='pipeline'?6:s.board==='continuity'?3:0);
  const retained=Math.min(100,floor+draw(s.seed,7,4,15));
  return {checks,blocked,annual,quality,buffer,multiple,value,cash,initial,bonus,floor,retained};
}
function offers(b) {
  return [
    choice('cash','Take the cash offer',b.blocked?'A buyer needs reliable handoff evidence.':money(b.cash)+' net at closing. You give up some upside to remove collection risk.',b.blocked),
    choice('earnout','Negotiate an earnout',b.blocked?'This deal needs transferable operations.':
      money(b.initial)+' at close plus '+money(b.bonus)+' if 85% stay for six months. Retention range '+b.floor+'–'+Math.min(100,b.floor+14)+'%.',b.blocked),
    choice('hold','Keep the company',b.blocked?'Retain the shop and repair the gaps. You can replay to build a transferable operation.':
      'Keep ownership at an estimated '+money(b.value)+' operating value. No proceeds today. You retain all operating risk.'),
  ];
}
function close(s,id,b) {
  const atClose=id==='cash'?b.cash:id==='earnout'?b.initial:0;
  const contingent=id==='earnout' && b.retained>=85?b.bonus:0;
  const received=atClose+contingent;
  const targetValue=id==='hold'?b.value:received;
  return {...s,exit:{id,atClose,received,contingent,targetValue,annual:b.annual,
    retention:id==='earnout'?b.retained:null,quality:b.quality,blocked:b.blocked,buffer:b.buffer}};
}

function exitReport(s) {
  const e=s.exit;
  const won=!e.blocked && e.targetValue>=TARGET;
  const outcome=e.id==='hold'?(e.blocked?'No transferable offer yet.':'Estimated operating value is '+money(e.targetValue)+'. No cash changed hands.')
    :e.id==='cash'?'You received '+money(e.received)+' at closing.':
      'You received '+money(e.atClose)+' at closing. After six months, '+e.retention+'% stayed and you collected '+money(e.contingent)+' more.';
  // Meeting the sale target is a win. Additional operating value still
  // distinguishes a strong playthrough from an exceptional one.
  const score=handoff(s).checks*10+Math.round(45*Math.min(1,e.targetValue/(TARGET*1.65)))
    +Math.round(15*Math.max(0,Math.min(1,s.cash/e.buffer)))+Math.min(10,Math.max(0,e.quality-82));
  const year=s.history.slice(-4);
  const missed=total(year,'orders')-total(year,'jobs');
  return {
    won,score,
    title:won?(e.id==='hold'?'Ready to sell, free to stay':'A shop worth buying'):e.blocked?'The handoff needs work':'A deal below target',
    text:outcome+' '+(e.blocked || 'Trailing earnings after owner pay were '+money(e.annual)+'.')+
      (won?'':' Your goal was '+money(TARGET)+'.'),
    lessons:[
      missed?missed+' accepted orders went unfilled in year two. Compare lost contribution with a second operator’s full payroll.':
        'All accepted work fit in year two. Check whether extra capacity would earn its keep before adding payroll.',
      e.quality+'% of year-two visits avoided callbacks. Each return trip takes a future delivery slot.',
      e.blocked?'Fix the handoff before seeking a buyer. '+e.blocked:
        e.id==='earnout'?'Compare the guaranteed amount with the cash offer before counting conditional proceeds.':
          'The buyer priced earnings after replacement pay. Your cash and outstanding invoices stayed outside the offer.',
    ],
  };
}
function finish(s) {
  if (s.turn!==8 || !s.exit) throw new RangeError('Complete all eight quarters first.');
  return exitReport(s);
}
function forecast(s,id) {
  const next=last(operate(s,id));
  return next.jobs+' visits · '+money(next.profit)+' profit · '+money(next.cash)+' closing cash';
}

function view(s) {
  const here=last(s);
  const metrics=[
    row('Cash',money(s.cash),s.cash<0?'Bridge balance costs 4% next quarter.':'A shortfall costs 4% next quarter.'),
    row('Open invoices',money(s.receivable),'Collected next quarter'),
    row('Last profit',here?money(here.profit):'Opening','After owner pay'),
    row('Handoff',handoff(s).checks+' / 3','Team, process, lead'),
  ];
  if(s.exit) {
    const summary=exitReport(s);
    return {round:8,progress:100,heading:summary.title,prompt:summary.text,lesson:summary.lessons[0],metrics,goal,choices:[],
      detail:[row('Year-two earnings',money(s.exit.annual)),row('Paid at closing',money(s.exit.atClose)),
        row('Earnout received',money(s.exit.contingent)),row('Value toward goal',money(s.exit.targetValue))]};
  }
  const [heading,question,lesson]=stages[s.turn];
  const base={round:s.turn+1,heading,lesson,metrics,progress:Math.round(s.turn*100/8),goal};
  if(s.turn===7){
    const final=operate(s,'hold');
    const b=buyer(final);
    return {...base,choices:offers(b),prompt:question+' '+market(s).shift+' '+
      (b.blocked?'Buyer concern. '+b.blocked:'Both offers include $4,000 in closing costs. You keep cash and unpaid invoices.'),
      detail:[row('Final quarter profit',money(last(final).profit)),row('Final cash / minimum',money(final.cash)+' / '+money(b.buffer)),
        row('Year-two earnings',money(b.annual)),row('First-time fixes',b.quality+'% · need 92%'),
        row('Transferable value',b.blocked?'No offer':money(b.value)+' at '+(b.multiple/100).toFixed(2)+'×')]};
  }
  const weather=market(s);
  const choices=options(s).map(c=>c.disabled?c:{...c,detail:c.detail+' '+forecast(s,c.id)+'.'});
  const h=handoff(s);
  return {...base,prompt:question+' '+weather.shift,choices,
    detail:[
      row('Local inquiries',weather.leads+' before outreach and referrals'),
      row('Owner pay + overhead','$19,000 per quarter'),
      ...(here?.payroll?[row('Current payroll',money(here.payroll)+' per quarter')]:[]),
      ...(s.supply==='stock'?[row('Parts on hand',s.stock+' kits')]:[]),
      ...(s.supply==='van'?[row('Second van book value',money(s.fleetBook))]:[]),
      row('Normal carryover',weather.terms+'% of billings'),
      row('Return visits',here?.callbacks||0),
      row('Remaining handoff gaps',h.missing.join(', ')||'All covered'),
    ]};
}

function act(s,id) {
  if (s.turn<0 || s.turn>=8 || typeof id!=='string') throw new RangeError('Choose a current decision.');
  if (s.turn===7){
    const final=operate(s,'hold');
    const b=buyer(final);
    const offer=offers(b).find(c=>c.id===id);
    if (!offer || offer.disabled) throw new RangeError('Choose an available offer.');
    const state=close({...final,history:[...s.history,{...last(final),choice:id}]},id,b);
    const result=exitReport(state);
    return {state,feedback:{title:result.title,text:result.text,lesson:result.lessons[2]}};
  }
  const selected=options(s).find(c=>c.id===id);
  if(!selected || selected.disabled) throw new RangeError('Choose an available decision.');
  const state=operate(s,id);
  const r=last(state);
  const gap=r.orders-r.jobs;
  const outcome=gap?gap+' orders exceeded capacity.':(r.capacity-r.jobs)+' slots went unused.';
  const cash=r.cash<0?'A bridge balance of '+money(-r.cash)+' carries 4% interest next quarter.':
    money(r.collections)+' collected. '+money(r.receivable)+' is due next quarter.';
  return {state,feedback:{
    title:'Quarter '+r.quarter+' · '+r.jobs+' completed visits',
    text:r.inquiries+' inquiries produced '+r.orders+' orders. '+outcome+' '+money(r.profit)+' profit. '+cash,
    lesson:r.callbacks+' callbacks take slots next quarter. '+(r.interest?
      'The bridge balance cost '+money(r.interest)+' this quarter. Time equipment purchases around collections.':
      r.partsBook && r.partsBook!==(last(s)?.partsBook||0)?money(r.partsBook)+' remains in inventory. Those kits count against earnings only when used.':
      r.depreciation && id==='van'?'The van used $10,500 in cash, but just $500 of depreciation reduced profit.':stages[s.turn][2]),
  }};
}

export const studio={
  id:'studio',title:'Second Shift',subtitle:'Grow a repair shop from one van to a buyer’s offer.',
  skill:'Hiring, cash flow and succession',unit:'Quarter',rounds:8,start,view,act,finish,
};
