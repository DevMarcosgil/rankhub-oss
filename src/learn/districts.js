// Six fictional weekly maintenance routes. The panel counts completed jobs by
// our crew and two observed competitors. Other firms and untapped demand are
// outside this sample. Keep the prospect pipeline separate from that evidence.
const rounds = 8;
const targetCents = 200000;
const usd = new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
const money = cents => usd.format(cents/100);
const reviews = [4,7];
const territory = [
  // Two rows of three. The lower row is half a cell to the right.
  ['maple','Maple',['depot','grove']],
  ['depot','Depot',['maple','canal','grove','summit']],
  ['canal','Canal',['depot','summit','harbor']],
  ['grove','Grove',['maple','depot','summit']],
  ['summit','Summit',['depot','canal','grove','harbor']],
  ['harbor','Harbor',['canal','summit']],
];

function start(seed) {
  if (!Number.isInteger(seed) || seed<0 || seed>0xffffffff) throw new RangeError('Choose an unsigned 32-bit seed.');
  let r=seed;
  function roll(min,max) {
    r=(Math.imul(1664525,r)+1013904223)>>>0;
    return min+Math.floor(r*(max-min+1)/4294967296);
  }
  const districts=territory.map(([id,name,neighbors])=>{
    const home=id==='depot', outer=id==='harbor', known=['maple','depot','grove'].includes(id);
    // Rival moves are fixed for this case. A survey cannot change the data
    // simply by being requested later or by replaying a decision.
    const rivals=['Oak Works','Bay Service','Park Care'];
    const first=roll(0,2);
    const second=(first+roll(1,2))%3;
    const market=[0,1,2].map(period=>{
      const swap=period===2 || (period===1 && roll(0,1));
      const rival=roll(3,5)+(outer?2:0);
      return {
        leader:rivals[swap?second:first],rival,
        other:rivals[swap?first:second],runnerUp:roll(1,rival-1),
      };
    });
    return {
      id,name,neighbors:[...neighbors],known,market,
      jobs:home?5:0,coveredThrough:0,
      opening:outer?5:known?4:roll(3,4),
      entryCents:(outer?245:known?roll(125,160):roll(175,215))*100,
      priceCents:(home?50:outer?roll(80,94):known?roll(45,58):roll(60,74))*100,
    };
  });
  return {seed,week:0,crew:false,budgetCents:115000,spentCents:0,profitCents:0,districts,ledger:[]};
}

const slots = crew => crew?18:11;
const overhead = crew => crew?27000:18000;
const available = s => s.budgetCents-s.spentCents;
const marketAt = (d,week) => d.market[week>=7?2:week>=4?1:0];
const sum = (all,value) => all.reduce((n,d)=>n+value(d),0);
const reachable = (s,d) => s.districts.some(x=>x.jobs>0 && d.neighbors.includes(x.id));
const lapses = (d,week) => d.jobs>0 && d.coveredThrough<week && reviews.includes(week);
const billable = (d,week) => d.jobs-Number(lapses(d,week));
const pair = (label,value,hint) => ({label,value:String(value),...(hint?{hint}:{})});

