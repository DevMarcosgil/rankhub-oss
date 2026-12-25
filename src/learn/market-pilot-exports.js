import { createHash } from 'node:crypto';
import { toCsv } from '../util/csv.js';

// Weekly facts and cycle summaries have separate columns so summing a
// spreadsheet column never counts the same result or purchase twice.
const columns=[
  'Row','Pilot ID','Status','Industry','Simulation month','Pilot','Unit','Measure',
  'Start day','End day','Week','Step','Check-in','Weekly actual','Weekly spend (USD)',
  'Weekly minutes','Step done','Baseline','Target','Recorded weeks','Completed steps',
  'Cycle actual','Change from baseline','Actual minus target','Budget (USD)','Cycle spend (USD)',
  'Cost per result (USD)','Hour limit','Cycle minutes','Over budget','Over hours',
  'Target met','Complete','Decision','Closed day',
  'Review status','Next review','Remaining budget (USD)','Remaining minutes','Results still needed',
  'Prior test ID','Prior test start','Prior test end','Result change vs prior test',
  'Spend change vs prior test (USD)','Minutes change vs prior test',
].map(key=>({key}));
const usd=cents=>cents==null?'':(cents/100).toFixed(2);
const flag=value=>value?'Yes':'No';

export function pilotCsv(view){
  const rows=[];
  for(const c of [view.active,...view.history]){
    if(!c)continue;
    const t=c.totals, recorded=t.recorded>0;
    const review=c.review, previous=t.complete&&review?.comparison;
    const shared={
      'Pilot ID':c.id,Status:c.closedDay?'Closed':'Active',Industry:c.vertical,
      'Simulation month':c.month,Pilot:c.idea.title,Unit:c.idea.unit,
    };
    rows.push({
      ...shared,Row:'Cycle',Measure:c.idea.measure,'Start day':c.startDay,'End day':c.endDay,
      Baseline:c.baseline,Target:c.target,'Recorded weeks':t.recorded,'Completed steps':t.done,
      'Budget (USD)':usd(c.budgetCents),'Hour limit':c.hoursLimit,
      Complete:flag(t.complete),Decision:c.decision,'Closed day':c.closedDay,
      'Review status':review?.status,'Next review':review?.dueDay,
      ...(previous?{
        'Prior test ID':previous.id,'Prior test start':previous.startDay,'Prior test end':previous.endDay,
        'Result change vs prior test':previous.countDelta,'Spend change vs prior test (USD)':usd(previous.spendDeltaCents),
        'Minutes change vs prior test':previous.minutesDelta,
      }:{}),
      ...(recorded?{
        'Cycle actual':t.count,'Change from baseline':t.delta,'Actual minus target':t.count-c.target,
        'Cycle spend (USD)':usd(t.spendCents),'Cost per result (USD)':usd(t.costPerResultCents),
        'Cycle minutes':t.minutes,'Over budget':flag(t.overBudget),'Over hours':flag(t.overHours),
        'Target met':flag(t.met),
        'Remaining budget (USD)':usd(review?.remainingCents),'Remaining minutes':review?.remainingMinutes,
        'Results still needed':review?.targetGap,
      }:{}),
    });
    for(const w of c.weeks){
      const entry=w.entry;
      const status=entry?'Recorded':c.closedDay||w.endDay<view.today?'Missing':w.open?'Pending':'Upcoming';
      rows.push({
        ...shared,Row:'Week','Start day':w.startDay,'End day':w.endDay,Week:w.week,
        Step:c.idea.steps[w.week-1],'Check-in':status,
        'Weekly actual':entry?.count,'Weekly spend (USD)':usd(entry?.spendCents),
        'Weekly minutes':entry?.minutes,'Step done':entry?flag(entry.done):'',
      });
    }
  }
  return toCsv(columns,rows);
}

// Shared calendars can expose descriptions even on private events. Use
// controlled prompts only, never free text, performance figures or links.
const subjects=new Map([
  ['service-search','Local search requests'],['estimate-return','Estimate follow-up'],
  ['crew-routing','Arrival windows'],['kit-check','First-trip completions'],
  ['seller-search','Seller inquiries'],['seller-return','Seller consultations'],
  ['file-review','Transaction milestones'],['listing-prep','Listing readiness'],
]);
const reminders=[
  'Verify the baseline, count eligible results and log the first week’s time and costs.',
  'Check the new process, record this week’s results and flag any missed steps.',
  'Review exceptions, log this week’s totals and compare with the time and cost limits.',
  'Log the final week, compare the total with the baseline and decide whether to continue.',
];
const escapeText=value=>value.replace(/[\\,;]/g,'\\$&').replace(/\r\n|\n|\r/g,'\\n');
function fold(line){
  let size=0,output='';
  for(const char of line){
    const width=Buffer.byteLength(char);
    if(size+width>75){output+='\r\n ';size=1;}
    output+=char;
    size+=width;
  }
  return output;
}
function date(day,offset=0){
  const d=new Date(day+'T00:00:00Z');
  d.setUTCDate(d.getUTCDate()+offset);
  return d.toISOString().slice(0,10).replaceAll('-','');
}
export function pilotCalendar(view,ownerId){
  const lines=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//RankHub//Field pilot//EN','CALSCALE:GREGORIAN'];
  const cycle=view.active;
  if(cycle){
    const project=new URL(view.href,'https://rankhub.invalid').searchParams.get('project');
    const subject=subjects.get(cycle.idea.id)||'Field experiment';
    const stamp=date(view.today)+'T000000Z';
    const sequence=Number.isSafeInteger(view.revision)&&view.revision>=0?view.revision:0;
    for(const w of cycle.weeks){
      if(!Number.isInteger(w.week)||w.week<1||w.week>reminders.length)continue;
      const uid=createHash('sha256').update(JSON.stringify([project,ownerId,cycle.id,cycle.startDay,w.week]))
        .digest('hex').slice(0,32);
      const title=subject+' · Week '+w.week+' review';
      lines.push('BEGIN:VEVENT','UID:'+uid+'@pilot.rankhub','DTSTAMP:'+stamp,
        'SEQUENCE:'+sequence,'DTSTART;VALUE=DATE:'+date(w.endDay),'DTEND;VALUE=DATE:'+date(w.endDay,1),
        'SUMMARY:'+escapeText(title),'DESCRIPTION:'+escapeText(reminders[w.week-1]),
        'CLASS:PRIVATE','TRANSP:TRANSPARENT',
        'BEGIN:VALARM','TRIGGER:PT9H','ACTION:DISPLAY','DESCRIPTION:'+escapeText(title),
        'END:VALARM','END:VEVENT');
    }
  }
  return [...lines,'END:VCALENDAR',''].map(fold).join('\r\n');
}
