import { fail } from '../crm/store.js';
import { pilotRead, pilotWrite, pilotDay } from './market-pilot-store.js';
import { pilotTools } from './market-pilot.js';
import { pilotCsv, pilotCalendar } from './market-pilot-exports.js';
import { trainingPage } from './navigation.js';

function integer(v){
  if(!['number','string'].includes(typeof v)||!/^\d{1,10}$/.test(String(v)))fail(400,'Enter a whole number in every count and time field.');
  return Number(v);
}
// Parse the dollars and cents independently to avoid rounding a posted decimal.
function cents(v){
  if(!['number','string'].includes(typeof v)||!/^\d{1,7}(?:\.\d{1,2})?$/.test(String(v)))
    fail(400,'Enter an amount in dollars with up to two decimal places.');
  const [dollars,fraction='']=String(v).split('.');
  return 100*Number(dollars)+Number(fraction.padEnd(2,'0'));
}
function command(b){
  const input={action:b.action,revision:integer(b.revision),confirm:b.confirm==='yes'};
  if(b.action==='start'){
    Object.assign(input,{gameRevision:integer(b.gameRevision),idea:b.idea,baseline:integer(b.baseline),
      target:integer(b.target),hoursLimit:integer(b.hoursLimit),budgetCents:cents(b.budget)});
    if(b.startDay!==undefined)input.startDay=b.startDay;
  }else if(b.action==='record'){
    if(b.done!==undefined&&b.done!=='yes')fail(400,'Check the task status.');
    Object.assign(input,{week:integer(b.week),count:integer(b.count),spendCents:cents(b.spend),
      minutes:integer(b.minutes),done:b.done==='yes'});
  }else if(b.action==='finish')input.decision=b.decision;
  return input;
}

// Called after the campaign's owner, project, Grow and SEO checks.
export async function pilotPage(req,reply,locals){
  const s=req.packScope,json=req.query.format==='json';
  const render=(pilot,error='',draft={})=>trainingPage(req,reply,'ros/page-market-pilot.ejs','Market Campaign',{
    ...locals,pilot,error,draft,pilotDay,
    related:id=>pilotTools(id).filter(t=>req.canOpenRelated?.(t.route)).map(t=>({
      label:t.label,href:t.route+'?project='+s.projectId,
    })),
  });
  try{
    if(req.method==='POST'){
      const input=command(req.body||{});
      const saved=await pilotWrite(s,input);
      if(json)return saved;
      return reply.redirect(saved.href+(input.action==='finish'?'#pilot-history':'#pilot-progress'),303);
    }
    const view=await pilotRead(s);
    if(req.query.download==='pilot'){
      if(!view.csvHref)fail(409,'Start an experiment to download the log.');
      return reply.type('text/csv; charset=utf-8')
        .header('Content-Disposition','attachment; filename="business-experiments.csv"').send(pilotCsv(view));
    }
    if(req.query.download==='calendar'){
      if(!view.calendarHref)fail(409,'Start an experiment to download reminders.');
      return reply.type('text/calendar; charset=utf-8')
        .header('Content-Disposition','attachment; filename="experiment-reviews.ics"').send(pilotCalendar(view,s.userId));
    }
    return json?view:render(view);
  }catch(e){
    if(!e.crm)throw e;
    reply.code(e.statusCode);
    if(json||req.method!=='POST'||![400,409].includes(e.statusCode))return reply.send({error:e.message});
    // A malformed edit may fail validation before the version check. Never
    // combine an old draft with the newest save token or a replacement pilot.
    const view=await pilotRead(s),form=req.body||{};
    if(String(form.revision)!==String(view.revision)||
        (form.action==='start'&&String(form.gameRevision)!==String(view.gameRevision))){
      reply.code(409);
      return render(view,'The tracker or game changed. Review the latest figures before saving.');
    }
    return render(view,e.message,e.statusCode===400?form:{});
  }
}
