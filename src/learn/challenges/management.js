// Pure practice engines. Currency is integer cents. Each case uses only its
// scenario seed and the selected options, including when a run is replayed.
const usd=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',minimumFractionDigits:0});
const money=cents=>usd.format(cents/100);
const metric=(label,value)=>({label,value:String(value)});
const choice=(id,label,detail)=>({id,label,detail});
const result=(won,score,summary,lesson)=>({won,score:Math.max(0,Math.min(won?100:89,Math.round(score))),summary,lesson});
const rotate=(list,n)=>list.slice(n%list.length).concat(list.slice(0,n%list.length));
const ratio=(profit,spend)=>'$'+(profit/spend).toFixed(2);
function challenge(total,initial,frame,apply){
  const start=seed=>({seed:seed>>>0,turn:0,feedback:'',result:null,...initial(seed>>>0)});
  const view=s=>{
    const f=frame(s);
    const v={round:Math.min(s.turn+1,total),total,...f,result:s.result};
    if(s.result){
      v.title=s.result.won?'Goal reached':'Review your plan';
      v.brief=s.result.summary;
      v.choices=[];
    }
    return v;
  };
  function step(s,id){
    if(s.result || !view(s).choices.some(item=>item.id===id))throw new RangeError('Choose an available decision.');
    const updated={...s,...apply(s,id),turn:s.turn+1};
    if(!!updated.result!==(updated.turn===total))throw new Error('Invalid practice round.');
    return updated;
  }
  return {start,view,step};
}

