import {mountWorkspace} from './workspace.js';
import {businessDay,fmtDate} from '../field/store.js';
import {addDays} from './leases.js';
import {methods} from './recoveries-model.js';
import {decideReview,recoveryForm,recoveryIndex,reviewDetail,saveReview} from './recoveries.js';

export function mountRecoveries(app){
  mountWorkspace(app,{
    slug:'recoveries',title:'Expense allocations',
    access:({rights,financial})=>rights.editLeases&&financial&&rights.saveStatement,
    async run({scope,post,input,base}){
      if(post){
        const id=input.action==='review'?await saveReview(scope,input):await decideReview(scope,input);
        return {redirect:base+'&batch='+id};
      }
      const today=businessDay().date;
      const lastEnd=addDays(today.slice(0,7)+'-01',-1);
      const locals={today,lastEnd,fmtDate,methods,index:null,form:null,detail:null};
      if(input.batch!==undefined)locals.detail=await reviewDetail(scope,input.batch);
      else if(input.property!==undefined)locals.form=await recoveryForm(scope,input);
      else locals.index=await recoveryIndex(scope,input.before);
      return locals;
    },
  });
}
