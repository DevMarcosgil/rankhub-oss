// A fictional dispatch desk. Time is in whole crew hours including travel.
// All money is integer US cents. Purchased kits and consumed kits are separate
// so a restock ties up cash without turning unused inventory into job expense.
const rounds = 8;
const rate = 4400;
const lateCredit = 7500;
const partnerPrice = 52000;
const rushFreight = 6200;
const reserveGain = 60000;
const usd = new Intl.NumberFormat('en-US',{style:'currency',currency:'USD'});
const money = cents => usd.format(cents/100);
const sum = list => list.reduce((a,b)=>a+b,0);
const row = (label,value,hint) => hint ? {label,value,hint} : {label,value};
const option = (id,label,detail,disabled) => disabled ? {id,label,detail,disabled} : {id,label,detail};
const booked = s => s.done.filter(i=>i<6).length;
const open = s => [0,1,2,3,4,5].filter(i=>!s.done.includes(i));
const spent = s => sum(Object.values(s.cost));
const contribution = s => s.billed - (spent(s)-s.cost.parts) - s.consumed*s.job.unit;
const percent = s => s.billed ? (100*contribution(s)/s.billed).toFixed(1)+'%' : 'No sales';
const kits = n => n+(n===1?' kit':' kits');
const hours = n => n+(n===1?' hour':' hours');
const target = s => s.job.opening+reserveGain;
const goal = s => 'Deliver all six bookings, at least five on time, with 25% contribution or better and '+money(target(s))+' in cleared cash for payroll.';

function makeWeek(seed){
  let x=seed;
  const draw=(a,b)=>{
    x=(Math.imul(x,1664525)+1013904223)>>>0;
    return a+Math.floor((x/4294967296)*(b-a+1));
  };
  const stop=(name,time,qty,price)=>({name,time,qty,price});
  const price=()=>draw(605,680)*100;
  // The quote book and all travel times are fixed at the start of a case.
  const tuesday=6+Math.floor((seed+1)/2)%3;
  const wednesday=6+(seed+1)%3;
  return {
    opening:550000, priority:draw(315,375)*100, rental:draw(165,265)*100,
    unit:draw(148,176)*50, relief:draw(105,145)*100,
    stops:[
      stop('Orchard',3,2,price()),stop('Cove',tuesday-3,1,price()),
      stop('Birch',3,2,price()),stop('Lake',wednesday-3,2,price()),
      stop('East',4,3,price()),stop('Mill',draw(2,4),1,price()),
      stop('Cove annex',1,1,draw(210,260)*100),stop('Station',3,1,draw(275,375)*100),
    ],
  };
}

function start(seed){
  if(!Number.isInteger(seed)||seed<0||seed>0xffffffff) throw RangeError('Choose an unsigned 32-bit case number.');
  const job=makeWeek(seed);
  return {
    job,seed,step:0,van:'held',capacity:0,backup:'none',done:[],late:0,crewHours:0,outsourced:0,
    stock:8,held:3,ordered:0,inbound:0,delivery:'',rushed:0,consumed:0,
    cash:job.opening,billed:0,paid:0,
    cost:{service:0,rental:0,coverage:0,parts:0,freight:0,labor:0,partner:0,fees:0},
  };
}

// The quote on the screen is the same calculation posted at confirmation.
// A partner brings its own van, verified crew and stock. House routes cannot
// use East's three reserved kits for any other call, even for a single day.
function route(s,ids,{partner=false,recover=false,rent=false}={}){
  const stops=ids.map(i=>s.job.stops[i]);
  const time=partner?0:sum(stops.map(a=>a.time));
  const qty=partner?0:sum(stops.map(a=>a.qty));
  const released=ids.includes(4)?s.held:0;
  const available=s.stock-s.held+released;
  const shortage=Math.max(0,qty-available);
  const rushed=recover?shortage:0;
  const late=recover?ids.filter(i=>i<6).length:0;
  const net=sum(stops.map(a=>a.price))-late*lateCredit;
  const costs={
    labor:time*rate, rental:rent?s.job.rental:0, partner:partner?ids.length*partnerPrice:0,
    parts:rushed*s.job.unit, freight:rushed?rushFreight:0,
  };
  const outlay=sum(Object.values(costs));
  const names=stops.map(a=>a.name).join(' + ');
  const expense=outlay-costs.parts+qty*s.job.unit;
  return {ids,names,qty,time,released,shortage,rushed,late,net,costs,outlay,expense,partner};
}