// Three monthly commitments, each followed by a handoff or preparation choice.
const staffing={
  wait:{label:'Work solo',cost:0,capacity:0,detail:'No hiring costs. Keep all inbox work this month.'},
  hourly:{label:'Book 12 hours a week',cost:216000,capacity:12,detail:'Pay $45 an hour for four weeks. Renew monthly.'},
  agency:{label:'Book 18 hours a week',cost:324000,capacity:18,detail:'Expand hourly cover at $45 per hour for four weeks.'},
  staff:{label:'Hire full time',cost:480000,capacity:20,extra:160000,detail:'Commit through month three. Pay $2,400 twice monthly and $800 once. Split 40 hours between the inbox and renewals for $1,600 extra monthly margin.'},
  outreach:{label:'Focus on outreach',cost:480000,capacity:8,extra:400000,detail:'Keep eight hours for the inbox. Spend 32 hours a week on sales for $4,000 extra margin. Payroll stays at $4,800.'},
};
const committed=plan=>plan==='staff'||plan==='outreach';
const training={
  document:{label:'Write an inbox guide',gain:1,hours:0,cost:30000,detail:'Spend $300 on templates. Add one skill level before handing off.'},
  sell:{label:'Close a small sale',gain:0,hours:0,cost:-70000,detail:'Collect $700 contribution now. Handoff skills stay flat.'},
  coach:{label:'Coach with live calls',gain:2,hours:2,cost:0,detail:'Spend two hours a week on coaching. Add two skill levels.'},
  shadow:{label:'Review examples',gain:1,hours:1,cost:0,detail:'Spend one hour a week reviewing replies. Add one skill level.'},
  delegate:{label:'Use existing skills',gain:0,hours:0,cost:0,detail:'Keep all covered hours. No new training this month.'},
};
function payroll(s,id){
  const work=staffing[s.plan],trainingPlan=training[id];
  const skill=Math.min(3,s.skill+trainingPlan.gain);
  const hours=Math.max(0,Math.min(work.capacity,6+skill*4,s.load)-trainingPlan.hours);
  const paid=Math.min(hours,s.demand)*4*s.rate;
  const cash=s.cash+30000+paid+(work.extra||0)-work.cost-s.setup-trainingPlan.cost;
  return {skill,hours,paid,cash};
}
const hire=challenge(6,seed=>({
  cash:500000+(seed%5)*25000, load:16+seed%5, demand:10+seed%9, rate:5500+((seed*7)%9)*500,
  plan:'wait',setup:0,skill:0,hours:0,reserve:0,low:500000+(seed%5)*25000,
}),s=>{
  const monthly=s.turn%2===0,month=Math.min(3,1+Math.floor(s.turn/2));
  const work=staffing[s.plan];
  const plans=committed(s.plan)?['staff','outreach']:['wait','hourly','agency','staff'];
  const options=s.plan==='wait'?['document','sell']:['coach','shadow','delegate'];
  const choices=monthly ? plans.map(id=>{
    const p=staffing[id];
    if(committed(s.plan)&&id==='staff')return choice(id,'Balance inbox and renewals','Allocate 20 hours to each for $1,600 in renewals margin. Payroll stays at $4,800.');
    return choice(id,p.label,p.detail+(id==='hourly'||id==='agency'?' Two pay periods cost '+money(p.cost)+'.':''));
  }) : options.map(id=>{
    const p=payroll(s,id);
    return choice(id,training[id].label,training[id].detail+' Expect '+p.hours+' hours back each week and '+money(p.cash)+' at month end.');
  });
  return {
    title:'Month '+month+' · '+(monthly?'Schedule help':'Plan the handoff'),
    brief:monthly?'Your inbox takes '+s.load+' hours each week. '+(committed(s.plan)?'Choose where to use your employee’s time.':'Choose how much coverage to buy.'):
      work.capacity?'You have up to '+work.capacity+' hours of weekly inbox coverage. Balance training time and sales.':'You are working solo this month. Prepare for future help or earn more now.',
    metrics:[metric('Cash',money(s.cash)),metric('Hours back',s.hours+' / week'),metric('Skill',s.skill+' / 3'),metric('Two pay periods',money(s.reserve))],
    evidence:[
      'A four-week month adds $300 after regular bills. Each freed hour earns '+money(s.rate)+' up to '+s.demand+' hours per week.',
      'A new helper handles six hours a week plus four per skill level. Skills stay in your process and carry forward.',
      'Payroll is due after collections. Finish month three with at least ten hours back each week and two pay periods in cash. Avoid a negative monthly balance.',
    ],choices,
  };
},(s,id)=>{
  if(s.turn%2===0){
    const setup=id==='staff'&&!committed(s.plan)?80000:0;
    const reserve=staffing[id].cost;
    return {plan:id,reserve,setup,feedback:'Committed '+money(reserve+setup)+' this month, including '+money(setup)+' for setup. Choose a handoff plan next.'};
  }
  const p=payroll(s,id),low=Math.min(s.low,p.cash);
  const feedback='Freed '+p.hours+' hours per week. Added '+money(p.paid)+' from recovered time and '+money(staffing[s.plan].extra||0)+' from staff sales. Cash changed by '+money(p.cash-s.cash)+'.';
  const won=p.hours>=10 && p.cash>=s.reserve && low>=0;
  return {hours:p.hours,cash:p.cash,low,skill:p.skill,feedback,setup:0,
    result:s.turn!==5?null:result(won, Math.min(40,p.hours*4)+(p.cash>=s.reserve&&s.reserve?40:0)+(low>=0?20:0),
      'Month three returned '+p.hours+' hours a week with '+money(p.cash)+' saved against '+money(s.reserve)+' required. Lowest balance was '+money(low)+'.',
      'Compare paid demand with recovered time. Additional coverage earns nothing once the available billable work runs out.')};
});

