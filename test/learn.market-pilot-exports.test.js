import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCsv} from '../src/util/csv.js';
import {pilotCalendar,pilotCsv} from '../src/learn/market-pilot-exports.js';

function sample(){
  const active={
    id:51,vertical:'services',month:3,startDay:'2028-02-23',endDay:'2028-03-23',
    idea:{id:'kit-check',title:'Pack the right kit',unit:'jobs',measure:'Count first-trip jobs, once per customer.',
      why:'Private hypothesis',caution:'Private caution',steps:['Check kits','Log parts','Review delays','Compare periods']},
    baseline:4,target:6,budgetCents:2251,hoursLimit:2,decision:null,closedDay:null,
    weeks:[
      {week:1,startDay:'2028-02-23',endDay:'2028-02-29',open:true,entry:{count:0,spendCents:0,minutes:0,done:false}},
      {week:2,startDay:'2028-03-01',endDay:'2028-03-07',open:true,entry:null},
      {week:3,startDay:'2028-03-08',endDay:'2028-03-14',open:true,entry:{count:2,spendCents:1401,minutes:61,done:true}},
      {week:4,startDay:'2028-03-15',endDay:'2028-03-23',open:false,entry:null},
    ],
    totals:{count:2,spendCents:1401,minutes:61,recorded:2,done:1,delta:-2,costPerResultCents:701,overBudget:false,
      overHours:false,met:false,complete:false},
  };
  return {revision:5,gameRevision:11,today:'2028-03-12',active,ideas:[],history:[],href:'/ros/grow/learn?project=78345&tab=market',
    calendarHref:'/secret-calendar',csvHref:'/secret-sheet'};
}
const rowsOf=view=>{
  const [head,...rows]=parseCsv(pilotCsv(view),{strictQuotes:true});
  assert.equal(new Set(head).size,head.length);
  return rows.map(row=>{
    assert.equal(row.length,head.length);
    return Object.fromEntries(head.map((k,i)=>[k,row[i]]));
  });
};
const ids=text=>text.split('\r\n').filter(line=>line.startsWith('UID:'));

test('CSV separates weekly facts from cycle targets and distinguishes a recorded zero from missing or future results',()=>{
  const view=sample(),before=structuredClone(view);
  const [totals,zero,missing,posted,future]=rowsOf(view);
  assert.deepEqual(view,before);
  assert.equal(totals.Row,'Cycle');
  assert.equal(totals['Cycle actual'],'2');
  assert.equal(totals.Baseline,'4');
  assert.equal(totals.Target,'6');
  assert.equal(totals['Change from baseline'],'-2');
  assert.equal(totals['Actual minus target'],'-4');
  assert.equal(totals['Budget (USD)'],'22.51');
  assert.equal(totals['Cycle spend (USD)'],'14.01');
  assert.equal(totals['Cost per result (USD)'],'7.01');
  assert.equal(totals['Recorded weeks'],'2');
  assert.equal(totals.Measure,'Count first-trip jobs, once per customer.');
  assert.equal(zero.Row,'Week');
  assert.equal(zero['Check-in'],'Recorded');
  assert.equal(zero['Weekly actual'],'0');
  assert.equal(zero['Weekly spend (USD)'],'0.00');
  assert.equal(zero['Weekly minutes'],'0');
  assert.equal(zero['Step done'],'No');
  assert.equal(missing['Check-in'],'Missing');
  assert.equal(future['Check-in'],'Upcoming');
  for(const r of [missing,future])for(const k of ['Weekly actual','Weekly spend (USD)','Weekly minutes','Step done'])
    assert.equal(r[k],'');
  assert.equal(posted['Step done'],'Yes');
  assert.equal(posted['Weekly spend (USD)'],'14.01');
  assert.equal(posted['Cycle actual'],'');
  assert.doesNotMatch(pilotCsv(view),/secret|Private|project=/);
});

test('CSV covers archived cycles without a current pilot and escapes spreadsheet formulas in all text',()=>{
  const view=sample(),past=structuredClone(view.active);
  past.id=50;past.decision='stop';past.closedDay=view.today;
  past.idea.title='  =SUM(1,2)';past.idea.steps[0]='@unsafe\r\n"step"';
  past.weeks.forEach(w=>{w.entry=null;});
  Object.assign(past.totals,{count:0,recorded:0,done:0,spendCents:0,minutes:0,delta:-4,costPerResultCents:null});
  view.history=[past];
  assert.equal(rowsOf(view).length,10);
  view.active=null;
  const [summary,step]=rowsOf(view);
  assert.equal(summary.Pilot,"'  =SUM(1,2)");
  assert.equal(summary.Decision,'stop');
  assert.equal(summary['Closed day'],view.today);
  assert.equal(summary['Cycle actual'],'');
  assert.equal(summary['Change from baseline'],'');
  assert.equal(summary['Cost per result (USD)'],'');
  assert.equal(step.Step,"'@unsafe\r\n\"step\"");
  assert.doesNotMatch(pilotCalendar(view,71),/VEVENT/);
});

