// Pure monthly rehearsal. All scenario prices and percentages resolve to
// whole USD and whole people, hours or visits. No provider calls or live writes.
import { fail } from '../crm/store.js';

const levels=['gentle','even','tough'];
const goals=['profit','reach','resilience'];
const styles=['price','brand','expansion','balanced'];
const focuses=['local','coverage','quality'];
const sum=(xs,f=x=>x)=>xs.reduce((n,x)=>n+f(x),0);
const clamp=(n,lo,hi)=>Math.min(hi,Math.max(n,lo));
const dollars=new Intl.NumberFormat('en-US',{style:'currency',currency:'USD',maximumFractionDigits:0});
const cash=n=>dollars.format(n);
const realty=s=>s.setup.vertical==='realty';
const fixed=(staff,vans)=>2000+3600*(staff-1)+180*vans;
export { fixed as marketOverhead };
export const marketSigningCost=600;
function check(ok,message){ if(!ok) fail(400,message); }
function integer(n,min,max,label){
  check(Number.isSafeInteger(n)&&n>=min&&n<=max,'Choose a whole number for '+label+' from '+min+' to '+max+'.');
  return n;
}
function allowed(a,options,label){
  check(options.includes(a),'Choose a listed '+label+'.');
  return a;
}
function text(s,max=72){
  check(typeof s==='string' && s.trim() && s.trim().length<=max && !/[\x00-\x1F]/.test(s),'Check the name or evidence text.');
  return s.trim();
}
function coord(n,max){
  if(n==null)return null;
  check(Number.isFinite(n)&&Math.abs(n)<=max,'Coordinates must be in range.');
  return n;
}
function normalize(input){
  check(input && typeof input==='object','Choose the campaign settings.');
  const vertical=allowed(input.vertical,['services','realty'],'industry');
  function firm(p,rival){
    check(p && typeof p==='object','Choose a company.');
    const vans=integer(p.vans,0,100,'vehicles'), stock=integer(p.stock,0,5000,'kits');
    return {name:text(p.name),cash:integer(p.cash,0,10000000,'starting cash'),staff:integer(p.staff,1,100,'staff'),
      vans:vertical==='services'?vans:0,stock:vertical==='services'?stock:0,seo:integer(p.seo,0,100,'search visibility'),
      ...(rival?{style:allowed(p.style,styles,'rival strategy')}:{})};
  }
  check(Array.isArray(input.rivals)&&input.rivals.length>=1&&input.rivals.length<=6,'Choose 1 to 6 rivals.');
  check(Array.isArray(input.areas)&&input.areas.length>=1&&input.areas.length<=8,'Choose 1 to 8 areas.');
  const areas=input.areas.map(a=>{
    check(a && typeof a==='object','Choose a territory.');
    if(a.presence!==undefined){
      check(Array.isArray(a.presence)&&a.presence.length>0&&a.presence.length<=input.rivals.length+1,'Check local search evidence.');
      a.presence.forEach(n=>integer(n,0,40,'local search score'));
    }
    const radius=a.radiusKm;
    if(radius!=null) check(Number.isFinite(radius)&&radius>=0&&radius<=250,'Check the coverage radius.');
    return {name:text(a.name),...(a.presence?{presence:[...a.presence]}:{}),lat:coord(a.lat,90),lng:coord(a.lng,180),...(radius!=null?{radiusKm:radius}:{}),
      demand:integer(a.demand,1,1000,'monthly opportunities'),competition:integer(a.competition,0,100,'competition')};
  });
  const evidence=input.evidence??[];
  check(Array.isArray(evidence)&&evidence.length<=100,'Check the evidence list.');
  return {vertical,seed:integer(input.seed,0,0xffffffff,'scenario seed'),turns:allowed(input.turns,[12,24,48],'length'),
    goal:allowed(input.goal,goals,'goal'),difficulty:allowed(input.difficulty,levels,'difficulty'),
    player:firm(input.player,false),rivals:input.rivals.map(p=>firm(p,true)),areas,
    evidence:evidence.map(e=>({label:text(e?.label,240),detail:text(e?.detail,1600)})),
    asOf:input.asOf?text(input.asOf,40):''};
}

