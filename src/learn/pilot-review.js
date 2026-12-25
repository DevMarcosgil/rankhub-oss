// A check-in dates the end of a reporting window. Logging a week early
// doesn't shorten the 30-day period. All experiment dates are UTC.
const day=(start,n)=>new Date(Date.parse(start)+n*86400000).toISOString().slice(0,10);
function checkpoint(start,logged,today){
  const i=logged.indexOf(false);
  if(i===-1){
    const dueDay=day(start,29), ready=today>=dueDay;
    return {status:ready?'decide':'collect',week:null,dueDay,
      label:ready?'Decision ready':'Day 30 review',
      message:ready?'Compare the full period with your baseline before choosing whether to adopt, adjust or stop.':
        'All four entries are saved. Check the final totals on day 30 before deciding.'};
  }
  const week=i+1,dueDay=day(start,[6,13,20,29][i]);
  if(today>dueDay)return {status:'overdue',week,dueDay,label:'Week '+week+' overdue',
    message:'Week '+week+' is missing. Enter only what you measured. Leave the week blank if the records are unavailable.'};
  if(today===dueDay)return {status:'check-in',week,dueDay,label:'Week '+week+' due today',
    message:'Record week '+week+' totals today. Enter zero only if you measured zero.'};
  return {status:'collect',week,dueDay,label:'Week '+week+' check-in',
    message:'Collect the figures for week '+week+' and confirm its totals at the end of the week.'};
}

// Project only timing for home screens. These can be displayed during a
// training session. Leave even the experiment subject and limits off them.
export function pilotReminder(start,logged,today){
  if(typeof start!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(start)||!Number.isFinite(Date.parse(start))||
     day(start,0)!==start||start>today||!Array.isArray(logged)||logged.length!==4||
     logged.some(x=>typeof x!=='boolean'))return null;
  const {label,dueDay}=checkpoint(start,logged,today);
  return {label,dueDay};
}

function priorPeriod(c,history){
  if(!c.totals.complete)return null;
  // Choose by measurement date rather than close order. The tracker permits
  // backdating and can contain an early stop or an overlapping period.
  const match=history.filter(h=>h.closedDay&&h.totals.complete&&h.endDay<c.startDay&&
    h.vertical===c.vertical&&h.idea.id===c.idea.id&&h.idea.unit===c.idea.unit&&h.idea.measure===c.idea.measure)
    .sort((a,b)=>b.endDay.localeCompare(a.endDay)||b.id-a.id)[0];
  if(!match)return null;
  return {id:match.id,startDay:match.startDay,endDay:match.endDay,
    countDelta:c.totals.count-match.totals.count,spendDeltaCents:c.totals.spendCents-match.totals.spendCents,
    minutesDelta:c.totals.minutes-match.totals.minutes};
}

export function pilotReview(c,history,today){
  const t=c.totals;
  let {status,message,week,dueDay}=checkpoint(c.startDay,c.weeks.map(w=>!!w.entry),today);
  if(c.closedDay){
    status='closed';week=null;dueDay=null;
    message=t.complete?'Use these figures alongside the baseline when you plan the next change.':
      'This test closed early or has missing entries. It is excluded from full-period comparisons.';
  }else if(t.overBudget||t.overHours){
    status='limits';
    message='Review spending and time before committing more resources. You can correct an entry, adjust the test or stop.';
  }
  return {status,message,week,dueDay,remainingCents:c.budgetCents-t.spendCents,
    remainingMinutes:c.hoursLimit*60-t.minutes,targetGap:t.recorded?Math.max(0,c.target-t.count):null,
    comparison:priorPeriod(c,history)};
}
