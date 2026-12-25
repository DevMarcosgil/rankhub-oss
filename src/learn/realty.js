// A fictional listing-side exercise. Nothing here looks up a property, sends
// outreach, recommends a neighborhood to a buyer or establishes a fee schedule.
// All amounts are integer US cents. Day zero is the start of the exercise.
const ROUNDS = 9;
const HORIZON = 90;
const usd = new Intl.NumberFormat('en-US', { style:'currency', currency:'USD', maximumFractionDigits:2 });
const money = cents => usd.format(cents / 100).replace(/\.00$/, '');
const day = n => 'day ' + n;
const price = (cents,basisPoints) => Math.round(cents * basisPoints / 10000);
const supply = m => 3 * m.active / m.quarterSales;
const turnover = m => (100 * m.yearSales / m.homes).toFixed(1) + '%';
const opportunities = m => m.quarterSales / m.offices;
const leaderShare = m => m.leaderSales / m.credited;
const takeHome = s => Math.round(s.feeCents * s.sharePercent / 100) - s.fileCents;
const label = (label,value,hint) => ({label,value:String(value),...(hint ? {hint} : {})});
const rule = (id,label,detail,disabled) => ({id,label,detail,disabled});
const choice = (id,label,detail,days=0,costCents=0,extra={}) => ({id,label,detail,days,costCents,...extra});

// All uncertainty is drawn once. Reading a screen or replaying a failed HTTP
// request cannot reroll the seller, market, counteroffer or inspection.
function generator(seed) {
  let value=seed>>>0;
  return (min,max)=>{
    value=(value+0x6D2B79F5)>>>0;
    let n=Math.imul(value^(value>>>15),value|1);
    n^=n+Math.imul(n^(n>>>7),n|61);
    return min+Math.floor((((n^(n>>>14))>>>0)/4294967296)*(max-min+1));
  };
}

function start(seed) {
  if (!Number.isInteger(seed) || seed<0 || seed>0xffffffff) throw new RangeError('Expected an unsigned 32-bit seed.');
  const roll=generator(seed);
  // Rotate names and positions so a player has to inspect this year's evidence.
  const profiles=[
    [roll(980,1150),roll(81,95),roll(18,25),roll(7,13),roll(17,24),roll(320,460),1,1500],
    [roll(1060,1330),roll(63,75),roll(14,21),roll(11,20),roll(5,8),roll(280,390),2,3500],
    [roll(540,650),roll(20,28),roll(4,8),roll(13,18),roll(2,4),roll(410,505),3,6000],
  ];
  const markets=[['cedar','Cedar Terrace'],['summit','Summit Grove'],['quay','Quay Park']].map(([id,name])=>{
    const [[homes,yearSales,quarterSales,active,offices,thousands,days,costCents]]=profiles.splice(roll(0,profiles.length-1),1);
    const credited=yearSales-roll(0,4);
    const concentration=offices>10?roll(12,26):offices>4?roll(21,42):roll(45,73);
    const leaderSales=Math.min(credited-offices+1,Math.round(credited*concentration/100));
    return {id,name,homes,yearSales,quarterSales,active,offices,credited,leaderSales,valueCents:thousands*100000,days,costCents};
  });
  const openingCents=roll(15,18)*10000;
  return {
    seed,markets,round:1,done:false,day:0,openingCents,cashCents:openingCents,lowCents:openingCents,
    dailyCents:roll(17,23)*50,spentCents:0,collectedCents:0,pendingCents:0,profitCents:0,
    targetCents:roll(15,18)*10000,sharePercent:roll(65,75),fileCents:roll(4,7)*5000,
    sellerDeadline:roll(77,88),sellerMinimumCents:0,sellerNetCents:0,feeCents:0,
    cleanDays:roll(16,21),financeDays:roll(31,39),premiumBps:roll(175,285),
    financeCreditCents:roll(40,115)*10000,inspectionRoll:roll(0,99),
    repairCents:roll(19,44)*10000,repairDays:roll(7,14),payoutDays:roll(4,8),
    counterRoll:roll(1,100),ledger:[],
  };
}