export function start(input){
  const setup=normalize(input);
  const players=[setup.player,...setup.rivals].map((p,i)=>({...p,skill:0,reputation:50,profit:0,leads:0,sales:0,
    bookings:0,revenue:0,costs:0,pendingCash:0,pending:[],repeat:0,referrals:0,last:null,
    local:setup.areas.map(a=>({search:a.presence?.[i]??0,trust:0,clients:0}))}));
  const empty=()=>players.map(()=>0);
  const areas=setup.areas.map(a=>({...a,sales:empty(),shares:empty(),visitors:empty(),booked:empty(),activity:0}));
  const state={setup,month:0,difficulty:setup.difficulty,players,areas,last:null,result:null};
  state.goals=progress(state);
  return state;
}
const incoming=(p,month)=>sum(p.pending,x=>x.due===month?x.count*x.rate:0);

function estimate(s,p,raw){
  check(s.month<s.setup.turns,'The campaign is finished. Replay it to try a new approach.');
  check(raw && typeof raw==='object','Choose a plan.');
  const service=!realty(s), hoursTotal=p.staff*120;
  const read=(k,max,min=0)=>integer(raw[k],min,max,k);
  const order={area:read('area',s.areas.length-1),ads:read('ads',1000000),prospect:read('prospect',hoursTotal),
    seo:read('seo',hoursTotal),train:read('train',p.staff),hire:read('hire',100-p.staff),
    vans:read('vans',service?100-p.vans:0),stock:read('stock',service?5000-p.stock:0),
    price:read('price',130,80),focus:allowed(raw.focus,focuses,'focus'),
    difficulty:raw.difficulty===undefined?s.difficulty:allowed(raw.difficulty,levels,'difficulty')};
  const hours=hoursTotal-order.prospect-order.seo-order.train*16;
  check(hours>=0,'Prospecting, search and training together exceed '+hoursTotal+' available hours.');
  const receipts=incoming(p,s.month+1);
  const cashAvailable=Math.max(0,p.cash+receipts);
  const upfront=order.ads+order.hire*1200+order.train*250+order.vans*2800+order.stock*85;
  check(upfront<=cashAvailable,'This plan needs '+cash(upfront)+' up front. Only '+cash(cashAvailable)+' is available.');
  const vans=p.vans+order.vans;
  const timeLimit=Math.floor(hours/(service?12:40));
  const inHouse=service?Math.min(timeLimit,vans*10,p.stock+order.stock):timeLimit;
  const subcontract=service?Math.min(2,timeLimit-inHouse):0;
  return {order,cashAvailable,upfront,fixed:fixed(p.staff,vans),hoursTotal,hours,capacity:inHouse+subcontract,
    inHouse,subcontract,rate:(service?15:60)*order.price,incoming:receipts};
}
export function quote(s,order){return estimate(s,s.players[0],order);}

// Keyed samples make storms, traffic, demand and conversion thresholds stable
// across rewinds even when the sequence of player decisions changes.
function draw(seed,month,area,salt){
  let r=(seed+Math.imul(month,0x9e3779b9)+Math.imul(area+1,0x85ebca6b)+Math.imul(salt+1,0x27d4eb2f))>>>0;
  r=Math.imul(r^(r>>>16),0x7feb352d);
  r=Math.imul(r^(r>>>15),0x846ca68b);
  return ((r^(r>>>16))>>>0)/4294967296;
}
const rounded=(n,roll)=>Math.floor(n+roll);

// Assign indivisible people by largest remainders. The outside option keeps
// part of the available demand with firms outside this simulated comparison.
function divide(n,weights,offset=0){
  const total=sum(weights);
  if(!total||!n)return weights.map(()=>0);
  const exact=weights.map(w=>n*w/total);
  const assigned=exact.map(Math.floor);
  const order=exact.map((x,i)=>({i,remainder:x-assigned[i],tie:(i+offset)%weights.length}))
    .sort((a,b)=>b.remainder-a.remainder || a.tie-b.tie);
  for(let j=0,left=n-sum(assigned);j<left;j++)assigned[order[j].i]++;
  return assigned;
}
// Low-volume files still need a chance of being attributed to a referral.
// Stratified sampling assigns each sale exactly once, without always giving
// the biggest channel the first booking of every month.
function attribute(n,weights,offset){
  const result=weights.map(()=>0);
  const total=sum(weights);
  for(let i=0;i<n;i++){
    let mark=(i+offset)*total/n;
    for(let k=0;k<weights.length;k++){
      if(mark<weights[k]){result[k]++;break;}
      mark-=weights[k];
    }
  }
  return result;
}