// Order identifiers control recognition. Each experiment changes exactly one
// channel and leaves the other budgets unchanged.
const channels=[
  {id:'search',label:'Search ads',cost:30000},
  {id:'email',label:'Email',cost:20000},
  {id:'referral',label:'Referrals',cost:10000},
];
function receipts(seed){
  const base=110+seed%70;
  const oakCost=26000+(seed%7)*1000;
  function sale(offset,name,source,income,cost,refunded=false){
    return {id:base+offset,name,source,income,cost,refunded};
  }
  return rotate([
    [sale(0,'Oak Court','Email',65000,oakCost),sale(0,'Oak Court','Search',65000,oakCost)],
    [sale(1,'Park Place','Referral',70000,40000),sale(2,'Park Place','Email',50000,27000)],
    [sale(3,'Lake Drive','Search',46000,0,true),sale(3,'Lake Drive','Email',46000,0,true)],
    [sale(4,'Main Road','Referral',90000,35000),sale(4,'Main Road','Search',90000,35000)],
    [sale(5,'Pine Lane','Search',65000,45000),sale(6,'Pine Lane','Referral',60000,44000)],
  ],seed);
}
const settled=pair=>[...new Map(pair.filter(r=>!r.refunded).map(r=>[r.id,r])).values()];
const contribution=r=>r.income-r.cost;
function experiments(seed){
  const rates=rotate([120,385,520],seed);
  return channels.map((c,i)=>({...c,lost:c.cost*rates[i]/100}));
}
const clicks=challenge(6,seed=>({
  correct:0,profit:0,reported:0,spend:channels.reduce((n,c)=>n+c.cost,0),
}),s=>{
  const trial=s.turn>=5;
  const metrics=[metric('Reconciled',s.correct+' / 5'),metric('Reported gross profit',money(s.reported)),metric('Actual gross profit',money(s.profit)),metric('First spend',money(s.spend))];
  if(!trial){
    const pair=receipts(s.seed)[s.turn];
    return {title:'Reconcile '+pair[0].name,brief:'Two channels claim this customer. How many completed sales belong in the ledger?',metrics,
      evidence:[...pair.map(r=>'Receipt '+r.id+' · '+r.source+' · '+money(r.income)+' collected · '+money(r.cost)+' direct cost · '+(r.refunded?'fully refunded':'settled')),
        'Count each settled receipt ID once. Repeat visits can produce separate receipts for one customer. A voided order here returned all funds and had no direct costs.'],
      choices:rotate([choice('zero','Record no sales','Exclude both claims.'),choice('one','Merge claims','Count the first receipt once.'),choice('two','Keep both','Count two receipts and both margins.')],s.seed+s.turn)};
  }
  if(s.result)metrics.push(metric('New return',ratio(s.nextProfit,s.nextSpend)));
  return {title:'Run a channel holdout',brief:'Pause one channel for a matched period. Improve the '+ratio(s.profit,s.spend)+' in actual gross profit earned per ad dollar.',
    metrics,evidence:experiments(s.seed).map(c=>c.label+' costs '+money(c.cost)+'. A matched market lost '+money(c.lost)+' in gross profit without it.'),
    choices:experiments(s.seed).map(c=>choice(c.id,'Pause '+c.label.toLowerCase(),'Save '+money(c.cost)+' and keep the other budgets unchanged.'))};
},(s,id)=>{
  if(s.turn<5){
    const pair=receipts(s.seed)[s.turn],unique=settled(pair);
    const earned=unique.reduce((sum,r)=>sum+contribution(r),0);
    const accepted=['zero','one','two'].indexOf(id);
    const reported=pair.slice(0,accepted).reduce((sum,r)=>sum+contribution(r),0);
    const why=['The full refund canceled the sale.','Both claims share a receipt ID.','Two settled receipts record separate jobs.'][unique.length];
    return {profit:s.profit+earned,reported:s.reported+reported,correct:s.correct+Number(accepted===unique.length),
      feedback:why+' Your ledger added '+money(reported)+'. The verified margin is '+money(earned)+'.'};
  }
  const paused=experiments(s.seed).find(c=>c.id===id);
  const nextProfit=s.profit-paused.lost,nextSpend=s.spend-paused.cost;
  const improved=nextProfit*s.spend>s.profit*nextSpend;
  return {paused:id,nextProfit,nextSpend,
    feedback:paused.label+' saved '+money(paused.cost)+' in spend and gave up '+money(paused.lost)+' in gross profit.',
    result:result(improved && s.correct===5,12*s.correct+(improved?40:0),
      'Reconciled '+s.correct+' of 5 cases. Actual gross profit per ad dollar moved from '+ratio(s.profit,s.spend)+' to '+ratio(nextProfit,nextSpend)+'.',
      'Use receipt IDs to verify each sale. Compare the margin lost per dollar saved against the blended return. Higher efficiency can come with less total profit.')};
});