function marketRound(s) {
  return {
    heading:'Find an opening',
    prompt:'You are a newly licensed agent with a supervising broker. Choose a prospecting area using anonymous totals. Which has enough sales per competing office to justify your time?',
    lesson:'Turnover is annual sales divided by homes. Months of supply divides active listings by the last quarter’s monthly pace. Few offices can also mean few transactions.',
    detail:[label('Leading office','Share of yearly listing sides with an office credit. Missing credits stay out of that share.')],
    choices:s.markets.map(m=>choice(m.id,m.name,
      m.yearSales+' sales / '+m.homes+' homes · '+turnover(m)+' turnover. '+m.quarterSales+' last quarter · '+m.active+' active · '+supply(m).toFixed(1)+' months of supply · '+m.offices+' offices · '+(100*leaderShare(m)).toFixed(1)+'% leader share · '+(m.yearSales-m.credited)+' uncredited.',
      m.days,m.costCents)),
  };
}

function dataRound(s) {
  return {
    heading:'Establish your data rights',
    prompt:'Your supervising broker needs support for a price range in '+s.market.name+'. Choose evidence you can use for this purpose. Access to closed listings depends on local MLS rules and your agreement.',
    lesson:'A feed, a display license and permission to contact someone are separate rights. Check authorized fields, use, retention and deletion before importing anything.',
    choices:[
      choice('feed','Licensed MLS analysis','Confirm broker and board authorization, use permitted fields internally and log expiry. Strongest pricing evidence.',2,18000,{evidence:3}),
      choice('review','Broker-reviewed comparables','Work with your broker on an approved summary of nearby closed sales. Keep only the permitted analysis.',4,0,{evidence:2}),
      choice('public','Public-record research','Check aggregate county sales, then verify the range with your broker. More lag and fewer property details.',7,0,{evidence:1}),
      rule('reuse','Repurpose a display feed','Use display-only listings for a separate database.','The display license does not grant permission for this use.'),
    ],
  };
}

function leadRound(s) {
  const room=Math.min(5,Math.floor(opportunities(s.market)*2))-(leaderShare(s.market)>=0.5?1:0);
  const leads=(n)=>n+room+s.evidence-1;
  return {
    heading:'Earn seller conversations',
    prompt:'Build a pipeline without using MLS contacts. These response estimates belong to the simulation. No channel guarantees a client.',
    lesson:'Compare cash spent, elapsed days and likely conversations. Respect opt-outs and check applicable outreach laws even for previously interested contacts.',
    choices:[
      choice('referrals','Request warm introductions','Ask your network for introductions to willing sellers. About '+leads(2)+' conversations.',5,3500,{leads:leads(2)}),
      choice('workshop','Host an open valuation clinic','Invite the whole area through an approved public notice. Use a separate follow-up opt-in. About '+leads(5)+' conversations.',4,21000,{leads:leads(5)}),
      choice('mail','Mail an inclusive market report','Cover the entire permitted postal route. Follow up only with people who reply. About '+leads(7)+' conversations.',10,34000,{leads:leads(7)}),
      rule('blast','Text a purchased list','Send a pitch to numbers with no verified permission.','No documented consent. Keep unverified contacts out of the campaign.'),
    ],
  };
}

function fairRound(s) {
  return {
    heading:'Set a fair listing plan',
    prompt:'One of your '+s.leads+' conversations becomes a listing appointment. The seller asks to show only to a preferred “type of family.” Reject that restriction. How do you proceed?',
    lesson:'Fair housing applies to advertising, outreach and showings. Use consistent property and transaction criteria. If a client insists on discrimination, stop and consult your broker.',
    choices:[
      choice('criteria','Agree on objective criteria','Explain the boundary. Use the same showing process for everyone and document the seller’s agreement.',2,2000,{reach:1}),
      choice('access','Broaden access to showings','Get written agreement on equal treatment. Add captioned media, accessible materials and flexible times.',3,12500,{reach:4}),
      choice('consult','Pause for a broker meeting','Review the issue with your broker and obtain an inclusive written plan before proceeding.',5,0,{reach:2}),
      rule('steer','Filter by family status','Restrict the invitation to match the preference.','Never steer or screen buyers by a protected characteristic.'),
    ],
  };
}