function rivalPlan(s,p,i,level){
  const service=!realty(s), brand=p.style==='brand', low=p.style==='price', expand=p.style==='expansion';
  const skill=levels.indexOf(level);
  const funds=Math.max(0,p.cash+incoming(p,s.month+1));
  const regular=fixed(p.staff,p.vans);
  const hourlyFree=p.staff*120;
  const full=p.last && p.last.bookings>=p.last.capacity && p.last.leads>p.last.bookings;
  const hire=Number(!!full&&p.staff<100&&funds>regular*3+7000&&
    (!service||p.vans>=p.staff)&&s.month+3<s.setup.turns&&
    (expand||skill===2||s.month%3===1));
  let left=Math.max(0,funds-regular-hire*1200);
  const vans=Number(service&&p.vans<p.staff&&left>=4100);
  left-=vans*2800;
  const need=Math.max(0,Math.min(10*(p.vans+vans),Math.ceil((p.last?.bookings??5)*1.25+2))-p.stock);
  const stock=service?Math.min(need,Math.floor(left/85)):0;
  left-=stock*85;
  const train=Number(left>=800&&p.skill<65&&(s.month+i)%4===1);
  left-=train*250;
  const ads=Math.min(Math.floor(left/4),(150+skill*200)*Math.min(4,p.staff));
  const ranks=s.areas.map((a,j)=>{
    const opportunity=a.demand/(50+a.competition);
    const strength=p.local[j].trust+a.shares[i];
    const score=opportunity*(expand?120-strength:80+strength)+draw(s.setup.seed,s.month,j,i)*20;
    return {score,j};
  }).sort((a,b)=>b.score-a.score);
  const area=skill===0?(s.month+i)%s.areas.length:ranks[0].j;
  const prospect=Math.min(Math.floor(hourlyFree/4),(low?18:10)+skill*3);
  const seo=Math.min(Math.floor(hourlyFree/8),brand?12:4+2*skill);
  const price=low?88:brand?108:expand?96:100;
  return estimate(s,p,{area,price,prospect,seo,stock,vans,ads,train,hire,
    focus:brand?'quality':expand?'coverage':'local',difficulty:level});
}

function weather(s,month){
  const roll=draw(s.setup.seed,month,0,499);
  const target=Math.floor(draw(s.setup.seed,month,0,500)*s.areas.length);
  const name=s.areas[target].name;
  if(roll<0.2)return {target,percent:70,text:(realty(s)?'Fewer new sellers in ':'Scheduling slowdown in ')+name+' reduces opportunities by 30%.'};
  if(roll<0.4)return {target,percent:130,text:(realty(s)?'A wave of new listings in ':'Seasonal maintenance in ')+name+' increases opportunities by 30%.'};
  if(roll<0.55)return {target,percent:100,adFactor:0.5,text:'Higher ad bids in '+name+' halve the reach from paid placements.'};
  return {target,percent:100,text:'Normal market conditions. Monthly demand still varies by area.'};
}
function effort(o,area,count){
  if(count===1)return 1;
  if(o.focus==='coverage')return 1/count;
  const share=o.focus==='quality'?0.6:0.8;
  return area===o.area?share:(1-share)/(count-1);
}

