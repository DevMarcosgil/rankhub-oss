import { createHash } from 'node:crypto';
import { fail } from '../crm/store.js';
import { strategyCatalog } from '../ros/strategy-catalog.js';

// Each experiment measures a starting decision in the existing strategy catalog.
// A training completion never satisfies that catalog's operational prerequisites.
const applications = {
  runway: ['finance-1','staff-1'],
  agency: ['brand-2','promote-1','brand-1'],
  roof: ['sales-2','risk-1'],
  studio: ['transfer-1','skills-1','systems-1'],
  dispatch: ['field-1','fleet-1','supply-1'],
  districts: ['reach-1','reach-2'],
  realty: ['property-1','property-2'],
  shop: ['product-1','prospect-1'],
};
export const topics = {
  runway:'Household cash flow', agency:'Local SEO', roof:'Roofing', studio:'Business growth',
  dispatch:'Crew and fleet', realty:'Real estate', districts:'Market strategy', shop:'Digital products',
};
export const paths = {
  services: {name:'Home services', ids:['runway','agency','roof','dispatch','districts','studio']},
  realty: {name:'Real estate', ids:['runway','agency','realty','districts','studio']},
  seller: {name:'Digital shop', ids:['runway','shop','agency','studio']},
};
export function career(records, path) {
  const id=typeof path==='string'&&Object.hasOwn(paths,path)?path:'services';
  const steps=paths[id].ids.map(track=>{
    const p=records.find(r=>r.track===track);
    const points=(p?.sessions?30:0)+(p?.mastered||0)*10+(p?.wins?20:0)+(p?.complete?20:0);
    return {id:track,points,complete:!!p?.complete,playing:!!p?.playing,study:!!p?.sessions&&!p?.complete,
      badge:p?.complete?(p.wins?'Goal met':'Complete'):p?.sessions?'Finish checks':p?.playing?'Resume':'Start'};
  });
  const next=steps.find(step=>!step.complete)?.id || null;
  return {id,steps,next,points:steps.reduce((n,s)=>n+s.points,0),finished:steps.filter(s=>s.complete).length};
}

const menus={};
for(const vertical of ['services','realty']){
  menus[vertical]=new Map(strategyCatalog(vertical).flatMap(t=>t.plays.map(p=>[p.id,{...p,vertical,role:t.role,track:t.key}])));
}
export function assignments(track, vertical) {
  if(!Object.hasOwn(applications,track)) return [];
  const v=track==='realty'?'realty':['dispatch','roof','shop'].includes(track)?'services':vertical==='realty'?'realty':'services';
  return applications[track].map(id=>menus[v].get(id)).filter(Boolean);
}
function metric(value,play) {
  if(!['string','number'].includes(typeof value)||!/^\d{1,8}(?:\.\d{1,2})?$/.test(String(value))||Number(value)>10000000)
    fail(400,'Use a number from 0 to 10000000 with at most two decimal places.');
  const [whole,dec='']=String(value).split('.');
  const units=Number(whole)*100+Number(dec.padEnd(2,'0'));
  if(play.whole&&units%100)fail(400,'Use a whole count for this metric.');
  return units;
}
function shortNote(value) {
  if(typeof value!=='string'||!value.trim()||value.trim().length>240||/[\x00-\x1f]/.test(value))
    fail(400,'Write one short line of up to 240 characters.');
  return value.trim();
}
const DAY=86400000;
export function applyExercise(d, track, input, today) {
  if(!d.sessions)fail(409,'Finish a practice run before starting a field exercise.');
  if(input.action==='plan') {
    if(d.plan)fail(409,'Review or discard the current field exercise first.');
    const p=assignments(track,input.vertical).find(a=>a.id===input.play&&a.vertical===input.vertical);
    if(!p)fail(400,'Choose a listed exercise for this track.');
    const baseline=metric(input.baseline,p), target=metric(input.target,p);
    if(p.direction==='up'?baseline>=target:baseline<=target)
      fail(400,'Choose a target '+(p.direction==='up'?'above':'below')+' the baseline.');
    if(!['string','number'].includes(typeof input.days)||!/^\d{1,2}$/.test(String(input.days))||Number(input.days)<1||Number(input.days)>91)
      fail(400,'Choose a review in 1–91 days.');
    const due=new Date(Date.parse(today)+Number(input.days)*DAY).toISOString().slice(0,10);
    d.plan={play:p.id,vertical:p.vertical,metric:p.metric,whole:p.whole,direction:p.direction,
      note:shortNote(input.note),baseline,target,started:today,due};
    return;
  }
  const plan=d.plan;
  if(!plan)fail(409,'Start a field exercise first.');
  if(input.action==='discardPlan'){
    if(input.confirm!=='yes')fail(400,'Confirm that you want to discard the open exercise.');
    d.plan=null;
    return;
  }
  if(input.action!=='review'||!['repeat','adjust','stop'].includes(input.decision))fail(400,'Choose what to do next.');
  const actual=metric(input.actual,plan);
  const hit=plan.direction==='up'?actual>=plan.target:actual<=plan.target;
  const review={...plan,actual,hit,decision:input.decision,evidence:shortNote(input.evidence),day:today};
  d.reviews=[review,...(d.reviews||[])].slice(0,5);
  d.plan=null;
}
export function draftFor(plan,vertical,play,today) {
  if(!plan||plan.vertical!==vertical||plan.play!==play)return null;
  return {baseline:plan.baseline/100,target:plan.target/100,note:plan.note,
    days:Math.max(1,Math.min(91,Math.round((Date.parse(plan.due)-Date.parse(today))/DAY)))};
}

// No user-controlled text or business name goes into calendar exports.
// Stable IDs let a learner reimport a date change without disclosing their account.
export function calendar(records,today,account='') {
  const date=day=>day.replaceAll('-','');
  const result=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//RankHub//Play and Learn//EN','CALSCALE:GREGORIAN'];
  for(const p of records){
    for(const [key,day,title] of [['track',!p.complete&&p.due,'Training due'],['plan',p.plan?.due,'Review exercise']]){
      if(!day)continue;
      const uid=createHash('sha256').update([account,p.track,key,key==='plan'?p.plan.started:''].join('|')).digest('hex').slice(0,32);
      result.push('BEGIN:VEVENT','UID:'+uid+'@rankhub.training','DTSTAMP:'+date(today)+'T000000Z',
        'DTSTART;VALUE=DATE:'+date(day),'SUMMARY:'+title+' - '+topics[p.track],'CLASS:PRIVATE','END:VEVENT');
    }
  }
  return [...result,'END:VCALENDAR',''].join('\r\n');
}