// Booked revenue and cash are tracked separately. Collect each month's
// outstanding invoices exactly once in the following month.
const votes={
  office:{label:'Sign the office lease',capital:2800000,monthly:600000,sales:1500000},
  debt:{label:'Pay down debt',capital:1100000,monthly:-200000,sales:0},
  pilot:{label:'Approve a pop-up office',capital:700000,monthly:200000,sales:1100000},
};
const responses={
  steady:{label:'Keep terms',extra:0,fee:0,points:0,detail:'Collect outstanding invoices and keep the current sales plan.'},
  partner:{label:'Buy a referral block',extra:1000000,fee:220000,points:0,detail:'Spend $2,200 upfront to book another $10,000 this month on the same terms.'},
  early:{label:'Expedite collections',extra:0,fee:120000,points:30,detail:'Pay $1,200 upfront to collect another 30 percentage points of current sales this month.'},
};
function bookMonth(s,index,action){
  const v=votes[s.vote];
  const booked=s.base[index]+s.bump+v.sales+action.extra;
  const costs=1600000+v.monthly+booked*55/100;
  const outstanding=booked*Math.max(0,s.delayed-action.points)/100;
  const received=s.due+booked-outstanding;
  const cash=s.cash-action.fee+received-costs;
  return {due:outstanding,cash,sales:s.sales+booked,low:Math.min(s.low,s.cash-action.fee,cash),
    feedback:'Month '+(index+1)+' booked '+money(booked)+', collected '+money(received)+' and paid '+money(costs+action.fee)+'. '+money(outstanding)+' moves to next month.'};
}
const board=challenge(5,seed=>{
  const base=[5500000,3500000+(seed%8)*100000,4500000];
  const cash=4800000+(seed%5)*100000;
  return {cash,low:cash,base,delayed:40+(seed%5)*5,report:'',bump:0,vote:'',sales:0,due:1800000,
    target:base.reduce((a,b)=>a+b,0)+3100000,floor:1800000};
},s=>{
  const metrics=[metric('Cash',money(s.cash)),metric('Lowest cash',money(s.low)),metric('Sales',money(s.sales)),metric('Quarter goal',money(s.target)),metric('Next collections',money(s.due))];
  const evidence=['Keep cash above '+money(s.floor)+' after upfront commitments and at every month end. Meet the quarter sales goal.',
    'Direct costs consume 55% of sales. Monthly overhead starts at $16,000. Remaining invoices clear the next month.'];
  if(s.turn===0)return {title:'Break the tie',brief:'Two directors favor expansion. Two want debt relief. Time allows one review before the vote.',metrics,evidence,
    choices:[
      choice('pipeline','Confirm orders','Verify the downturn forecast. Calls secure $1,000 in additional orders every month.'),
      choice('aging','Audit receivables','Find the late payment rate. Outreach brings 5 percentage points of collections forward.'),
    ]};
  evidence.push(s.report==='pipeline'||s.turn>=3?'Base sales across the quarter run '+s.base.map(money).join(', ')+'.':'Sales fall in month two. Forecast range runs from $35,000 to $42,000 before new business.');
  evidence.push(s.report==='aging'||s.turn>=3?s.delayed+'% of this month’s sales move to next month.':'The original invoice delay ranges from 40% to 60% of sales.');
  evidence.push('Budgeted extra monthly sales before the office decision total '+money(s.bump)+'.');
  if(s.turn===1)return {title:'Amend the budget',brief:'Protect liquidity or increase the order book before committing to an office.',metrics,evidence,
    choices:[
      choice('deposits','Require deposits','Spend $1,800 now. Collect another 20 percentage points of each sale in the order month.'),
      choice('ads','Add a launch campaign','Spend $6,000 now for an extra $5,000 in monthly bookings.'),
      choice('hold','Preserve cash','Make no changes to bookings or payment timing.'),
    ]};
  if(s.turn===2)return {title:'Cast the deciding vote',brief:'The vote commits cash now and immediately closes month one.',metrics,evidence,
    choices:Object.entries(votes).map(([id,v])=>choice(id,v.label,
      'Pay '+money(v.capital)+' now. Add '+money(v.sales)+' sales monthly. Monthly overhead becomes '+money(1600000+v.monthly)+'.'))};
  const v=votes[s.vote],index=Math.min(2,s.turn-2);
  evidence.push(v.label+' · '+money(v.sales)+' in added sales each month and '+money(1600000+v.monthly)+' overhead.');
  return {title:index===1?'Month two · Sales soften':'Month three · Close the quarter',
    brief:'Expect '+money(s.base[index]+s.bump+v.sales)+' in new bookings this month before adjustments. Choose one response.',metrics,evidence,
    choices:Object.entries(responses).map(([id,a])=>choice(id,a.label,a.detail))};
},(s,id)=>{
  if(s.turn===0){
    return id==='pipeline'?{report:id,bump:100000,feedback:'Confirmed month two at '+money(s.base[1])+'. Order calls added $1,000 a month.'}:
      {report:id,delayed:s.delayed-5,feedback:'The audit found '+s.delayed+'% paid next month. Collections work reduced it to '+(s.delayed-5)+'%.'};
  }
  if(s.turn===1){
    const cash=s.cash-(id==='deposits'?180000:id==='ads'?600000:0);
    return {cash,low:Math.min(s.low,cash),delayed:s.delayed-(id==='deposits'?20:0),bump:s.bump+(id==='ads'?500000:0),
      feedback:'The amendment left '+money(cash-s.floor)+' above reserve for commitments before first collections.'};
  }
  if(s.turn===2){
    const cash=s.cash-votes[id].capital;
    const first=bookMonth({...s,vote:id,cash},0,responses.steady);
    return {...first,vote:id,feedback:'After the vote, cash stood at '+money(cash)+'. '+first.feedback};
  }
  const month=bookMonth(s,s.turn-2,responses[id]);
  if(s.turn===3)return month;
  const above=month.low>s.floor,met=month.sales>=s.target;
  return {...month,result:result(above&&met,(above?45:0)+(met?55:Math.round(40*month.sales/s.target)),
    'Booked '+money(month.sales)+' against '+money(s.target)+'. Cash reached a low of '+money(month.low)+' against a '+money(s.floor)+' floor.',
    'Model the cash trough at commitment and at each month end. A strong order book can still leave you unable to cover near-term payments.')};
});