function daily(s,id,label,ids,options={}){
  const q=route(s,ids,options);
  const cap=s.step===4?s.capacity:8;
  const blocked=!options.partner&&!cap?'No verified Wednesday lead.':
    q.time>cap?'Needs '+hours(q.time)+' with only '+hours(cap)+' available.':
    q.shortage>q.rushed?'Too few kits after honoring East’s reservation.':'';
  const terms=[
    options.partner?'Partner supplies crew, van and kits':hours(q.time)+' · '+kits(q.qty),
    q.costs.rental?'Rental '+money(q.costs.rental):'',
    q.rushed?'Same-day '+kits(q.rushed)+' plus $62 courier':'',
    q.late?money(q.late*lateCredit)+' credits included':'',
    money(q.net)+' billed · '+money(q.outlay)+' cash out · '+money(q.net-q.expense)+' route contribution',
  ];
  return {...option(id,label,terms.filter(Boolean).join('. ')+'.',blocked),run:q};
}

function allocation(s,ids){
  return ids.map(i=>{
    const stop=s.job.stops[i];
    return row(stop.name,hours(stop.time)+' · '+kits(stop.qty)+' · '+money(stop.price));
  });
}
function decision(s){
  const j=s.job;
  switch(s.step){
    case 0:
      return {
        heading:'Monday · A van on hold',
        prompt:'Six signed calls are due in pairs on Tuesday, Wednesday and Thursday. Your only van is out of service. A qualified shop must release it before dispatch. Start with '+money(j.opening)+' and add $600 by Friday for payroll.',
        lesson:'Price the whole outage. Standard service costs $155 plus a rental if you run Tuesday. Compare that total with priority service.',
        detail:[row('Tuesday rental quote',money(j.rental)),row('Lead availability','Off Wednesday'),row('Travel and labor','$44 per crew hour')],
        choices:[
          option('priority','Reserve priority service',money(j.priority)+' now. Documented release Tuesday morning.'),
          option('regular','Take the standard slot','$155 now. Release Wednesday. A cleared rental is available Tuesday for '+money(j.rental)+'.'),
          option('drive','Put the held van on the route','The maintenance hold is still active.','A documented shop release is required.'),
        ],
      };
    case 1:
      return {
        heading:'Monday · Cover the lead’s day off',
        prompt:'Wednesday needs '+hours(j.stops[2].time+j.stops[3].time)+' for Birch and Lake. The regular lead is away. A qualified substitute has a current credential but needs route orientation and supervisor sign-off. Another worker’s credential has expired.',
        lesson:'Check the credential, the skill and the available time separately. Training uses two of the substitute’s eight paid hours. Route labor is billed to the business at $44 per hour worked.',
        detail:allocation(s,[2,3]),
        choices:[
          option('train','Reserve supervised orientation','$88 for two hours. A supervisor confirms readiness before releasing six hours for calls.'),
          option('relief','Book a verified relief lead',money(j.relief)+' reservation premium. Eight hours available plus the usual hourly labor cost.'),
          option('hold','Keep Wednesday open','No booking fee. Use a verified partner at $520 per call or defer both stops.'),
          option('expired','Use the listed backup','A name remains on the roster.','The credential expired. Orientation cannot renew it.'),
        ],
      };
    case 2: {
      const quote=(count,freight)=>kits(count)+' · '+money(count*j.unit+freight)+' prepaid';
      return {
        heading:'Monday · Order against promises',
        prompt:'Eight kits sit on the shelf. Three belong to East’s Thursday booking. Tuesday needs three more, Wednesday needs four and Mill needs one on Thursday. An optional Tuesday call would use another kit.',
        lesson:'Eleven kits cover all six signed calls in house. Eight on hand leaves a three-kit minimum order. Check when they arrive. Buying extra uses cash before it earns a return.',
        detail:[row('Unit cost',money(j.unit)),row('Reserved for East','3 kits'),row('Wednesday shipping','$20 per order')],
        choices:[
          option('standard','Cover signed work',quote(3,2000)+'. Arrives Wednesday before dispatch.'),
          option('buffer','Buy one extra kit',quote(4,2000)+'. Arrives Wednesday before dispatch.'),
          option('economy','Use the freight waiver',quote(5,0)+'. Free shipping. Arrives Thursday before dispatch.'),
        ],
      };
    }
    case 3: {
      const rent=s.van==='regular';
      return {
        heading:'Tuesday · Take the neighbor’s call?',
        prompt:(rent?'The van is still on hold. Each route quote includes a cleared rental for '+money(j.rental)+'. ':'The shop released the van this morning. ')+
          'Orchard and Cove are due today. The annex offers a one-hour add-on. Travel counts toward today’s eight hours. Completing a signed call late costs a $75 customer credit.',
        lesson:'An optional sale can consume the last free kit needed for a signed job. Check how much stock will be available when four kits are needed on Wednesday.',
        detail:[...allocation(s,[0,1,6]),row('Inbound',kits(s.inbound)+' · '+s.delivery)],
        choices:[
          daily(s,'route','Serve Orchard and Cove',[0,1],{rent}),
          daily(s,'extra','Add the annex to that route',[0,1,6],{rent}),
          option('wait','Notify both customers of delays','Keep the van parked and move two calls to Friday. Both miss their promises.'),
        ],
      };
    }
    case 4:
      return {
        heading:'Wednesday · Two promises, one shift',
        prompt:'Both calls are due today. The shop has released the van. '+(s.capacity?
          'A supervisor confirmed '+hours(s.capacity)+' with your '+(s.backup==='train'?'oriented substitute.':'relief lead.'):
          'No in-house lead is cleared today.')+' An approved partner can take the pair with its own equipment and supplies.',
        lesson:'Do not count inventory still on a truck. Compare the partner premium with one late credit and any urgent delivery costs on Friday.',
        detail:[...allocation(s,[2,3]),row('Still inbound',s.inbound?kits(s.inbound)+' · '+s.delivery:'None')],
        choices:[
          daily(s,'pair','Run Birch and Lake in house',[2,3]),
          daily(s,'first','Serve Birch and notify Lake',[2]),
          daily(s,'partner','Assign both to the verified partner',[2,3],{partner:true}),
          option('defer','Move both calls to Friday','Notify both households. Two late credits will apply if completed.'),
        ],
      };
    case 5:
      return {
        heading:'Thursday · Release the reservation',
        prompt:'The regular lead is back for eight hours. East and Mill are due. All orders have arrived. East’s three protected kits can now be issued to its crew.',
        lesson:'Ready stock equals on-hand stock less active reservations. If Mill waits, Friday recovery requires a credit and could need a courier.',
        detail:[...allocation(s,[4,5]),row('Free for Mill',kits(s.stock-s.held))],
        choices:[
          daily(s,'both','Serve East and Mill',[4,5]),
          daily(s,'east','Serve East and reschedule Mill',[4]),
          daily(s,'cover','Send the partner to both',[4,5],{partner:true}),
        ],
      };
    case 6: {
      const backlog=open(s);
      const list=backlog.length?backlog:[7];
      return {
        heading:'Friday · '+(backlog.length?'Recover the open calls':'One more booking?'),
        prompt:backlog.length?
          'You have '+backlog.length+' overdue calls. Complete them with an eight-hour crew or an approved partner with parallel capacity. Each customer gets $75 off.':
          'All signed calls are complete. Station is offering a same-day job. You can buy any missing kit at the normal price with a $62 courier fee.',
        lesson:'House recovery buys only missing kits, plus one $62 courier charge if needed. The partner uses its own stock. A late delivery still counts as late, even after a credit.',
        detail:allocation(s,list),
        choices:backlog.length?[
          daily(s,'recover','Recover all in house',list,{recover:true}),
          daily(s,'outside','Use verified partner crews',list,{recover:true,partner:true}),
          option('rest','Keep the remaining work open','Confirm a later review. Open jobs cannot be billed this week.'),
        ]:[
          daily(s,'pickup','Accept Station',list,{recover:true}),
          option('rest','Keep the rest of the day free','Decline the extra call. Keep remaining stock for next week.'),
        ],
      };
    }
    case 7:
      return {
        heading:'Friday · Fund payroll',
        prompt:'Customers accepted '+money(s.billed)+' of invoices after credits. Choose one agreed payment schedule for this batch. All unpaid balances remain receivables for next week.',
        lesson:'Friday cash is opening cash less all cash costs plus cleared receipts. Contribution deducts consumed inventory at cost, including kits bought before Monday. Unused kits remain assets. Card fees reduce both cash and contribution.',
        detail:detail(s),
        choices:['transfer','card','terms'].map(id=>{
          const {paid,fee,terms,label}=settlement(s,id);
          return option(id,label,terms+' Friday cash '+money(s.cash+paid-fee)+' · '+money(s.billed-paid)+' still due.');
        }),
      };
    default: {
      const result=finish(s);
      return {heading:result.title,prompt:result.text,lesson:result.lessons[0],detail:detail(s),choices:[]};
    }
  }
}

