import {fail} from '../crm/store.js';
import {fmtDate} from '../field/store.js';
import {toCsv} from '../util/csv.js';
import {mountWorkspace} from './workspace.js';
import {dollars} from './rent-review-model.js';
import {sources} from './applications.js';
import {forecast} from './forecast.js';
import {cases,prices} from './forecast-model.js';

function download(result){
  if(result.leasing){
    const cols=['Property','Inquiry from','Through','Source','Inquiries','Tours','Submissions','Drafts','Started',
      'Signature on file','Conversion','Recorded spend USD','Cost per inquiry USD','Cost per signed lease USD'];
    const {from,through,summary}=result.leasing;
    return {filename:'leasing-performance.csv',csv:toCsv(cols.map((label,key)=>({label,key})),
      summary.map(r=>[result.property.name,from,through,sources[r.source],r.inquiries,r.tours,r.submitted,r.drafted,r.started,r.signed,
        r.conversion,dollars(r.spend),dollars(r.perInquiry),dollars(r.perSigned)]))};
  }
  if(!result.report||result.obs)fail(400,'Choose a forecast or leasing report to export.');
  const cols=['Property','Plan','As of','Case','Month','Unleased days','Move-ins','Recorded rent USD','Assumed rent USD',
    'Concessions USD','Receipts USD','Expenses USD','Closing cash USD'];
  const {report}=result;
  const rows=Object.entries(report.scenarios).flatMap(([key,m])=>m.rows.map(r=>[
    result.property.name,result.name,report.today,cases[key],r.month,r.empty,r.moves,
    ...[r.scheduled,r.assumed,r.concession,r.receipts,r.expenses,r.cash].map(dollars)]));
  return {filename:'lease-forecast.csv',csv:toCsv(cols.map((label,key)=>({label,key})),rows)};
}

export function mountForecast(app){
  mountWorkspace(app,{
    slug:'forecast',title:'Rent forecast',
    access:({rights,financial})=>rights.editLeases&&financial&&rights.saveStatement,
    async run({scope,post,input,base}){
      const result=await forecast(scope,input,post);
      if(result.destination)return {redirect:base+'&property='+input.property+result.destination};
      if(!post&&input.format==='csv')return download(result);
      const root=result.property?base+'&property='+result.property.id:base;
      return {root,properties:null,obs:null,leasing:null,signature:null,saved:null,history:[],sources,cases,prices,fmtDate,dollars,...result};
    },
  });
}
