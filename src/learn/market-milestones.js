// A practice track for one timeline. There is no permanent account score.
// Rewind and restore rebuild the same first-earned months from saved orders.
import { start, step, marketOverhead } from './market-engine.js';

const percentage=(count,total)=>Math.floor(count*100/total);
const count=(rows,match)=>rows.filter(match).length;
const cash=n=>n.toLocaleString('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});

function record(s,ledger){
  const {month,setup}=s;
  const realty=setup.vertical==='realty';
  const p=s.players[0], m=p.last;
  // A hire starts in the following month. The reserve already has to fund them.
  const working=month?p.staff-m.order.hire:0;
  const areas=count(s.areas,a=>a.sales[0]>Math.max(...a.sales.slice(1)));
  const quarter=m && m.profit>0 && p.cash>=0;
  const consistent=m && (realty?m.sales>0 && m.bookings>0:m.sales>=3 && !m.subcontracted);
  if(month){
    ledger.profit=quarter?ledger.profit+1:0;
    ledger.delivery=consistent?ledger.delivery+1:0;
    ledger.lead=areas?ledger.lead+1:0;
    if(m.search && m.order.seo)ledger.search++;
    ledger.window.push(m);
    if(ledger.window.length>6)ledger.window.shift();
  }
  const recent=ledger.window;
  const repeatMonths=count(recent,r=>realty?r.referrals>0:r.repeat+r.referrals>0);
  const reserve=3*marketOverhead(p.staff,p.vans);
  const healthy=[
    [p.profit>0,'Recover early losses and bring cumulative operating profit above zero.'],
    [p.cash>=reserve,'Build a cash reserve of '+cash(reserve)+' before adding fixed costs.'],
    [p.reputation>=65,'Try quality focus and protect capacity so fewer requests go unserved.'],
    [p.repeat+p.referrals>0,realty?'Close files and leave time for referrals to develop.':'Build a client base and keep space for repeat work.'],
  ];
  const resilient=healthy.every(([ok])=>ok);
  const handover=[
    [recent.length===6,'Play through month six for a full operating record.'],
    [count(recent,r=>r.profit>0)>=4 && recent.reduce((n,r)=>n+r.profit,0)>0,
      'Check the last six months for losses. Test pricing and fixed costs before expanding.'],
    [working>=2 && p.skill>=20,'Build a trained team of at least two, including the owner. Budget for their first month on payroll.'],
    [repeatMonths>=2 && recent.some(r=>r.search+r.paid+r.outreach>0),
      'Pair repeat or referral work in two months with bookings from search, ads or outreach.'],
    [resilient,'Meet all four resilience checks again in the same month as the other conditions.'],
  ];
  const rows=[];
  function add(id,title,detail,value,target,unit,next){
    const active=value>=target;
    if(active && month && !ledger.first.has(id))ledger.first.set(id,month);
    const first=ledger.first.get(id)??null;
    const earned=first!==null;
    const progress=earned?target:value;
    rows.push({id,title,detail,earned,active,month:first,progress,target,unit,
      percent:percentage(progress,target),next:earned?null:next});
  }
  function checks(id,title,detail,list){
    add(id,title,detail,count(list,([ok])=>ok),list.length,'checks',list.find(([ok])=>!ok)?.[1]);
  }
  add('launch',setup.player.staff===1?'Solo launch':'Open for business',
    'Bring in your first inquiry.',p.leads,1,'lead',
    'Choose a local area and reserve time for outreach alongside delivery.');
  if(realty){
    add('closing','First closing','Accept a file and collect its fee two months later.',
      Number(p.bookings>0)+Number(p.sales>0),2,'steps',p.bookings?
        'Carry overhead until the first closing. Keep pending fees out of the operating budget.':
        'Protect 40 hours for a file and allow $600 for its direct costs.');
  }else{
    add('delivery','First paid job','Complete a job and collect payment.',p.sales,1,'job',
      'Keep 12 hours for a visit and check your kits and vehicle capacity.');
  }
  add('search','Found through search','Book work from search in two different months with SEO hours invested.',
    ledger.search,2,'months','Keep investing SEO hours and leave room for bookings as visibility grows.');
  add('team','First payroll','Finish a month with two or more active people including the owner and no cash deficit.',
    p.cash>=0?working:0,2,'people',
    p.cash<0?'Recover the cash deficit before increasing payroll.':p.staff>working && month?
      'Finish the first month with your new hire and cover the higher overhead.':
      'Check the cost of a hire and the following month’s payroll against available cash.');
  add('skill','Skill development','Raise team skill to 20 through training.',
    p.skill,20,'skill points','Train a person for 16 hours and $250. Keep delivery time available.');
  add('profit','Profitable quarter','Finish three months in a row with positive monthly profit and no cash deficit.',
    ledger.profit,3,'months','Check revenue against expenses in the board report. Adjust one cost or price on replay.');
  if(realty){
    add('pipeline','Steady closings','Close at least one file and accept a new one each month for three months in a row.',
      ledger.delivery,3,'months','Stagger new bookings so the next fees arrive as you take on more files.');
  }else{
    add('route','Reliable routes','Complete at least three jobs a month for three months in a row without subcontracting.',
      ledger.delivery,3,'months','Match kits and vehicle slots to the staffed hours you can deliver.');
  }
  add('territory','Local leader','Lead an area outright by completed sales. Ties and pending bookings do not count.',
    areas,1,'area','Target an area where a few completed sales could put you ahead.');
  if(s.areas.length===1){
    add('reach','Defend the lead','Keep the outright lead in your area for three months in a row.',
      ledger.lead,3,'months','Watch the closest rival and test a small price adjustment against monthly profit.');
  }else{
    add('reach','Second market','Lead two areas outright in the same month.',
      areas,2,'areas','Compare broader coverage with a local push in a second area.');
  }
  add('loyalty',realty?'Referral network':'Returning customers',
    'Win '+(realty?'referral':'repeat or referral')+' bookings in three different months within six months.',
    repeatMonths,3,'months','Try quality focus after building a base of completed sales. Keep slots open for referrals.');
  checks('resilience','Resilient business',
    'Hold three months of fixed costs in cash with positive cumulative profit, reputation of 65 and a repeat or referral booking.',healthy);
  checks('handover','Sale preparation',
    'Practice a buyer review. Over six months, earn a net profit with four profitable months, repeat or referral work in two months and another acquisition channel. Have two working people, skill of 20 and current resilience. This simulation gives no valuation or guarantee of a sale.',handover);
  return rows;
}

// Only anonymous, indexed metrics go to the map. Copy the vectors so a chart
// can sort or transform its copy without affecting the saved campaign.
function frame(s){
  return {
    month:s.month,
    areas:s.areas.map(({sales,booked,visitors,activity})=>({
      sales:[...sales],booked:[...booked],visitors:[...visitors],activity,
    })),
    firms:s.players.map(({staff,seo,reputation,profit,cash,last})=>{
      const order=last?.order;
      return {staff,seo,reputation,profit,cash,ads:order?.ads??0,area:order?.area??null,
        focus:['local','coverage','quality'].includes(order?.focus)?order.focus:null};
    }),
  };
}

export function marketMilestones(state,history=[]){
  if(!state)return {earned:0,total:0,percent:0,items:[],next:null};
  const ledger={first:new Map(),profit:0,lead:0,delivery:0,search:0,window:[]};
  // Orders preserve facts the old summaries cannot prove, such as an outright
  // lead behind rounded shares or a referral booking. Replay at most 47 moves
  // with evidence omitted and use the authoritative state for the final one.
  const timeline=[];
  if(state.month>0){
    let replay=start({...state.setup,evidence:[]});
    timeline.push(frame(replay));
    for(let i=0;i<state.month-1;i++){
      replay=step(replay,history[i].order);
      record(replay,ledger);
      timeline.push(frame(replay));
    }
  }
  timeline.push(frame(state));
  const items=record(state,ledger);
  const earned=count(items,row=>row.earned);
  return {earned,total:items.length,percent:percentage(earned,items.length),
    items,next:items.find(row=>!row.earned)??null,timeline};
}
