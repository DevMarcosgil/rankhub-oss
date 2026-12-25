import {fail} from '../crm/store.js';
import {appsFor} from '../entitlements.js';
import {mountWorkspace} from './workspace.js';
import {yearEnd,recordYearEnd,yearEndCsv,forms,states} from './year-end.js';

export function mountYearEnd(app){
  mountWorkspace(app,{
    slug:'year-end',title:'Year-end review',
    access:({rights,financial,grants})=>rights.admin && financial && rights.saveStatement &&
      grants.has('books.view') && grants.has('books.close') && !grants.has('properties.assigned_only'),
    async run({scope,req,input,post,base,grants}){
      if(!req.apps.has('books') || !(await appsFor(scope.workspaceId,{plan:req.auth.workspace.plan})).has('books')){
        if(post||input.format==='csv') fail(403,'Enable Books before running this report.');
        return {report:null};
      }
      if(post && (!input.year || (req.query.year!==undefined && req.query.year!==input.year))) fail(400,'Choose one year.');
      const report=await yearEnd(scope,input.year);
      const detail=base+'&year='+report.year;
      if(post){
        await recordYearEnd(scope,report,input);
        return {redirect:detail+'#case-'+input.recipient};
      }
      if(input.format==='csv') return {csv:yearEndCsv(report),filename:'year-end-'+report.year+'.csv'};
      const bankAllowed=grants.has('books.edit');
      return {report,detail,forms,states,bankAllowed,ledgerAllowed:bankAllowed&&req.auth.user.role==='owner'};
    },
  });
}
