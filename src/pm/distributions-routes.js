import {isBankAction,bankChecksCsv} from './distributions-bank.js';
import {fail} from '../crm/store.js';
import {appsFor} from '../entitlements.js';
import {mountWorkspace} from './workspace.js';
import {distributionQueue,distributionReview} from './distributions.js';
import {allocationCsv} from './distributions-model.js';
import {dollars} from './rent-review-model.js';

export function mountDistributions(app){
  mountWorkspace(app,{
    slug:'distributions',title:'Owner distributions',
    access:({financial,rights})=>financial && rights.saveStatement,
    async run({scope,req,input,post,base,grants,rights}){
      if(!post && input.statement===undefined) return {review:null,queue:await distributionQueue(scope)};
      if(post && req.query.statement!==undefined && req.query.statement!==input.statement) fail(400,'Choose one worksheet.');
      const canLink=rights.admin && grants.has('books.view') && !grants.has('properties.assigned_only') && req.apps.has('books') &&
        (await appsFor(scope.workspaceId,{plan:req.auth.workspace.plan})).has('books');
      const canSettle=canLink && grants.has('books.close');
      const review=await distributionReview(scope,input,post,canLink,canSettle);
      const detail=base+'&statement='+review.statementId;
      if(post) return {redirect:detail+(isBankAction(input.action)?'#bank-checks':'#split')};
      if(input.format==='bank-csv'){
        if(!canSettle) fail(403,'Bank review requires full property and Books closing access.');
        if(!review.bank) fail(409,'Approve a distribution before exporting the review.');
        return {csv:bankChecksCsv(review),filename:'owner-bank-checks-'+review.statementId+'.csv'};
      }
      if(input.format==='csv'){
        if(!review.result) fail(409,'Approve the allocation before exporting.');
        if(input.owner!==undefined && !review.result.owners.some(o=>String(o.id)===input.owner)) fail(404,'Owner not found.');
        return {csv:allocationCsv(review.statement,review.result,Number(input.owner)||null),
          filename:'owner-distributions-'+review.statementId+(input.owner?'-'+input.owner:'')+'.csv'};
      }
      return {review,detail,canLink,canSettle,dollars,canPublish:rights.admin && !grants.has('properties.assigned_only')};
    },
  });
}
