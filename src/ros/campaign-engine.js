// Private planning figures. All money is entered and persisted as integer cents.
// Only the owner's outcome counts generate milestones, never a paid operation.
import { str, fail } from '../crm/store.js';

export const tactics={
  services:{
    search:['Local search','Improve one useful service page with verified local work. Repeat the same grid and count qualified calls.'],
    response:['Speed to lead','Test a faster first response in one area. Track qualified bookings and watch for missed appointments.'],
    route:['Route density','Reserve a crew and stock for one service day. Track additional jobs and the cost of travel.'],
    care:['Repeat business','Test a seasonal maintenance offer through approved channels. Track renewals separately from new accounts.'],
    referral:['Partner referrals','Test a referral relationship with a complementary local provider. Check costs and delivery standards.'],
  },
  realty:{
    seller:['Seller education','Test a public market guide with broker approval. Compare appointments and signed representation, then closings.'],
    buyer:['Buyer education','Offer an accessible buying workshop. Track consultations, representation agreements and closed sides.'],
    listing:['Listing performance','Test updated presentation on a permitted listing. Compare visits, appointments and closed sides.'],
    retention:['Past clients','Test a consented homeowner update. Record introductions and resulting signed business.'],
  },
};
export const mode=value=>{
  if(value===undefined) return 'services';
  if(!['services','realty'].includes(value)) fail(400,'Select a supported industry.');
  return value;
};
const text=(v,label,max=240)=>str(v,{label,min:1,max});
const amount=(v,label,scale=100,limit=10000000)=>{
  const s=text(v,label,14);
  if(!(scale===1?/^\d+$/:/^\d+(\.\d{1,2})?$/).test(s)||Number(s)>limit) fail(400,'Check '+label+'.');
  const [a,b='']=s.split('.');
  return Number(a)*scale+(scale===100?Number(b.padEnd(2,'0')):0);
};
const count=(v,label,max=1000000)=>amount(v,label,1,max);
export function campaignPlan(b,vertical) {
  const tactic=text(b.tactic,'Strategy',20);
  if(!Object.hasOwn(tactics[vertical],tactic)) fail(400,'Choose a strategy for this industry.');
  const plan={tactic,owner:text(b.owner,'Lead',80),objective:text(b.objective,'Test'),stop:text(b.stop,'Stop rule'),
    weeks:count(b.weeks,'weeks',13),goal:count(b.goal,'qualified goal'),wins:count(b.wins,'customer goal'),
    cap:amount(b.cap,'budget'),hours:amount(b.hours,'hours',100,100000),margin:amount(b.margin,'contribution per customer')};
  if(!plan.weeks||!plan.hours||!plan.goal||!plan.wins||!plan.margin||plan.wins>plan.goal)
    fail(400,'Use positive goals, hours and expected contribution. Customer goal cannot exceed qualified leads.');
  return plan;
}
export function campaignRound(b,day) {
  const r={day,decision:text(b.decision,'Decision',12),lesson:text(b.lesson,'Observation'),
    leads:count(b.leads,'inquiries'),qualified:count(b.qualified,'qualified'),won:count(b.won,'customers'),
    hours:amount(b.hours,'hours',100,100000),spent:amount(b.spent,'spend'),revenue:amount(b.revenue,'receipts'),
    costs:amount(b.costs,'variable costs')};
  if(!['continue','adjust','pause','stop','finish'].includes(r.decision)) fail(400,'Choose a decision.');
  return r;
}
const ratio=(a,b,mult=1)=>b?Math.round(a*mult/b):null;
export function scoreCampaign(plan,rounds) {
  const totals={leads:0,qualified:0,won:0,hours:0,spent:0,revenue:0,costs:0};
  const dates=new Set();
  for(const round of rounds) {
    for(const k in totals) totals[k]+=round[k];
    if(totals.won>totals.qualified||totals.qualified>totals.leads)
      fail(400,'Check cumulative inquiries, qualified leads and wins in order. Include leads from this campaign only.');
    if(round.won>0) dates.add(round.day);
  }
  const {leads,qualified,won,hours,spent,revenue,costs}=totals;
  const contribution=revenue-costs-spent;
  const remaining=plan.cap-spent;
  const timeLeft=plan.hours-hours;
  const constrained=remaining<0||timeLeft<0;
  const success=won>=plan.wins&&qualified>=plan.goal&&contribution>0&&!constrained;
  const step=constrained?['Hold expansion','Spending or hours exceeded the plan. Review the variance and close or correct the record.']:
    !rounds.length?['Run one small test','Record a baseline and check availability before committing cash.']:
    !leads?['Check discovery','Verify the offer and the contact path. Confirm tracking before adding spend.']:
    !qualified?['Improve fit','Review the questions and service area. Record why the inquiries did not qualify.']:
    !won?['Review conversion','Time the first response and check follow-up. Compare objections before changing price.']:
    contribution<=0?['Review unit costs','Reconcile cash received, delivery costs and acquisition spending before scaling.']:
    success?['Review the next territory','Repeat the result on another date, check workload and compare contribution per hour.']:
    ['Refine the experiment','Check remaining hours and budget. Repeat the strongest channel before expanding.'];
  return {totals:{...totals,contribution,remaining,timeLeft,breakEven:Math.ceil(plan.cap/plan.margin),
    cac:ratio(spent,won),perHour:ratio(contribution,hours,100),closePct:ratio(won,qualified,100),
    perQualified:ratio(spent,qualified)},success,constrained,step,daysWon:dates.size};
}
export function progress(campaigns) {
  const won=new Set(campaigns.filter(c=>c.state==='finished'&&c.success).map(c=>c.market.normalize('NFC').toLowerCase()));
  const badges=[
    ['Scout',campaigns.length>0,'Choose a market and set a limit.'],
    ['Operator',campaigns.some(c=>c.rounds.length>0),'Review the first result.'],
    ['Builder',campaigns.some(c=>c.totals.won>0&&c.totals.contribution>0&&!c.constrained),'Win a customer with positive contribution inside both caps.'],
    ['Steward',won.size>0,'Finish a campaign with both goals and positive contribution inside limits.'],
    ['Network',won.size>=2,'Finish successfully in two different named markets.'],
  ];
  const stage=badges.filter(x=>x[1]).length;
  return {badges,stage,markets:won.size,title:stage?badges[stage-1][0]:'Explorer',
    next:badges.find(x=>!x[1])?.[2]||'Protect margins and repeat the strongest process.'};
}
