// Fictional short cases. Cash amounts are integer cents. The caller stores
// the private state, including the seeded facts, and exposes only view().
const money = cents => (cents < 0 ? '−' : '') + '$' +
  (Math.abs(cents) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });
const percent = (a,b) => b ? (100*a/b).toFixed(1)+'%' : '—';
const metric = (label,value) => ({label,value:String(value)});
const option = (id,label,detail) => ({id,label,detail});
function draw(seed) {
  let x = seed >>> 0;
  return n => {
    x = (Math.imul(1664525,x)+1013904223) >>> 0;
    return Math.floor(x / 4294967296 * n);
  };
}
function game(total,setup,scene,resolve,report,complete = s=>s.turn===total) {
  const start = seed => ({turn:0,feedback:'',...setup(draw(seed))});
  function view(s) {
    const done=complete(s);
    const frame=done ? report(s) : scene(s);
    const {points,won,summary,lesson,...visible}=frame;
    return {
      round:done?s.turn:s.turn+1,total,...visible,
      choices:done?[]:frame.choices,
      result:done ? {won,score:Math.max(0,Math.min(won?100:79,Math.round(points))),summary,lesson} : null,
    };
  }
  function step(state,id) {
    if(complete(state)||!scene(state).choices.some(c=>c.id===id)) throw new RangeError('Select an available decision.');
    return {...state,...resolve(state,id),turn:state.turn+1};
  }
  return {start,view,step};
}

// Two existing bookings each day plus a separate emergency slot. The two
// relief shifts are scarce and can only be assigned before calls arrive.
const days=['Monday','Tuesday','Wednesday','Thursday','Friday'];
const reservations = {
  keep:[1,0], 'release-one':[2,0], 'release-two':[3,0], 'cover-two':[2,1], 'cover-three':[3,1],
};
const freezeMetrics = s => [
  metric('Heating calls served',s.repaired+' / '+s.calls),metric('Bookings kept',s.kept+' / 10'),
  metric('Relief shifts left',s.shifts),metric('Relief cost',money((2-s.shifts)*18000)),
];
const freeze = game(5,
  roll => ({weather:[roll(2),1+roll(2),3,1+roll(2),roll(2)],calls:0,repaired:0,kept:0,shifts:2}),
  s=>{
    const demand=s.weather[s.turn];
    const range=['0–1',demand===2?'2':'1–2','3',demand===2?'2':'1–2','0–1'][s.turn];
    const forecast=['Cold air approaches','The cold front arrives a day early','Overnight low','Another cold morning','A thaw begins'][s.turn];
    return {
      title:days[s.turn]+' · '+forecast,
      brief:'Dispatch has two booked tune-ups and three slots today. Hold space for '+range+' urgent heating calls before confirming the route.',
      metrics:freezeMetrics(s),
      evidence:[
        'The five-day goal is to handle every urgent call and keep eight of ten tune-ups.',
        'A relief shift adds one slot for $180. You have two shifts for the entire week.',
        'Bookings released now move to next week. A partner handles any calls that exceed the reserved slots.',
      ],
      choices:Object.entries(reservations).filter(([, [,extra]])=>extra<=s.shifts).map(([id,[reserve,extra]])=>{
        const keep=3+extra-reserve;
        return option(id,'Reserve '+reserve+(reserve===1?' slot':' slots')+(extra?' with relief':''),
          'Keep '+keep+' of 2 bookings today.'+(extra?' Spend $180 and one relief shift.':''));
      }),
    };
  },
  (s,id)=>{
    const [slots,extra]=reservations[id], kept=3+extra-slots, calls=s.weather[s.turn];
    const repaired=Math.min(slots,calls);
    return {repaired:s.repaired+repaired,calls:s.calls+calls,kept:s.kept+kept,shifts:s.shifts-extra,
      feedback:days[s.turn]+' brought '+calls+' urgent calls. Your team handled '+repaired+' and kept '+kept+' tune-ups.'+
        (repaired<calls?' A partner took '+(calls-repaired)+' overflow calls.':slots>calls?' Reserved slots left unused today totaled '+(slots-calls)+'.':'')};
  },
  s=>({
    title:'Friday dispatch review',brief:'Check your service coverage alongside the bookings you protected.',
    metrics:freezeMetrics(s),evidence:['Partner referrals · '+(s.calls-s.repaired),'Tune-ups moved to next week · '+(10-s.kept)],
    won:s.calls===s.repaired&&s.kept>=8,points:60*s.repaired/s.calls+4*s.kept,
    summary:'Your team covered '+s.repaired+' of '+s.calls+' urgent calls and kept '+s.kept+' of ten booked visits.',
    lesson:s.calls>s.repaired?'Reserve for the top of the forecast on the coldest days. A relief shift can keep a scheduled customer on the route.':
      'Match relief shifts to the days with the most demand. An unused emergency slot still costs a booking when you release a tune-up.',
  }),
);

