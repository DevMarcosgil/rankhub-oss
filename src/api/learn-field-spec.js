// Public contracts for owner tools. No server imports here. The local MCP
// client reads these schemas without a database connection.
const object=properties=>({type:'object',properties,required:Object.keys(properties)});
const array=items=>({type:'array',items});
const string={type:'string'};
const bool={type:'boolean'};
const count={type:'integer',minimum:0};
const positive={type:'integer',minimum:1};
const measurement={type:['number','null'],minimum:0};
const day={type:'string',format:'date'};
const dateOrNull={...day,type:['string','null']};

const dimension={type:'string',maxLength:160,pattern:'^[^\\u0000-\\u001f\\u007f]*$',
  description:'Exact label from options. Leave out to include every value.'};
const dimensions={crew:dimension,rep:dimension,source:dimension,type:dimension};
export const productionQuery={
  days:{type:'integer',enum:[7,30,90,180,365],default:30,
    description:'Calendar days for completed jobs. The comparison uses the preceding period of equal length.'},
  staleDays:{...positive,maximum:365,default:14,description:'Minimum days in the current stage for an active job to be stalled.'},
  ...dimensions,
  view:{type:'string',enum:['all','stalled','blocked','late','completed','unplanned','overrun'],default:'all',
    description:'Filter only the job list. Late means an overdue task, unplanned means no build start and overrun means past the build end.'},
  page:{...positive,maximum:1000000,default:1,description:'One-based job list page. Requests above the last page return the last page.'},
};
const workload={
  active:count,stageTracked:count,medianDays:measurement,oldestDays:measurement,
  openTasks:count,lateTasks:count,stalled:count,blocked:count,late:count,unplanned:count,overrun:count,
};
const delivery={
  completed:count,previous:count,perDay:{type:'number',minimum:0,description:'Completed jobs per calendar day.'},
  cycleDays:{...measurement,description:'Median days from contract to completion for jobs with known dates.'},
  cycleTracked:count,timeTracked:count,minutes:measurement,onTime:count,endTracked:count,
};
const job=object({
  id:positive,code:string,stage:string,crew:string,type:string,rep:string,source:string,
  completed:bool,stageDays:measurement,contract:dateOrNull,start:dateOrNull,end:dateOrNull,finished:dateOrNull,
  cycleDays:measurement,onTime:{type:['boolean','null']},openTasks:count,blockers:count,lateTasks:count,
  minutes:measurement,
  laborSample:{...count,description:'Other completed, time-tracked jobs of the same type in the selected period and filters.'},
  referenceMinutes:{...measurement,description:'Median logged minutes from at least three other comparable jobs.'},
  laborDeltaMinutes:{type:['number','null'],description:'Logged minutes minus the reference. A negative value means fewer minutes logged.'},
  estimateState:{type:'string',enum:['none','draft','ambiguous','incomplete','locked'],
    description:'Current internal estimate. Locked requires exactly one current estimate with all item hours verified. This conveys no customer approval.'},
  estimateId:{type:['integer','null'],minimum:1},
  estimateLines:{type:['integer','null'],minimum:0,description:'Priced item lines on the unique locked estimate.'},
  estimatedLines:{type:['integer','null'],minimum:0,description:'Item lines with verified quantities and labor hours.'},
  estimatedMinutes:{...measurement,description:'Locked internal estimate in minutes, only with complete coverage.'},
  estimateDeltaMinutes:{type:['number','null'],description:'Stopped timers in minutes minus the locked estimate. Positive means above plan.'},
  stalled:bool,blocked:bool,late:bool,unplanned:bool,overrun:bool,
});
export const productionResult=object({
  asOf:day,from:day,priorFrom:day,filters:object(productionQuery),
  summary:object({...workload,...delivery,undated:{...count,description:'Closed jobs without a valid completion date.'},
    estimatedJobs:{...count,description:'Active or completed jobs with a fully verified internal estimate.'},
    estimateCompared:{...count,description:'Jobs with both a verified internal estimate and logged labor.'}}),
  stages:array(object({label:string,...workload})),crews:array(object({label:string,...workload,...delivery})),
  daily:array(object({date:day,count})),
  options:object(Object.fromEntries(Object.keys(dimensions).map(k=>[k,array(string)]))),
  total:count,page:positive,pages:positive,pageSize:positive,rows:array(job),
});

const site={type:'string',pattern:'^[a-f0-9]{24}$',description:'Site key from website_health.'};
const check={type:'string',pattern:'^[a-z0-9_-]{1,60}$',description:'Check ID on the selected site.'};
export const websiteFields={
  site,check,revision:{...count,maximum:Number.MAX_SAFE_INTEGER,description:'Current task revision. Use zero when task is null.'},
  confirm:{type:'boolean',const:true,description:'Set true only after approval for this specific website task change.'},
};
export const websiteChanges={
  due:{...dateOrNull,pattern:'^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$',description:'Due date in YYYY-MM-DD format. Use null to remove it.'},
  note:{type:'string',maxLength:500,pattern:'^[^\\u0000]*$',description:'Private task note. Use an empty string to clear it.'},
};
export const websiteUpdateRule={if:{properties:{action:{const:'update'}}},then:{anyOf:[{required:['due']},{required:['note']}]}};

const task=object({
  id:positive,site,check,revision:positive,due:dateOrNull,note:string,
  status:{type:'string',enum:['queued','in_progress','resolved','dismissed']},
  updatedBy:positive,updatedAt:{type:'string',format:'date-time'},
});
const trackedTask=object({...task.properties,open:bool,overdue:bool});
const checkResult=object({
  id:check,label:string,status:{type:'string',enum:['pass','urgent','review','unknown']},
  detail:string,action:string,source:string,observedAt:{type:['string','null']},
  task:{...trackedTask,type:['object','null']},
});
export const websiteResult=object({
  asOf:day,summary:object({urgent:count,review:count,unknown:count,pass:count,open:count,overdue:count}),
  sites:array(object({key:site,host:{type:['string','null']},label:string,checks:array(checkResult),
    observations:{...array(object({at:{type:'string',format:'date-time'},http:{type:['integer','null']},
      outcome:{type:'string',enum:['reached','failed','redirect','empty']},loadMs:measurement})),
      maxItems:12,description:'Newest saved homepage checks from the past 30 days. Sampling is irregular.'}})),
  retired:{...array(trackedTask),description:'Open tasks for checks no longer present. Resolve or dismiss them using the saved identifiers.'},
});
export const websiteSaved=object({action:task});