// A serial queue rewards concrete remedies and fast ownership. The final
// decision uses evidence from a sixth incident to test prevention.
const incidents=[
  {title:'Duplicate charge',note:'The bank settled invoice 34 twice. Two payment references show the same $210 amount.',
    action:'reverse',label:'Reverse the duplicate',detail:'Return $210 against the second reference. Keep the original settlement.',team:'billing',hours:3,
    other:'Issue a future service credit',risk:'Offset $210 against the next order. Both settlements stay on the card.',
    cause:'The payment processor retried a completed charge.'},
  {title:'Missed appointment',note:'An updated arrival window never reached the route sheet. The client can still meet tomorrow.',
    action:'rebook',label:'Book a confirmed visit',detail:'Reserve an available slot and request an updated route sheet.',team:'dispatch',hours:4,
    other:'Ask the crew to call',risk:'Request a courtesy call. Leave the next slot open.',
    cause:'The arrival window changed after routes were printed.'},
  {title:'Changed estimate',note:'Invoice 47 includes a $150 add-on. The signed estimate excludes it and the client never authorized it.',
    action:'correct',label:'Correct the invoice',detail:'Remove the unapproved add-on and attach the signed estimate.',team:'billing',hours:2,
    other:'Send an itemized invoice',risk:'Explain each line while retaining the full amount.',
    cause:'The system included an optional line without a signed change.'},
  {title:'Incomplete installation',note:'The crew marked the job complete. The final inspection checklist and photos are missing.',
    action:'inspect',label:'Send a qualified inspector',detail:'Reopen the job and complete the missing inspection before closing.',team:'dispatch',hours:5,
    other:'Request a photo',risk:'Ask the client to photograph the site while the job stays closed.',
    cause:'The completion form accepted a blank inspection checklist.'},
  {title:'Missing confirmation',note:'A promised call about the completed refund never happened. The processor confirms the credit cleared.',
    action:'confirm',label:'Confirm the credit',detail:'Share the verified refund date and receipt through the agreed channel.',team:'care',hours:2,
    other:'Start another refund',risk:'Submit a second request to the payment processor.',
    cause:'A promised follow-up had no owner or due time.'},
];
const teams={billing:'Billing',dispatch:'Dispatch',care:'Customer care'};
const checkIn={billing:'Verify the amount and the payment trail.',dispatch:'Verify the crew and the visit record.',care:'Confirm that the customer received a reply.'};
const fixes={
  billing:'Require unique payment references and approval evidence on every bill.',
  dispatch:'Verify route updates and require job completion evidence before closeout.',
  care:'Create a callback task with an owner and deadline for each promise.',
};
function currentCase(s){return incidents[(Math.floor(s.turn/2)+s.offset)%incidents.length];}
const rescue=challenge(11,seed=>({
  offset:seed%5,repeat:((seed*3)+1)%5,clock:12+seed%6,resolved:0,remedy:'',late:0,
}),s=>{
  const metrics=[metric('Hours elapsed',s.clock+' / 48'),metric('Resolved on time',s.resolved+' / 5'),metric('Late closures',s.late)];
  if(s.turn>=10){
    const recurring=incidents[s.repeat];
    return {title:'Prevent the next complaint',brief:'A sixth file has the same warning sign. Choose the control to install before releasing it.',
      metrics,evidence:[recurring.cause,'You have time for one preventive control.'],
      choices:Object.entries(fixes).map(([id,detail])=>choice(id,teams[id]+' control',detail))};
  }
  const incident=currentCase(s);
  const evidence=[incident.note,'All five cases started together. Actions consume shared desk time. Finish four remedies and check-ins by hour 48.',
    'Billing verifies invoices and payments. Dispatch confirms appointments and inspections. Customer care owns promised callbacks.'];
  if(s.turn%2===0){
    const remedy=choice(incident.action,incident.label,incident.detail+' Allow '+incident.hours+' hours.');
    const alternate=choice('alternative',incident.other,incident.risk+' Allow two hours.');
    return {title:incident.title,brief:'Choose a remedy supported by the file.',metrics,evidence,
      choices:rotate([remedy,alternate,choice('coupon','Send a courtesy coupon','Offer a discount on a future order. Allow one hour.')],s.turn+s.seed)};
  }
  return {title:incident.title+' · Follow-up',brief:'Assign the check-in. The right team takes two hours. A transfer takes another eight hours.',
    metrics,evidence,choices:Object.entries(teams).map(([id,label])=>choice(id,label,checkIn[id]))};
},(s,id)=>{
  if(s.turn===10){
    const safe=incidents[s.repeat].team===id;
    return {feedback:safe?'The control caught the next fault before release.':'The problem recurred. '+incidents[s.repeat].cause,
      result:result(safe&&s.resolved>=4,12*s.resolved+(safe?40:0),
        s.resolved+' of five cases closed on time. '+(safe?'The preventive control worked.':'A repeat slipped through.'),
        'Pair each remedy with a team that can verify it. Fix the process that allowed the original complaint.')};
  }
  const c=currentCase(s);
  if(s.turn%2===0){
    const hours=id===c.action?c.hours:id==='alternative'?2:1;
    return {clock:s.clock+hours,remedy:id,feedback:'Spent '+hours+' hours on the remedy. The receiving team will verify whether it resolved the issue.'};
  }
  const direct=c.team===id,clock=s.clock+(direct?2:10),fixed=c.action===s.remedy;
  const reason=fixed?(clock<=48?'Resolved on time.':'Resolved after the deadline.'):'Still open. The file called for “'+c.label+'”.';
  return {clock,resolved:s.resolved+Number(fixed&&clock<=48),late:s.late+Number(fixed&&clock>48),remedy:'',
    feedback:(direct?'Verified by ':'Transferred to ')+teams[c.team]+' at hour '+clock+'. '+reason};
});