function settlement(s,id){
  if(id==='card'){
    const fee=Math.round(s.billed*29/1000)+s.done.length*30;
    return {label:'Collect the full batch by card',paid:s.billed,fee,terms:'2.9% of batch plus $0.30 per invoice costs '+money(fee)+'.'};
  }
  const transfer=id==='transfer',percent=transfer?80:45;
  return {label:transfer?'Settle by bank transfer':'Allow extended terms',paid:Math.round(s.billed*percent/100),fee:0,
    terms:percent+'% clears today with no fee.'};
}

function detail(s){
  return [
    row('Cash paid out',money(spent(s))), row('Stock purchased',money(s.cost.parts)),
    row('Stock consumed',money(s.consumed*s.job.unit)),row('Contribution',money(contribution(s))+' · '+percent(s)),
    row('Van and rental',money(s.cost.service+s.cost.rental)),row('Coverage premium or training',money(s.cost.coverage)),
    row('Route labor',money(s.cost.labor)),row('Freight',money(s.cost.freight)),
    row('Partner charges',money(s.cost.partner)),row('Collection fees',money(s.cost.fees)),
    row('Hours on calls',String(s.crewHours)),row('Partner visits',String(s.outsourced)),
    row('Late credits',money(s.late*lateCredit)),row('Outstanding',money(s.billed-s.paid)),
  ];
}