function pricingRound(s) {
  const comp=s.market.valueCents;
  const base=6+Math.ceil(supply(s.market)*1.3)+Math.max(0,8-s.leads);
  const quote=(id,label,bps,fee,duration,marketing,why)=>{
    const listCents=price(comp,bps);
    return choice(id,label,money(listCents)+' asking · '+money(fee)+' listing brokerage fee. '+why,
      base+duration,marketing,{listCents,feeCents:fee});
  };
  return {
    heading:'Negotiate the listing',
    prompt:'Comparable sales support about '+money(comp)+'. The seller will consider these service packages. Disclose your incentives, then agree on price, service and compensation in writing.',
    lesson:'These are hypothetical negotiated flat fees. Compensation is negotiable. Compare seller outcomes before your own pay. The fee belongs to the brokerage until settlement and payout.',
    detail:[
      label('Your brokerage split',s.sharePercent+'% less '+money(s.fileCents)+' per closed file'),
      label('Seller comparison','Offer less listing fee, credits and repair allowance. Other closing items are excluded.'),
    ],
    choices:[
      quote('quick','Short launch window',9800,385000,-3,10000,'Basic photos and a quicker response, with less pricing room.'),
      quote('market','Price near closed sales',10000,520000,0,18000,'Professional photos and a focused showing week.'),
      quote('premium','Test a higher ask',10350,610000,8,31500,'Enhanced presentation and an agreed price review if interest stalls.'),
    ],
  };
}

function showingRound(s) {
  const delay=s.package==='premium'?9:4;
  return {
    heading:'Read the showing log',
    prompt:'The home is listed at '+money(s.listCents)+'. You have '+s.showings+' showing requests. Review feedback with the seller before changing terms.',
    lesson:'Showing requests measure interest. They are neither signed offers nor proof of the final price. Compare additional exposure with the cost of delay.',
    choices:[
      choice('follow','Follow up with interested parties','Use existing permissions. Preserve the asking price and add one showing.',delay,1500,{extraShows:1}),
      choice('refresh','Improve public presentation','Refresh the images and run an open showing with equal access. Add five requests.',3,12000,{extraShows:5}),
      choice('adjust','Approve a price adjustment','Reduce the ask by 1% or return to the comparable range, whichever is lower. Add four requests and reduce the price anchor.',2,0,{extraShows:4}),
    ],
  };
}

function bids(s) {
  const anchor=s.listCents<s.market.valueCents?-75:0;
  const clean=price(s.market.valueCents,9780+Math.min(s.showings,17)*9+anchor);
  const lender=clean+price(s.market.valueCents,s.premiumBps);
  const approval=Math.min(90,20+3*s.showings+6*s.evidence);
  return {clean,lender,approval};
}

function offerRound(s) {
  const {clean,lender,approval}=bids(s);
  const net=(gross,credits=0)=>money(gross-credits-s.feeCents);
  return {
    heading:'Present both offers',
    prompt:'Deliver both offers promptly and explain the tradeoffs. The seller makes the decision. In this scenario they authorize one of the following paths in writing.',
    lesson:'Compare credits, timing, financing and contingencies against the seller’s instructions. A higher headline price can leave the seller with less.',
    detail:[
      label('Cash buyer',money(clean)+' · verified funds · inspection contingency'),
      label('Financed buyer',money(lender)+' · '+money(s.financeCreditCents)+' credit · financing, appraisal and inspection contingencies'),
    ],
    choices:[
      choice('clean','Recommend the verified cash offer',net(clean)+' seller comparison before repairs. Target close '+day(s.day+s.cleanDays)+'.'),
      choice('finance','Recommend the financed offer',net(lender,s.financeCreditCents)+' after fee and credit. Target close '+day(s.day+s.financeDays)+'.'),
      choice('counter','Negotiate with the cash buyer',approval+'% modeled chance of '+money(250000)+' more. The buyer agrees to keep the original price available during talks. Target close '+day(s.day+3+s.cleanDays)+'.',3),
    ],
  };
}