// Preserve nulls for missing evidence so neither the map nor the summary
// describes a blind spot as an uncontested market.
function mapOf(s) {
  return s.districts.map(d=>{
    const tile={id:d.id,name:d.name,neighbors:[...d.neighbors],known:d.known,active:d.jobs>0};
    if(!d.known) return {...tile,ours:null,total:null,leader:null,rival:null,status:reachable(s,d)?'Scout':'Distant'};
    const {leader,rival,runnerUp}=marketAt(d,s.week);
    const ours=d.jobs;
    const status=!ours?'Measured':ours>rival?'Ahead':ours===rival?'Tied':'Behind';
    return {...tile,ours,rival,leader,total:ours+rival+runnerUp,status};
  });
}
function results(s) {
  const tiles=mapOf(s);
  return {
    tiles, visits:sum(s.districts,d=>d.jobs),
    qualified:tiles.filter(d=>d.active && d.ours>=3).length,
    ahead:tiles.filter(d=>d.status==='Ahead').length,
  };
}
function moves(s) {
  if(s.week===rounds) return [];
  const week=s.week+1;
  const free=slots(s.crew)-sum(s.districts,d=>billable(d,week));
  const quote=(kind,d,costCents,label,detail,delta=0,reason='')=>{
    const disabled=reason || (costCents>available(s)?'Exceeds the remaining campaign budget.':'');
    return {
      id:d?kind+'-'+d.id:kind,kind,costCents,label,detail,delta,
      ...(d?{district:d.id}:{}),...(disabled?{disabled}:{}),
    };
  };
  const choices=s.districts.map(d=>{
    if(!d.known) {
      const locked=!reachable(s,d);
      return quote('scout',d,4000,'Survey '+d.name,
        'Spend $40 on an authorized market sample and verify requests for service. No bookings yet.',0,
        locked?'First open a route in '+d.neighbors.map(id=>s.districts.find(x=>x.id===id).name).join(' or ')+'.':'');
    }
    const observed=marketAt(d,s.week);
    const evidence=observed.leader+' '+observed.rival+' · '+observed.other+' '+observed.runnerUp+' observed jobs. ';
    const unit=money(d.priceCents)+' per visit after direct costs.';
    const until=Math.min(rounds,week+2);
    if(!d.jobs) {
      return quote('open',d,d.entryCents,'Open '+d.name,
        evidence+'Spend '+money(d.entryCents)+' to serve '+d.opening+' weekly opt-in requests at '+unit+' Protected through week '+until+'.',
        d.opening,!reachable(s,d)?'An adjacent route is required.':
          d.opening>free?'Need '+d.opening+' slots. '+free+' available after renewals.':'');
    }

    // The normal forecast already deducts a lapse. Keep that booking first,
    // then add up to two consented referrals within the seven-visit route cap.
    const protectedVisit=Number(lapses(d,week));
    const added=Math.min(2,7-d.jobs,free-protectedVisit);
    const upcoming=reviews.some(w=>w>=week && w<=until && d.coveredThrough<w);
    const change=added ? (protectedVisit?'Save one renewal and add ':'Add ')+added+
      ' weekly opt-in '+(added===1?'visit':'visits')+' at '+unit :
      'Keep the current '+d.jobs+' bookings at '+unit;
    return quote('retain',d,9000,'Follow up in '+d.name,
      evidence+'$90. '+change+' Protect renewals through week '+until+'.',
      added+protectedVisit,added===0&&!upcoming?'No free visits or pending renewals in this window.':'');
  });
  if(!s.crew) choices.push(quote('crew',null,35000,'Add a qualified second crew',
    '$350 setup and $90 more overhead every week from now. Increase capacity from 11 to 18 weekly visits.'));
  choices.push(quote('serve',null,0,'Serve current bookings',
    'No campaign spend. Accept scheduled lapses and keep the remaining slots free.'));
  return choices;
}

function view(s) {
  const done=s.week===rounds;
  const {tiles,visits,qualified,ahead}=results(s);
  const week=done?rounds:s.week+1;
  const contribution=money(sum(s.ledger,r=>r.contributionCents));
  const overheadPaid=money(sum(s.ledger,r=>r.overheadCents));
  const risk=s.districts.filter(d=>!done && lapses(d,week)).map(d=>d.name);
  const lesson='The map counts the latest week’s jobs across three providers. Compare your count with the strongest rival. Only confirmed opt-ins and available appointments can expand a route.';
  const heading=done?'Route review':risk.length?'Which renewals will you protect?':
    ['Find a neighboring route','Weigh profit against reach','Check your crew limit','Read the new market sample',
     'Choose the next service area','Plan for renewals','Check rival activity','Finish the route plan'][s.week];
  const prompt=done?'Compare the final routes with your original expansion plan.':
    'Choose one action before this week’s visits. '+(risk.length?
      'One booking will lapse in each of these districts unless you follow up there now. '+risk.join(', ')+'. ':
      'Survey a connected district, open a measured route or follow up with customers who requested contact. ')+
    'Campaign funds are capped. Visit contributions cover weekly overhead and campaign costs.';
  return {
    round:week,progress:Math.round(100*s.week/rounds),heading,prompt,lesson,
    goal:'Finish week 8 with three routes of at least three weekly visits each, lead two observed districts outright and earn $2,000 after costs.',
    metrics:[
      pair('Campaign left',money(available(s)),'Fixed '+money(s.budgetCents)+' budget'),
      pair('Operating profit',money(s.profitCents),contribution+' contribution − '+overheadPaid+' overhead − '+money(s.spentCents)+' campaign spend'),
      pair('Weekly visits',visits+' / '+slots(s.crew),'Completed / crew capacity'),
      pair('Districts ahead',String(ahead),'Target 2 · three-provider sample'),
    ],
    detail:[
      pair('Routes with 3+ visits',qualified+' / 3 needed'),
      pair('Weekly overhead',money(overhead(s.crew))),
      pair('Market sample',s.week?'Week '+s.week:'Opening week'),
      pair('Customers','Up to 7 visits per district. Follow-up protects that route this week and the next two.'),
      pair('Renewals','In weeks 4 and 7 each unprotected route loses one booking. Rival activity updates after work.'),
    ],
    districts:tiles,
    // Project only the public choice fields. Never accept amounts or bookings
    // from the client when applying an action.
    choices:moves(s).map(({kind,costCents,delta,...option})=>option),
  };
}