function view(s){
  const page=decision(s);
  if(s.step>=3 && s.step<=6) page.detail.push(row('Kit cost',money(s.job.unit)),row('Route labor',money(rate)+' / hour'));
  return {
    ...page,round:Math.min(s.step+1,rounds),progress:Math.round(100*s.step/rounds),goal:goal(s),
    metrics:[
      row('Cash',money(s.cash),'Payroll target '+money(target(s))),
      row('Signed calls',booked(s)+' / 6',booked(s)-s.late+' delivered on time'),
      row('Stock',kits(s.stock),s.held+' reserved · '+(s.stock-s.held)+' free'),
      row('Billed',money(s.billed),money(s.paid)+' collected'),
    ],
    choices:page.choices.map(({run,...publicChoice})=>publicChoice),
  };
}

function pay(s,key,amount){
  s.cost[key]+=amount;
  s.cash-=amount;
}
function act(state,id){
  const page=decision(state);
  const choice=page.choices.find(c=>c.id===id);
  if(!choice||choice.disabled) throw RangeError(choice?.disabled||'Choose an available move for this shift.');
  const s=structuredClone(state);
  const j=s.job;
  let title=choice.label,text;
  if(s.step===0){
    s.van=id;
    const cost=id==='priority'?j.priority:15500;
    pay(s,'service',cost);
    text='Service costs '+money(cost)+'. Tuesday rental plus standard service would cost '+money(j.rental+15500)+' against '+money(j.priority)+' for priority.';
  }else if(s.step===1){
    s.backup=id;
    s.capacity=id==='train'?6:id==='relief'?8:0;
    pay(s,'coverage',id==='train'?8800:id==='relief'?j.relief:0);
    text='Coverage costs '+money(s.cost.coverage)+'. Wednesday has '+hours(s.capacity)+' available for '+hours(j.stops[2].time+j.stops[3].time)+' of calls.';
  }else if(s.step===2){
    s.ordered=s.inbound=id==='standard'?3:id==='buffer'?4:5;
    s.delivery=id==='economy'?'Thursday':'Wednesday';
    pay(s,'parts',s.ordered*j.unit);
    pay(s,'freight',id==='economy'?0:2000);
    text='Prepaid '+money(s.cost.parts+s.cost.freight)+' for delivery '+s.delivery+'. Only five unreserved kits are available Tuesday.';
  }else if(s.step===7){
    const {paid,fee}=settlement(s,id);
    s.paid=paid;
    s.cash+=paid;
    pay(s,'fees',fee);
    text=money(paid)+' cleared, '+money(fee)+' fees and '+money(s.billed-paid)+' still owed. Cash changed by '+money(s.cash-j.opening)+' this week.';
  }else{
    const q=choice.run;
    if(q){
      s.done.push(...q.ids);
      s.late+=q.late;
      s.crewHours+=q.time;
      s.outsourced+=q.partner?q.ids.length:0;
      s.rushed+=q.rushed;
      s.stock+=q.rushed-q.qty;
      s.consumed+=q.qty;
      s.held-=q.released;
      s.billed+=q.net;
      for(const [key,value] of Object.entries(q.costs))pay(s,key,value);
      title=q.names+' completed';
      text=money(q.net)+' billed less '+money(q.expense)+' in direct costs leaves '+money(q.net-q.expense)+' in route contribution. Cash paid out was '+money(q.outlay)+'.';
    }else{
      text=s.step===6&&!open(s).length?'The extra booking was declined. No extra cost or billing.':'No dispatch. Only completed work can be invoiced.';
    }
    const nextDay=s.step===3?'Wednesday':s.step===4?'Thursday':'';
    if(nextDay&&s.delivery===nextDay){
      text+=' '+kits(s.inbound)+' arrived before '+nextDay+' dispatch.';
      s.stock+=s.inbound;
      s.inbound=0;
    }
    if(s.step<6){
      const waiting=open(s).filter(i=>i<=(s.step-3)*2+1).length;
      if(waiting)text+=' Overdue calls awaiting Friday recovery · '+waiting+'.';
    }
  }
  s.step++;
  return {state:s,feedback:{title,text,lesson:page.lesson}};
}