// Five document deadlines, then competing purchase terms. Future proceeds
// are disclosed separately so they cannot satisfy today's liquidity goal.
const requests=[
  ['Prove earnings','Reconcile bank deposits to booked sales.','Support each owner add-back with a receipt.'],
  ['Verify future sales','Match deposits to signed work orders.','Document assignment consent on recurring contracts.'],
  ['Transfer operations','Confirm the staff roster and accrued leave.','Name a backup for every relationship you own.'],
  ['Clear obligations','Verify operating permits through the transfer date.','Provide completed inspection records for open work.'],
  ['Plan the handoff','Write instructions for billing and collections.','Schedule introductions to each key customer.'],
];
const terms=[
  {id:'cash',label:'Cash buyer',cash:54100000,later:0,days:28,detail:'All consideration arrives at closing.'},
  {id:'earnout',label:'Performance offer',cash:49000000,later:19000000,days:8,detail:'Another $190,000 depends on next year’s revenue.'},
  {id:'note',label:'Seller financing',cash:52500000,later:4500000,days:12,detail:'A $45,000 buyer note matures in two years.'},
];
const exit=challenge(6,seed=>({
  payoffs:1800000+(seed%6)*100000,fees:500000,cleared:0,prep:0,training:0,missing:[],
  urgent:seed%5,
}),s=>{
  const deductions=s.payoffs+s.fees+s.prep;
  const metrics=[metric('Requests cleared',s.cleared+' / 10'),metric('Closing deductions',money(deductions)),metric('Extra handoff',s.training+' days')];
  const evidence=['Debt payoff is '+money(s.payoffs)+'. Fees are '+money(s.fees)+' and specialist costs so far are '+money(s.prep)+'.',
    'Clear all ten requests in five days. Keep $500,000 at closing and limit transition work to 60 days.'];
  if(s.turn<5){
    const [name,a,b]=requests[s.turn];
    const urgent=s.turn===s.urgent;
    return {title:'Day '+(s.turn+1)+' · '+name,brief:'The buyer wants two items today. Choose how to prepare the file.',metrics,
      evidence:[a,b,...evidence,
        'The cash buyer offers $541,000 with 28 base handoff days. Deduct every review fee and add training time to the offer.',
        urgent?'A specialist has a cancellation today and offers a $2,000 discount.':'Specialist availability is limited to today’s two requests.'],
      choices:[
        choice('prepare','Lead the review','Clear both requests yourself. Add nine days to teach the process after closing.'),
        choice('specialist','Bring a specialist','Clear both and record training for '+money(urgent?300000:500000)+'. Add one handoff day.'),
        choice('brief','Submit a one-page summary','Answer only the first question today. Add two handoff days. One missing item can be cured at closing.'),
      ]};
  }
  if(s.missing.length)evidence.push('Outstanding items · '+s.missing.join(' '));
  if(s.missing.length===1)evidence.push('A final review can cure the missing answer at closing for $8,000 and four extra days.');
  if(s.missing.length>1)evidence.push('The final reviewer can cure only one missing item. Buyers will withdraw.');
  if(s.result)metrics.push(metric('Net at close',money(s.net)),metric('Transition',s.transition+' days'));
  return {title:'Day five · Choose an offer',brief:'Evaluate the cash that will clear today and the time you will still owe.',metrics,evidence,
    choices:terms.map(o=>choice(o.id,o.label,money(o.cash)+' upfront, '+o.days+' base handoff days. '+o.detail))};
},(s,id)=>{
  if(s.turn<5){
    const fee=id==='specialist'?(s.turn===s.urgent?300000:500000):0;
    const days=id==='specialist'?1:id==='prepare'?9:2;
    const count=id==='brief'?1:2;
    return {cleared:s.cleared+count,training:s.training+days,prep:s.prep+fee,
      missing:id==='brief'?[...s.missing,requests[s.turn][2]]:s.missing,
      feedback:'Cleared '+count+' of two requests. Added '+money(fee)+' to closing costs and '+days+' '+(days===1?'day':'days')+' to transition work.'};
  }
  const o=terms.find(t=>t.id===id);
  const cure=s.missing.length===1,cleared=s.cleared+Number(cure);
  const net=cleared===10?o.cash-s.payoffs-s.fees-s.prep-(cure?800000:0):0;
  const transition=cleared===10?o.days+s.training+(cure?4:0):0;
  const won=cleared===10&&net>=50000000&&transition<=60;
  return {cleared,net,transition,missing:cure?[]:s.missing,prep:s.prep+(cure?800000:0),training:s.training+(cure?4:0),
    feedback:cleared===10?o.label+' paid '+money(o.cash)+' before deductions. '+money(o.later)+' in future consideration is excluded.':'The buyer withdrew with multiple unresolved items.',
    result:result(won,cleared*4+(net>=50000000?35:0)+(cleared===10&&transition<=60?25:0),
      cleared+' of ten requests cleared. Net closing cash was '+money(net)+' with '+transition+' days of transition work.',
      'Subtract loan payoffs and professional fees from the upfront payment. Price the post-sale training obligation separately from future buyer payments.')};
});

export const management={hire,clicks,board,rescue,exit};
