import {fail,str} from '../crm/store.js';
import {dateOf} from '../field/store.js';
import {dueOnFor,nextPeriod} from './leases.js';

export const roles={owner:'Billing owner',chair:'Chair',treasurer:'Treasurer',secretary:'Secretary',director:'Director',reviewer:'Architectural reviewer'};
export const kinds={violation:'Violation',architecture:'Architectural request',dues:'Monthly dues',assessment:'Special assessment',motion:'Board motion'};
export const stages={reported:'Reported',notified:'Notice recorded',review:'Voting',upheld:'Upheld',cured:'Cured',withdrawn:'Withdrawn',
  approved:'Approved',dismissed:'Dismissed',declined:'Declined',no_quorum:'No quorum',reopened:'Rescheduled'};
export const choices={yes:'Yes',no:'No',abstain:'Abstain',absent:'Absent'};
export const isFinancial=kind=>kind==='dues'||kind==='assessment';
export const hasLot=kind=>kind==='violation'||kind==='architecture';
export const required=(value,label,max=500)=>str(value,{min:1,max,label});
export function duesDates(first,count){
  const day=dateOf(required(first,'Date',10));
  if(day<'1000-01-01'||day>'9998-12-31'||!/^([1-9]|1[0-2])$/.test(required(count,'Months',2))) fail(400,'Choose a real date and 1 to 12 months.');
  let period=day.slice(0,7);
  return Array.from({length:Number(count)},()=>{
    const due=dueOnFor(period,day.slice(-2));
    period=nextPeriod(period);
    return due;
  });
}
export function rollCall(ballots){
  const total=ballots.length;
  const left=ballots.filter(v=>!v.choice).length;
  const yes=ballots.filter(v=>v.choice==='yes').length;
  const present=total-left-ballots.filter(v=>v.choice==='absent').length;
  const needed=Math.floor(total/2)+1;
  const outcome=!total||left?null:present<needed?'no_quorum':yes>=needed?'approved':'declined';
  return {total,left,yes,present,needed,outcome};
}