function inspectionRound(s) {
  const item=s.inspectionRoll<50?'a drainage repair':'a damaged window seal';
  const sellerChoice=(id,name,allowance,extension,description)=>choice(id,name,
    description+' Seller comparison '+money(s.sellerNetCents-allowance)+' · close '+day(s.closeDay+extension)+'.',
    3,0,{allowance,extension});
  return {
    heading:'Resolve an inspection issue',
    prompt:'The inspection identifies '+item+'. Disclose it as required. The buyer requests '+money(s.repairCents)+'. Review these authorized remedies with the seller, broker and lender where applicable.',
    lesson:'A credit reduces proceeds. A repair can add delay. Confirm lender limits and signed amendments. This exercise assumes the chosen remedy receives all required approvals.',
    choices:[
      sellerChoice('credit','Agree to the full credit',s.repairCents,0,'Preserve the closing date.'),
      sellerChoice('estimate','Negotiate from a second quote',price(s.repairCents,8500),3,'The buyer accepts 85% of the request.'),
      sellerChoice('repair','Arrange a documented repair',price(s.repairCents,6500),s.repairDays,'A licensed contractor quotes 65% of the request.'),
      rule('conceal','Omit the issue','Leave a material finding out of the transaction record.','Do not conceal defects. Confirm disclosure obligations with your broker.'),
    ],
  };
}

function paymentRound(s) {
  const payment=(id,label,lag,fee)=>{
    const payDay=s.closeDay+lag;
    const wait=Math.min(payDay,HORIZON)-s.day;
    const projected=s.cashCents-wait*s.dailyCents-fee;
    return choice(id,label,'Payment '+day(payDay)+' · '+money(projected)+' before receipt through '+day(s.day+wait)+'.',
      wait,fee,{payDay});
  };
  return {
    heading:'Follow the money',
    prompt:'Projected closing is '+day(s.closeDay)+'. Reconcile the settlement statement and broker split. This exercise assumes the remaining conditions clear as scheduled.',
    lesson:'An accepted offer and a closed sale are different events. Count commission as available only after the brokerage payment clears. Negative projected cash signals a funding gap.',
    detail:[
      label('Negotiated listing fee',money(s.feeCents)),
      label('Your share',s.sharePercent+'% less '+money(s.fileCents)),
      label('Pending payment',money(s.pendingCents)),
    ],
    choices:[
      payment('regular','Use the normal payout cycle',s.payoutDays,0),
      payment('priority','Request expedited processing',1,9500),
      rule('advance','Count the signed contract as cash','Spend the commission before the broker pays.','The commission is still contingent. There is no approved advance.'),
    ],
  };
}

const screens=[marketRound,dataRound,leadRound,fairRound,pricingRound,showingRound,offerRound,inspectionRound,paymentRound];

function goal(s) {
  return 'Collect '+money(s.targetCents)+' above costs by day 90 without a funding gap. '+
    (s.sellerMinimumCents ? 'Meet the seller’s '+money(s.sellerMinimumCents)+' comparison floor and close by '+day(s.sellerDeadline)+'.'
      : 'Protect the seller’s timeline and proceeds.');
}

function view(s) {
  const screen=s.done ? {
    heading:'Your first file',prompt:finish(s).text,lesson:'Use the cash and transaction records below to review your decisions.',choices:[],
    detail:[label('Planned closing',day(s.closeDay)),label('Broker payment',day(s.payDay)),label('Lowest cash',money(s.lowCents))],
  } : screens[s.round-1](s);
  const metrics=[
    label('Day',s.day+' / 90',money(s.dailyCents)+' daily overhead'),
    label('Projected cash',money(s.cashCents),money(s.spentCents)+' spent'),
    s.collectedCents ? label('Cleared',day(s.payDay),'Broker payment confirmed') :
      s.done && s.closeDay<=HORIZON ? label('Due from broker',money(s.pendingCents),'Closed, payment still pending') :
        label('Contingent',money(s.pendingCents),'Requires a successful closing'),
    label('Collected',money(s.collectedCents),s.done ? money(s.profitCents)+' after costs' : 'Cleared payments only'),
  ];
  const detail=[...(screen.detail||[])];
  if (s.market) detail.push(label('Opening',s.market.name+' · '+opportunities(s.market).toFixed(1)+' quarterly sales per office'));
  if (s.sellerNetCents) detail.push(label('Seller comparison',money(s.sellerNetCents)));
  const choices=screen.choices.map(c=>{
    const {id,label,detail,disabled}=c;
    if (disabled) return {id,label,detail,disabled};
    const expense=c.days*s.dailyCents+c.costCents;
    const line=expense?' '+c.days+'d · '+money(expense)+' incl. overhead.':'';
    return {id,label,detail:detail+line};
  });
  return {round:s.round,heading:screen.heading,prompt:screen.prompt,lesson:screen.lesson,
    choices,metrics,detail,goal:goal(s),progress:s.done?100:Math.floor((s.round-1)*100/ROUNDS)};
}