// Prices and gross margins are separate from pursuit costs. At least two
// contracts in each set allow the target margin under the rival bid.
const surveyCost=30000;
const bidMetrics = s=>[
  metric('Awards',s.awards+' / 3'),metric('At target',s.qualified),metric('Survey budget',money(2*surveyCost-s.fees)),
  metric('Gross profit',money(s.gross)),
];
const bids = game(6,
  roll=>{
    const risk=roll(3);
    const sites=['Riverside library','Depot warehouse','Orchard offices'].map((name,i)=>{
      const base=(24+roll(24))*100000;
      const restricted=i===risk;
      return {name,base,restricted,cost:base*(restricted?114+roll(3):100+roll(6))/100,
        rival:base*(134+roll(5))/100};
    });
    return {sites,fees:0,surveyed:false,awards:0,qualified:0,sales:0,gross:0};
  },
  s=>{
    const job=s.sites[Math.floor(s.turn/2)], qualify=s.turn%2===0;
    const low=job.restricted?114:100, high=job.restricted?116:105;
    const evidence=[
      (job.restricted?'Restricted delivery access':'Standard delivery access')+' · The buyer awards the lowest bid. Ties favor the incumbent.',
      (!qualify&&s.surveyed?'Surveyed direct cost · '+money(job.cost):
        'Estimated direct cost · '+money(job.base*low/100)+' to '+money(job.base*high/100)),
      'Recent competing bids on similar sites ranged from '+money(job.base*134/100)+' to '+money(job.base*138/100)+'.',
    ];
    const choices=[];
    if(qualify){
      choices.push(option('skip','Use the estimate','Save the survey fee. Price from the full cost range.'));
      if(s.fees+surveyCost<=2*surveyCost)
        choices.push(option('survey','Buy a $300 survey','Confirm the direct cost and unlock a price based on that figure.'));
    }else{
      for(const [id,name,rate] of [['lean','Lean',119],['standard','Standard',130],['buffer','Buffered',133]]){
        const price=job.base*rate/100;
        choices.push(option(id,name+' · '+money(price),'A 20% gross margin allows direct costs up to '+money(price*80/100)+'.'));
      }
      if(s.surveyed){
        const quote=job.cost*125/100;
        choices.push(option('quote','Survey price · '+money(quote),'Divide cost by 0.80 to earn exactly 20% if awarded.'));
      }
      choices.push(option('pass','Pass on this site','Keep survey expenses already incurred. Take no contract risk.'));
    }
    return {title:job.name+' · '+(qualify?'Scope review':'Submit a bid'),
      brief:qualify?'Win at least two of three contracts with a gross margin of 20% or more on every award. You can survey two sites.':
        'The bid must beat a sealed competing price. Gross margin equals price less direct costs, divided by price.',
      metrics:bidMetrics(s),evidence,choices};
  },
  (s,id)=>{
    const job=s.sites[Math.floor(s.turn/2)];
    if(id==='skip'||id==='survey'){
      const surveyed=id==='survey';
      return {surveyed,fees:s.fees+(surveyed?surveyCost:0),
        feedback:surveyed?'The survey confirmed '+money(job.cost)+' in direct costs. The $300 fee counts as a pursuit expense.':
          'The direct cost remains uncertain. Check the high end before you bid.'};
    }
    const price={lean:job.base*119/100,standard:job.base*130/100,buffer:job.base*133/100,quote:job.cost*125/100,pass:0}[id];
    const award=price>0&&price<job.rival;
    const gross=award?price-job.cost:0;
    const qualified=award&&gross*5>=price;
    const note=award?'Your '+money(price)+' bid won. Direct cost was '+money(job.cost)+', giving a '+percent(gross,price)+' gross margin.':
      price?'Your '+money(price)+' bid lost.':'You passed on this site.';
    return {surveyed:false,awards:s.awards+Number(award),qualified:s.qualified+Number(qualified),
      sales:s.sales+(award?price:0),gross:s.gross+gross,
      feedback:job.name+' · '+note+' The competing price was '+money(job.rival)+'.'};
  },
  s=>({
    title:'Contract review',brief:'Check the margin of every award before counting the income.',
    metrics:bidMetrics(s),evidence:['Awarded revenue · '+money(s.sales),'Profit after survey fees · '+money(s.gross-s.fees)],
    won:s.qualified>=2&&s.awards===s.qualified,points:50*s.qualified-15*(s.awards-s.qualified),
    summary:s.qualified+' of '+s.awards+' awards met the gross margin target. Survey expenses came to '+money(s.fees)+'.',
    lesson:s.awards>s.qualified?'A 20% markup on cost yields only a 16.7% gross margin. Divide costs by 0.8 to set a 20% margin floor.':
      'Compare your cost-based floor with credible market prices. Passing on a contract can protect target margin and survey funds.',
  }),
);