// The same acquisition and conversion model applies to all firms. A prior
// customer can request service again, or introduce another willing prospect.
// A resident is allocated at most once, regardless of the number of channels.
function channels(s,p,q,j,event){
  const o=q.order, local=p.local[j], focus=effort(o,j,s.areas.length);
  const paid=event.target===j?(event.adFactor??1):1;
  const pull=100/o.price;
  const sources=[
    (8+p.seo*0.22+local.search*0.45+local.trust*0.2)*(0.4+focus),
    Math.sqrt(o.ads*focus)*0.95*paid,
    Math.sqrt(o.prospect*focus)*4.8,
    realty(s)?0:Math.min(22,local.clients*0.45),
    Math.min(22,local.clients*(realty(s)?0.9:0.3))*(o.focus==='quality'?1.4:1),
  ];
  const strength=sum(sources)*pull*(0.65+p.reputation/140);
  const conversion=clamp(0.46+p.skill/500+(p.reputation-50)/250+
    (o.focus==='quality'?0.07:0)+(100-o.price)/135-s.areas[j].competition/1200,0.12,0.93);
  return {sources,strength,conversion};
}
function develop(p,q,areas,won,delivered){
  const o=q.order, quality=o.focus==='quality';
  p.skill=clamp(p.skill+Math.ceil(14*o.train/p.staff),0,100);
  p.seo=clamp(p.seo+Math.floor(Math.sqrt(o.seo)*1.6)-(o.seo?0:1),0,100);
  p.local=p.local.map((l,j)=>{
    const focus=effort(o,j,areas.length);
    const search=clamp(Math.floor(l.search*0.93+5*Math.sqrt(o.seo*focus)),0,100);
    const trust=clamp(Math.round(l.trust*0.9+delivered[j]*(quality?5:3)),0,100);
    return {search,trust,clients:Math.min(1000,Math.round(l.clients*0.85)+delivered[j])};
  });
  const gap=sum(won)-p.last.bookings;
  const gain=p.last.sales?(quality?5:2):0;
  const loss=gap?Math.ceil((quality?2:4)*gap/sum(won)):0;
  p.reputation=clamp(p.reputation+gain+Number(o.train>0)-loss,0,100);
}

function settle(s,p,q,areas,i,market,month){
  const o=q.order;
  const won=areas.map((a,j)=>rounded(a.visitors[i]*market[j][i].conversion,draw(s.setup.seed,month,j,20+i)));
  const ready=sum(won);
  const bookings=Math.min(ready,q.capacity);
  const loads=ready<=bookings?won:divide(bookings,won,month+i);
  // Under scarcity the selected local route takes the first appointments.
  if(o.focus==='local'&&loads[o.area]<won[o.area]){
    for(let j=0;j<loads.length;j++){
      if(j===o.area) continue;
      const move=Math.min(loads[j],won[o.area]-loads[o.area]);
      loads[j]-=move;
      loads[o.area]+=move;
    }
  }
  const closing=realty(s);
  const served=Math.min(q.inHouse,bookings), subcontracted=bookings-served;
  const delivered=closing?areas.map(()=>0):[...loads];
  p.pending=p.pending.filter(item=>{
    if(item.due!==month)return true;
    delivered[item.area]+=item.count;
    return false;
  });
  const attribution=[0,0,0,0,0];
  areas.forEach((a,j)=>{
    a.booked[i]=loads[j];
    a.sales[i]+=delivered[j];
    if(closing&&loads[j])p.pending.push({area:j,count:loads[j],rate:q.rate,due:month+2});
    const counted=attribute(loads[j],market[j][i].sources,draw(s.setup.seed,month,j,40+i));
    counted.forEach((count,k)=>{attribution[k]+=count;});
  });
  const leads=sum(areas,a=>a.visitors[i]), sales=sum(delivered);
  const revenue=closing?q.incoming:sales*q.rate;
  const direct=closing?bookings*marketSigningCost:served*350+subcontracted*1100;
  const consumed=closing?0:served;
  // Restocking is a cash purchase. Only consumed kits hit the income statement.
  const outlay=q.upfront+q.fixed+direct;
  const costs=outlay-o.stock*85+consumed*85;
  const profit=revenue-costs;
  const [search,paid,outreach,repeat,referrals]=attribution;
  p.cash+=revenue-outlay;
  p.pendingCash=sum(p.pending,x=>x.count*x.rate);
  p.vans+=o.vans;
  p.stock+=o.stock-consumed;
  p.profit+=profit; p.sales+=sales; p.bookings+=bookings; p.leads+=leads;
  p.revenue+=revenue; p.costs+=costs; p.repeat+=repeat; p.referrals+=referrals;
  p.last={order:o,bookings,leads,sales,revenue,profit,costs,hours:q.hours,capacity:q.capacity,served,subcontracted,
    search,paid,outreach,repeat,referrals,missed:ready-bookings,direct,outlay,consumed,fixed:q.fixed,upfront:q.upfront};
  develop(p,q,areas,won,delivered);
  p.staff+=o.hire;
}