function finish(s){
  const count=booked(s),timely=count-s.late;
  const liquid=s.cash>=target(s);
  const profitable=s.billed>0&&contribution(s)*4>=s.billed;
  const closed=s.step===rounds;
  const won=closed&&count===6&&timely>=5&&liquid&&profitable;
  const lessons=[];
  if(count<6)lessons.push('Review '+open(s).map(i=>s.job.stops[i].name).join(' and ')+'. Arrange a qualified return before including unfinished work in the collection forecast.');
  if(timely<5)lessons.push('Compare Wednesday hours and free kits with the signed jobs. Reserve backup capacity before accepting extra calls.');
  if(!profitable)lessons.push('Review partner costs, late credits and payment fees. Verify at least one quarter of net billing remains after all modeled costs.');
  if(!liquid)lessons.push('The payroll reserve needs '+money(target(s)-s.cash)+' more. Compare faster collection against fees and check whether prepaid stock can wait.');
  if(won)lessons.push('Replay with a different payment schedule. Check Friday cash and contribution separately.');
  lessons.push('These fictional prices exclude taxes and other overhead. A practice result cannot verify a real credential, vehicle or assignment.');
  const score=Math.floor(count*5+timely*5+(profitable?20:0)+(liquid?20:0));
  return {
    won,score,title:won?'Promises kept and payroll funded':closed?'Review the dispatch plan':'Week in progress',
    text:count+' of 6 commitments delivered, '+timely+' on time. '+money(contribution(s))+' contribution ('+percent(s)+'). Friday cash '+money(s.cash)+' with '+money(s.billed-s.paid)+' outstanding.',
    lessons,
  };
}

export const dispatch={
  id:'dispatch',title:'Dispatch week',subtitle:'Keep six appointments through a van outage, a missing lead and a stock shortage.',
  skill:'Crew capacity, fleet availability and inventory',unit:'Stage',rounds,start,view,act,finish,
};