// Each week has two desk or crew slots and a single inspection appointment.
// A new stage can only start the week after the preceding stage.
const sites=['Cedar','Lake','Park','Valley'];
const phaseLabels={new:'Unfiled',correct:'Drawing returned',review:'In review',approved:'Approved',built:'Awaiting inspection',passed:'Passed'};
const week = s=>Math.floor(s.turn/2)+1;
const permitsMetrics = s=>[
  metric('Inspections passed',s.jobs.filter(j=>j.phase==='passed').length+' / 4'),
  metric('Slots left',12-s.turn),
];
const permitStatus = s=>s.jobs.map((j,i)=>sites[i]+' · '+phaseLabels[j.phase]+
  (j.phase==='built'?' · inspect from week '+(j.week+1):''));
const permits = game(12,
  roll=>({
    returned:roll(4),
    revision:['site dimensions','the property line','the north arrow','a plan reference'][roll(4)],
    jobs:sites.map(()=>({phase:'new',week:0})),
  }),
  s=>{
    const w=week(s),choices=[];
    if(s.jobs[0].phase==='new') choices.push(option('north','File North permits','Submit Cedar and Lake together for review.'));
    if(s.jobs[2].phase==='new') choices.push(option('south','File South permits','Submit Park and Valley together for review.'));
    if(s.jobs[s.returned].phase==='correct')
      choices.push(option('correct','Correct '+sites[s.returned]+' drawing','Add '+s.revision+' for next week’s review.'));
    const available=!s.jobs.some(j=>j.phase==='passed'&&j.week===w);
    s.jobs.forEach((job,i)=>{
      if(job.phase==='approved')choices.push(option('build-'+i,'Send crew to '+sites[i],'Prepare the approved site for inspection next week.'));
      if(job.phase==='built'&&job.week<w&&available)choices.push(option('inspect-'+i,'Inspect '+sites[i],'Use this week’s only inspector appointment.'));
    });
    choices.push(option('wait','Hold this slot','Leave this slot open. Reviews advance only when the week ends.'));
    return {title:'Week '+w+' · '+(s.turn%2?'Second slot':'First slot'),
      brief:'Finish all four inspections in six weeks. Each filing, correction, build or inspection uses a slot. This practice city has two slots per week.',
      metrics:permitsMetrics(s),choices,
      evidence:[...permitStatus(s),'A filing takes one week. Only approved work can begin. Inspections start the week after a build.',
        available?'One inspection slot remains this week.':'The next inspection appointment is next week.']};
  },
  (s,id)=>{
    const w=week(s),jobs=s.jobs.map(j=>({...j}));
    let feedback='';
    if(id==='north'||id==='south'){
      const i=id==='north'?0:2;
      jobs[i]={phase:'review',week:w};
      jobs[i+1]={phase:'review',week:w};
      feedback=sites[i]+' and '+sites[i+1]+' entered review.';
    }else if(id==='correct'){
      jobs[s.returned]={phase:'review',week:w,revised:true};
      feedback='Revised '+sites[s.returned]+' drawing filed.';
    }else if(id==='wait'){
      feedback='You left this slot open.';
    }else{
      const [action,index]=id.split('-'),built=action==='build';
      jobs[index]={phase:built?'built':'passed',week:w};
      feedback=sites[index]+(built?' will be ready for inspection next week.':' passed inspection.');
    }
    if(s.turn%2===1&&w<6)jobs.forEach((job,i)=>{
      if(job.phase!=='review')return;
      const rejected=i===s.returned&&!job.revised;
      jobs[i]={phase:rejected?'correct':'approved',week:w+1};
      feedback+=' '+sites[i]+(rejected?' needs a revised drawing.':' approved for week '+(w+1)+'.');
    });
    return {jobs,feedback};
  },
  s=>{
    const passed=s.jobs.filter(j=>j.phase==='passed').length;
    return {title:'Six-week permit review',brief:'Each inspection closes one approved remodel.',
      metrics:permitsMetrics(s),evidence:permitStatus(s),won:passed===4,points:25*passed,
      summary:passed+' of four remodels passed inspection by the deadline. All starts required approval.',
      lesson:'File both batches early. Have the first approved site ready by week three to keep the four remaining inspection appointments productive.'};
  },
  s=>s.turn===12||s.jobs.every(j=>j.phase==='passed'),
);