function progress(s){
  const [p,...rivals]=s.players;
  const top=Math.max(...rivals.map(r=>r.profit));
  const leads=s.areas.filter(a=>a.sales[0]>Math.max(...a.sales.slice(1))).length;
  const target=Math.ceil(s.areas.length/2);
  const reserve=3*fixed(p.staff,p.vans);
  const positive=p.profit>0&&p.cash>=0;
  const loyalty=p.repeat+p.referrals;
  return [
    {id:'profit',label:'Profit leader',met:positive&&p.profit>=top,
      detail:cash(p.profit)+' operating profit against '+cash(top)+' for the top rival.'},
    {id:'reach',label:'Territory leader',met:positive&&leads>=target,
      detail:'You lead '+leads+' of '+s.areas.length+' districts by completed sales. Lead at least '+target+' outright.'},
    {id:'resilience',label:'Resilient business',met:positive&&p.cash>=reserve&&p.reputation>=65&&loyalty>0,
      detail:cash(p.cash)+' cash against '+cash(reserve)+' for three months of overhead. Reputation is '+p.reputation+
        ' with a target of 65. You need one repeat or referral booking and have '+loyalty+'.'},
  ];
}
function debrief(s,event){
  const [p,...rivals]=s.players;
  const last=p.last;
  const headline='Month '+s.month+' · '+last.bookings+(realty(s)?' files accepted':' jobs booked')+' · '+cash(last.profit)+' profit';
  const lines=[
    event.text,
    last.leads+' unique leads. '+last.bookings+' bookings from search '+last.search+', ads '+last.paid+
      ', outreach '+last.outreach+', repeat '+last.repeat+' and referrals '+last.referrals+'.',
    last.bookings+' of '+last.capacity+' slots filled. '+last.missed+' further requests could not fit.'+
      (realty(s)?' '+last.sales+' closed. '+cash(p.pendingCash)+' due after this month.':
        ' '+last.subcontracted+' subcontracted. '+p.stock+' kits remain.'),
    cash(last.revenue)+' received less '+cash(last.costs)+' expenses. '+cash(p.cash)+' closing cash.'+
      (last.order.stock||last.consumed?' Inventory purchases and kit use affect cash and profit at different times.':''),
  ];
  if(p.cash<0)lines.push('The cash deficit is an unfunded gap. Discretionary purchases pause until cash recovers.');
  const leader=rivals.reduce((best,r)=>r.last.profit>best.last.profit?r:best);
  lines.push(leader.name+' posted the highest rival profit this month at '+cash(leader.last.profit)+
    ' with '+leader.last.bookings+' bookings and '+cash(leader.last.order.ads)+' in advertising.');
  return {headline,lines};
}

export function step(state,order){
  const player=quote(state,order);
  const month=state.month+1;
  const difficulty=player.order.difficulty;
  const plans=[player,...state.players.slice(1).map((p,i)=>rivalPlan(state,p,i+1,difficulty))];
  const next=structuredClone(state);
  next.month=month;
  next.difficulty=difficulty;
  const event=weather(state,month);
  const market=next.areas.map((a,j)=>{
    const signal=state.players.map((p,i)=>channels(state,p,plans[i],j,event));
    const swing=90+Math.floor(draw(state.setup.seed,month,j,80)*21);
    const factor=j===event.target?event.percent:100;
    a.activity=Math.max(1,Math.round(a.demand*swing*factor/10000));
    const weights=[...signal.map(x=>x.strength),25+a.competition*1.5];
    a.visitors=divide(a.activity,weights,month+j).slice(0,-1);
    return signal;
  });
  next.players.forEach((p,i)=>settle(state,p,plans[i],next.areas,i,market,month));
  next.areas.forEach(a=>{a.shares=divide(100,a.sales);});
  next.goals=progress(next);
  next.last=debrief(next,event);
  if(month===state.setup.turns){
    const target=next.goals.find(g=>g.id===state.setup.goal);
    const p=next.players[0];
    const lines=[target.detail,cash(p.profit)+' cumulative operating profit. '+cash(p.cash)+' cash on hand.'];
    if(p.profit<=0||p.cash<0)lines.push('All goals require positive operating profit and no cash deficit.');
    if(p.pendingCash)lines.push(cash(p.pendingCash)+' of unclosed fees is excluded from profit, cash and completed sales.');
    lines.push('Market shares cover the simulated firms only. These outcomes are practice scenarios.');
    next.result={won:target.met,headline:target.label+(target.met?' achieved':' · review your plan'),lines};
  }
  return next;
}