function resolve(s,c) {
  switch(s.round) {
    case 1: {
      s.market=s.markets.find(m=>m.id===c.id);
      const ratio=opportunities(s.market).toFixed(1);
      return ['You picked '+s.market.name,turnover(s.market)+' of homes sold in a year. '+ratio+' quarterly sales per office. One office handled '+s.market.leaderSales+' of '+s.market.credited+' credited listings.'];
    }
    case 2:
      s.evidence=c.evidence;
      return ['Your research has a scope','Evidence strength is '+s.evidence+' of 3. A better-supported range improves appointment and negotiation prospects. No contact data is included.'];
    case 3:
      s.leads=c.leads;
      return ['Your pipeline is open',s.leads+' seller conversations came from this campaign. '+money(Math.round((c.costCents+c.days*s.dailyCents)/s.leads))+' per conversation includes the campaign’s overhead.'];
    case 4:
      s.reach=c.reach;
      s.sellerMinimumCents=price(s.market.valueCents,9350);
      return ['The seller agrees to equal access','Their written goal is at least '+money(s.sellerMinimumCents)+' after modeled deductions and closing by '+day(s.sellerDeadline)+'.'];
    case 5:
      s.package=c.id;
      s.feeCents=c.feeCents;
      s.listCents=c.listCents;
      s.showings=Math.max(1,s.leads+s.reach+s.evidence-Math.ceil(supply(s.market))+(c.id==='premium'?-4:c.id==='quick'?3:0));
      return ['The listing is live',s.showings+' requests came in. Your estimated '+money(takeHome(s))+' split depends on a completed sale. The listing itself paid nothing.'];
    case 6:
      s.showings+=c.extraShows;
      if (c.id==='adjust') s.listCents=Math.min(s.market.valueCents,price(s.listCents,9900));
      return ['Two offers arrive',s.showings+' requests produced two written offers. Use a consistent seller comparison and document the client’s instructions.'];
    case 7: {
      const {clean,lender,approval}=bids(s);
      const financed=c.id==='finance';
      const improved=c.id==='counter' && s.counterRoll<=approval;
      s.grossCents=financed?lender:clean+(improved?250000:0);
      s.creditsCents=financed?s.financeCreditCents:0;
      s.sellerNetCents=s.grossCents-s.creditsCents-s.feeCents;
      s.closeDay=s.day+(financed?s.financeDays:s.cleanDays);
      s.pendingCents=takeHome(s);
      return [c.id==='counter'?(improved?'The buyer improved the price':'The buyer held the price'):'The parties sign',
        money(s.grossCents)+' less '+money(s.creditsCents)+' in credits and '+money(s.feeCents)+' in fees leaves '+money(s.sellerNetCents)+' before repairs. Your own payment is pending.'];
    }
    case 8:
      s.remedyCents=c.allowance;
      s.sellerNetCents-=c.allowance;
      s.closeDay+=c.extension;
      return ['The amendment is signed','Modeled proceeds are '+money(s.sellerNetCents)+'. The new closing target is '+day(s.closeDay)+', '+Math.abs(s.sellerDeadline-s.closeDay)+' days '+(s.closeDay>s.sellerDeadline?'past':'within')+' the seller’s deadline.'];
    case 9:
      s.payDay=c.payDay;
      if (s.payDay<=HORIZON) {
        s.collectedCents=s.pendingCents;
        s.cashCents+=s.collectedCents;
        s.pendingCents=0;
      }
      s.profitCents=s.collectedCents-s.spentCents;
      return s.collectedCents ? ['The brokerage payment cleared',money(s.collectedCents)+' came in on '+day(s.payDay)+'. The change from your opening balance is '+money(s.profitCents)+'.']
        : [s.closeDay<=HORIZON?'Closed and awaiting payout':'Closing is still ahead',
          'By day 90, '+money(s.pendingCents)+' remains pending. The modeled payment date is '+day(s.payDay)+'.'];
    default: throw new RangeError('No stage is active.');
  }
}