// The depot truck leaves after the morning cutoff. Unused parts return at
// night, but the truck cannot move them between depots on the same route.
const unitCost=12000,rushFee=9500;
const stockMetrics = s=>[
  metric('On hand',s.stock),metric('On-time orders',s.filled+' / 20'),
  metric('Rush charges',money(s.rushFees)),metric('Due tomorrow',s.arriving),
];
const shelf = game(8,
  roll=>{
    const initial=6+roll(3);
    return {initial,stock:initial,filled:0,bought:0,arriving:0,rushFees:0,north:days.slice(0,4).map(()=>1+roll(4))};
  },
  s=>{
    const day=Math.floor(s.turn/2), allocation=s.turn%2===1, north=s.north[day];
    const choices=[];
    if(allocation){
      const load=Math.min(5,s.stock);
      for(let i=0;i<=load;i++){
        choices.push(option('north-'+i,'North '+i+' · South '+(load-i),
          'Load '+load+' on the truck and keep '+(s.stock-load)+' at the warehouse.'));
      }
    }else{
      choices.push(option('skip','Use stock on hand','No delivery or freight charges.'));
      if(day<3){
        choices.push(option('four','Order four · $480','Standard delivery tomorrow before the truck leaves.'));
        choices.push(option('eight','Order eight · $960','One larger batch delivered tomorrow morning.'));
      }
      choices.push(option('rush','Rush two · $335','Add two parts today for $240 plus a $95 courier fee.'));
    }
    return {title:days[day]+(allocation?' · Load the depot truck':' · Supplier cutoff'),
      brief:allocation?'North needs '+north+' parts and South needs '+(5-north)+' today. The truck makes one delivery to each depot.':
        'Five repairs are due each day for four days. Fill at least 19 on time and finish with less than $500 of spare stock.',
      metrics:stockMetrics(s),choices,evidence:[
        'Each repair uses one $120 part. Demand for the remaining days totals '+((4-day)*5)+' parts including today.',
        'Unused stock returns tonight. An order missed today stays late even if the part arrives tomorrow.',
        day===3?'Final service day. Standard deliveries would arrive after the last job.':
          'Standard orders arrive the next morning. A rush order is the only way to add stock today.',
      ]};
  },
  (s,id)=>{
    if(s.turn%2===0){
      const count={skip:0,four:4,eight:8,rush:2}[id],rush=id==='rush';
      return {stock:s.stock+(rush?count:0),bought:s.bought+count,arriving:rush?0:count,rushFees:s.rushFees+(rush?rushFee:0),
        feedback:rush?'Two parts arrived by courier for $335 including freight.':count?count+' parts will arrive tomorrow. You committed '+money(count*unitCost)+'.':
          'You skipped the supplier order. The depot truck can use only the current stock.'};
    }
    const day=Math.floor(s.turn/2),north=s.north[day],toNorth=Number(id.split('-')[1]),toSouth=Math.min(5,s.stock)-toNorth;
    const servedNorth=Math.min(north,toNorth),servedSouth=Math.min(5-north,toSouth);
    const served=servedNorth+servedSouth;
    return {filled:s.filled+served,stock:s.stock-served+s.arriving,arriving:0,
      feedback:'North filled '+servedNorth+' of '+north+' and South filled '+servedSouth+' of '+(5-north)+'.'+
        (served<5?' Late orders today · '+(5-served)+'.':' All five repairs finished on time.')+
        (s.arriving?' The morning delivery added '+s.arriving+' parts.':'')};
  },
  s=>({
    title:'Stock reconciliation',brief:'Count both service quality and the capital tied up in spare parts.',
    metrics:stockMetrics(s),evidence:['Spare inventory · '+money(s.stock*unitCost),'Purchases including courier fees · '+money(s.bought*unitCost+s.rushFees)],
    won:s.filled>=19&&s.stock*unitCost<50000,points:5*s.filled-2*s.stock-3*s.rushFees/rushFee,
    summary:s.filled+' orders arrived on time. '+money(s.stock*unitCost)+' of parts remained on the shelf.',
    lesson:s.filled<19?'Subtract today’s jobs from available stock before ordering for tomorrow. A rush order only helps if it reaches the right depot.':
      'Order against remaining demand. Four spare parts cost $480, so a fifth leftover part breaks the inventory target.',
  }),
);