function act(s,id) {
  const move=moves(s).find(m=>m.id===id);
  if(!move || move.disabled) throw new RangeError(move?.disabled || 'Choose an available action.');
  const week=s.week+1, crew=s.crew||move.kind==='crew';
  const lost=[];
  const districts=s.districts.map(d=>{
    const selected=d.id===move.district;
    const supported=selected && (move.kind==='open'||move.kind==='retain');
    const jobs=billable(d,week)+(selected?move.delta:0);
    if(lapses(d,week)&&!supported) lost.push(d.name);
    return {
      ...d,jobs,known:d.known||selected,
      coveredThrough:supported?Math.min(rounds,week+2):d.coveredThrough,
    };
  });
  const jobs=sum(districts,d=>d.jobs);
  const contributionCents=sum(districts,d=>d.jobs*d.priceCents);
  const overheadCents=overhead(crew), costCents=move.costCents;
  const netCents=contributionCents-overheadCents-costCents;
  const row={week,id,jobs,slots:slots(crew),contributionCents,overheadCents,costCents,netCents};
  const state={...s,districts,week,crew,spentCents:s.spentCents+costCents,
    profitCents:s.profitCents+netCents,ledger:[...s.ledger,row]};
  const event=[];
  if(move.kind==='scout') {
    const d=districts.find(d=>d.id===move.district);
    const rival=marketAt(d,week);
    event.push(d.name+' has '+d.opening+' opt-in requests. '+rival.leader+' leads with '+rival.rival+' jobs.');
  }
  if(lost.length) event.push('One weekly visit lapsed in '+(lost.length>1?'each of ':'')+lost.join(' and ')+'.');
  if(reviews.includes(week)) {
    const changes=[];
    for(const d of districts.filter(d=>d.known && d.jobs)) {
      const before=marketAt(d,week-1), now=marketAt(d,week);
      if(before.leader!==now.leader || before.rival!==now.rival)
        changes.push(d.name+' '+before.leader+' '+before.rival+' → '+now.leader+' '+now.rival);
    }
    event.push(changes.length?'Top rivals on active routes · '+changes.join(' · ')+'.':
      'The leading rivals and their job counts held steady on your routes.');
  }
  event.push(jobs+' visits contributed '+money(contributionCents)+' after direct costs. Overhead '+money(overheadCents)+
    ' and campaign spend '+money(costCents)+' left '+money(netCents)+' this week.');
  const lesson={
    scout:'A survey shows competitive activity and separately verified demand. Only an opened route earns visit income.',
    open:'Opening close to a working route saves travel. The neighboring area can now be surveyed.',
    retain:'Compare the contribution from visits added or retained with follow-up cost and the slots they use.',
    crew:'Additional capacity costs money even if the slots go unused. Count setup plus every week of added overhead.',
    serve:'Waiting saves campaign budget. It can also leave capacity idle or let renewals lapse.',
  }[move.kind];
  return {state,feedback:{title:move.label,text:event.join(' '),lesson}};
}

function finish(s) {
  const {qualified,ahead}=results(s);
  const won=s.week===rounds && qualified>=3 && ahead>=2 && s.profitCents>=targetCents;
  // 25 for route density, 25 for district leads, 40 for meeting
  // the profit target and up to 10 more for the next $1,000.
  const score=Math.floor(25*Math.min(1,qualified/3)+25*Math.min(1,ahead/2)+
    40*Math.max(0,Math.min(1,s.profitCents/targetCents))+10*Math.max(0,Math.min(1,(s.profitCents-targetCents)/100000)));
  const lessons=[
    qualified<3?'Build three routes of three or more visits each. Check the renewal calendar before opening another district.':
      'Keep backup capacity for renewals and travel before adding another route.',
    ahead<2?'A tie does not count. Try concentrating consenting referrals in two districts before funding a third.':
      'You lead in a sample of three providers. Verify coverage and missing firms before making any market-wide claim.',
    s.profitCents<targetCents?'Find another '+money(targetCents-s.profitCents)+' of contribution or cost savings. Check how long the second crew was idle.':
      'Reprice the plan for slower weeks, unfilled slots and any fixed costs missing from this exercise.',
  ];
  return {won,score,title:won?'A profitable network':s.week===rounds?'Review the expansion':'Routes in progress',
    text:qualified+' routes with at least three visits, '+ahead+' outright leads and '+money(s.profitCents)+
      ' profit after '+money(s.spentCents)+' of campaign spending and weekly overhead.', lessons};
}

export const districts={
  id:'districts',title:'Across town',unit:'Week',rounds,skill:'Territory expansion and route economics',
  subtitle:'Grow a weekly service route across six districts. Protect renewals and stay ahead of local rivals.',
  start,view,act,finish,
};