test('Calendar covers only the active weekly deadlines with private reminders, UTF-8 folding and exclusive end dates',()=>{
  const view=sample();
  const last=structuredClone(view.active);
  last.id=50;view.history.push(last);
  view.active.idea.title='Private business\r\nORGANIZER:someone@example.com';
  view.active.idea.steps[0]='Private owner\\,;\r\nURL:https://private.invalid';
  const before=structuredClone(view),calendar=pilotCalendar(view,71);
  assert.deepEqual(view,before);
  assert.ok(calendar.startsWith('BEGIN:VCALENDAR\r\nVERSION:2.0\r\n'));
  assert.ok(calendar.endsWith('END:VCALENDAR\r\n'));
  assert.doesNotMatch(calendar.replace(/^UID:.*$/gm,''),/Private|78345|@example|secret|ORGANIZER|ATTENDEE|URL:|https?:|project=|2251|1401|\uFFFD/);
  assert.doesNotMatch(calendar.replaceAll('\r\n',''),/[\r\n]/);
  assert.ok(calendar.split('\r\n').every(line=>Buffer.byteLength(line)<=75));
  assert.ok(calendar.includes('\r\n '));
  const unfolded=calendar.replaceAll('\r\n ','');
  assert.equal((unfolded.match(/BEGIN:VEVENT/g)||[]).length,4);
  assert.equal((unfolded.match(/CLASS:PRIVATE/g)||[]).length,4);
  assert.equal((unfolded.match(/ACTION:DISPLAY/g)||[]).length,4);
  assert.match(unfolded,/DTSTART;VALUE=DATE:20280229\r\nDTEND;VALUE=DATE:20280301/);
  assert.match(unfolded,/DTSTART;VALUE=DATE:20280323\r\nDTEND;VALUE=DATE:20280324/);
  assert.ok(unfolded.includes('\\,'));
  assert.equal(new Set(ids(calendar)).size,4);
});

test('Calendar identity survives check-ins and query reordering while staying distinct by business and cycle',()=>{
  const view=sample(),uids=ids(pilotCalendar(view,71));
  assert.ok(ids(pilotCalendar(view,72)).every(id=>!uids.includes(id)));
  view.revision++;view.today='2028-03-13';view.active.weeks[0].entry.done=true;
  view.href='/ros/grow/learn?tab=market&project=78345#pilot';
  assert.deepEqual(ids(pilotCalendar(view,71)),uids);
  view.href='/ros/grow/learn?project=78346&tab=market';
  assert.ok(ids(pilotCalendar(view,71)).every(id=>!uids.includes(id)));
  view.href=sample().href;view.active.id++;
  assert.ok(ids(pilotCalendar(view,71)).every(id=>!uids.includes(id)));
});

test('report summaries include the decision window and matched changes only once per cycle',()=>{
  const view=sample(),c=view.active;
  c.review={status:'overdue',remainingCents:850,remainingMinutes:59,targetGap:4,
    week:2,dueDay:'2028-03-07',comparison:null};
  const [row,...weeks]=rowsOf(view);
  assert.equal(row['Next review'],'2028-03-07');
  assert.equal(row['Review status'],'overdue');
  assert.equal(row['Remaining budget (USD)'],'8.50');
  assert.equal(row['Remaining minutes'],'59');
  assert.equal(row['Results still needed'],'4');
  assert.equal(row['Prior test ID'],'');
  c.totals.complete=true;
  c.review.comparison={id:17,startDay:'2027-05-01',endDay:'2027-05-30',countDelta:-2,spendDeltaCents:-450,minutesDelta:12};
  const [compared]=rowsOf(view);
  assert.equal(compared['Prior test ID'],'17');
  assert.equal(compared['Result change vs prior test'],'-2');
  assert.equal(compared['Spend change vs prior test (USD)'],'-4.50');
  assert.equal(compared['Minutes change vs prior test'],'12');
  assert.ok(weeks.every(w=>w['Remaining budget (USD)']==='' && w['Next review']===''));
});