// A different cohort accepts each offer. All visits consume capacity, even
// if delivery has to be outsourced at the emergency rate after the last sale.
const plans=[
  {id:'basic',name:'Essentials',visits:1,price:16900},
  {id:'plus',name:'Twice a year',visits:2,price:27900},
  {id:'discount',name:'Loyalty discount',visits:2,price:13900},
  {id:'premium',name:'Priority scheduling',visits:2,price:36900},
];
const renewalMetrics=s=>[
  metric('Members kept',s.members+' / 100'),metric('Visits promised',s.visits+' / 144'),
  metric('Plan revenue',money(s.sales)),metric('Season margin',money(s.margin)),
];
const excess=visits=>Math.max(0,visits-144);
function offer(s,p) {
  const cohort=s.groups[s.turn];
  const members=cohort[p.id],visits=members*p.visits,sales=members*p.price;
  const extra=excess(s.visits+visits)-excess(s.visits);
  const delta=sales-visits*cohort.cost-extra*7000;
  return {members,visits,sales,delta,extra};
}
const renewals = game(5,
  roll=>({
    groups:['North route','Lake district','Central route','West district','Valley route'].map(name=>({
      name,cost:(85+roll(14))*100,basic:14+roll(2),plus:17+roll(2),discount:20,premium:10+roll(4),
    })),
    members:0,visits:0,sales:0,margin:-240000,
  }),
  s=>{
    const cohort=s.groups[s.turn];
    return {title:cohort.name+' · 20 households',
      brief:'Choose one annual offer for this group. Keep 80 of 100 members, cover every visit with your 144 in-house slots and finish above break-even.',
      metrics:renewalMetrics(s),evidence:[
        'Your renewal survey gives firm acceptances at each price. Each group can accept only one offer.',
        'This route costs '+money(cohort.cost)+' per visit. Season margin already includes $2,400 of fixed costs.',
        'Visits beyond 144 cost an extra $70 each for outside help and miss the in-house service target.',
        'After this group, '+(4-s.turn)*20+' households remain to renew.',
      ],
      choices:plans.map(p=>{
        const o=offer(s,p);
        return option(p.id,p.name+' · '+money(p.price)+' per year',
          o.members+' renewals × '+p.visits+(p.visits===1?' visit':' visits')+' use '+o.visits+' slots. Total promised would reach '+(s.visits+o.visits)+'.');
      })};
  },
  (s,id)=>{
    const chosen=plans.find(p=>p.id===id);
    const o=offer(s,chosen);
    return {members:s.members+o.members,visits:s.visits+o.visits,sales:s.sales+o.sales,margin:s.margin+o.delta,
      feedback:o.members+' households renewed for '+money(o.sales)+' in total. '+o.visits+' visits changed season margin by '+money(o.delta)+'.'+
        (o.extra?' Outside coverage added '+money(o.extra*7000)+' to costs.':'')};
  },
  s=>({
    title:'Annual plan review',brief:'Compare recurring revenue with the time and expense required to deliver it.',
    metrics:renewalMetrics(s),evidence:['Outside visits · '+excess(s.visits),'Service margin rate · '+percent(s.margin,s.sales)],
    won:s.members>=80&&s.visits<=144&&s.margin>0,
    points:40*Math.min(s.members/80,1)+30*Math.min(144/s.visits,1)+30*Math.min(1,Math.max(0,s.margin)/300000),
    summary:s.members+' memberships require '+s.visits+' visits. Projected season margin is '+money(s.margin)+'.',
    lesson:s.visits>144?'Cap high-frequency offers before payroll is committed. Preserve some one-visit plans to leave room on the calendar.':
      s.members<80?'Use lower prices selectively where the extra members fit your available route capacity.':
        'Check the contribution per visit after labor and travel. A negative contribution on a discount has to be covered by other plans.',
  }),
);

export const services={freeze,bids,permits,shelf,renewals};