function act(state,choiceId) {
  if (state.done) throw new RangeError('This file is complete.');
  const screen=screens[state.round-1](state);
  const move=screen.choices.find(c=>c.id===choiceId);
  if (!move || move.disabled) throw new RangeError(move?.disabled || 'Choose an available action in this stage.');
  const s=structuredClone(state);
  const expenseCents=move.costCents+move.days*s.dailyCents;
  s.day+=move.days;
  s.cashCents-=expenseCents;
  s.spentCents+=expenseCents;
  s.lowCents=Math.min(s.lowCents,s.cashCents);
  const [title,text]=resolve(s,move);
  s.ledger.push({id:move.id,day:s.day,expenseCents,receivedCents:s.round===ROUNDS?s.collectedCents:0,closingCents:s.cashCents});
  s.done=s.round===ROUNDS;
  if (!s.done) s.round++;
  const warning=s.lowCents<0?' The plan needs '+money(-s.lowCents)+' of additional funding.':'';
  return {state:s,feedback:{title,text:text+warning,lesson:screen.lesson}};
}

function finish(s) {
  if (!s.done) throw new RangeError('Finish the current file before reviewing results.');
  const inTime=s.closeDay<=s.sellerDeadline;
  const enough=s.sellerNetCents>=s.sellerMinimumCents;
  const funded=s.lowCents>=0;
  const paid=s.collectedCents>0;
  const profitable=s.profitCents>=s.targetCents;
  const won=inTime && enough && funded && paid && profitable;
  const bonus=Math.min(10,Math.max(0,Math.floor((s.sellerNetCents-s.sellerMinimumCents)/100000)));
  const points=(inTime?20:0)+(enough?20:0)+(funded?15:0)+(paid?15:0)+(profitable?15:0)+bonus+Math.min(5,s.evidence+2);
  const issues=[];
  if (!funded) issues.push('a '+money(-s.lowCents)+' funding gap');
  if (!inTime) issues.push('a late closing');
  if (!enough) issues.push('proceeds below the seller’s floor');
  if (!paid) issues.push('an uncleared commission');
  else if (!profitable) issues.push('a missed earnings goal');
  return {won,score:points,title:won?'Your first profitable closing':'Review the closing plan',
    text:won?'The seller’s terms were met. You collected '+money(s.collectedCents)+' and kept '+money(s.profitCents)+' after modeled spending.':
      'Review '+issues.join(' and ')+'. You collected '+money(s.collectedCents)+' against '+money(s.spentCents)+' in modeled costs.',
    lessons:[
      s.market.name+' had '+opportunities(s.market).toFixed(1)+' quarterly sales per office. Check turnover, available listings and office concentration together.',
      'Model proceeds from '+money(s.grossCents)+' less '+money(s.creditsCents+s.remedyCents)+' for credits and repairs and '+money(s.feeCents)+' in fees. Confirm actual settlement figures separately.',
      'The seller targeted '+day(s.sellerDeadline)+'. Closing was scheduled for '+day(s.closeDay)+' and brokerage payment for '+day(s.payDay)+'. Keep cash available through payment.',
      'Use authorized records only, document outreach consent and apply fair housing rules consistently. Consult your supervising broker for local requirements.',
    ]};
}

export const realty={
  id:'realty',title:'Your first listing',subtitle:'Choose a market, earn a seller’s trust and get paid within 90 days.',
  skill:'Market selection and transaction cash flow',unit:'Stage',rounds:ROUNDS,start,view,act,finish,
};
