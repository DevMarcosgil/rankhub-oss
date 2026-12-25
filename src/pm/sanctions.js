import {businessDay,businessTime} from '../field/store.js';
import {managedProperties} from './operations.js';
import {mountWorkspace} from './workspace.js';
import {vendorAccess} from './vendors.js';
import {pickSource} from './sanctions-sources.js';
import {readQueue} from './sanctions-queue.js';
import {canReview,caseRecord,createReview} from './sanctions-records.js';

export {scanNames} from './sanctions-files.js';

const choices={escalated:'Referred for further review',distinct:'Different identity confirmed',reviewed:'Manual verification recorded'};

export function mountSanctions(app){
  mountWorkspace(app,{slug:'sanctions',title:'Sanctions review',access:canReview,
    async run(ctx){
      const {scope,base,post,input}=ctx;
      const {date}=businessDay();
      const vendorsEnabled=vendorAccess(ctx);
      const page={date,businessTime,choices,queue:null,properties:[],review:null,picker:null,vendorsEnabled};
      if(!post&&input.source!==undefined)return {...page,picker:await pickSource(ctx)};
      const detail=id=>({redirect:base+'&review='+id});
      if(post&&input.action==='check')return detail(await createReview(ctx,date));
      if(post?input.action!=='find':input.review!==undefined){
        const review=await caseRecord(ctx,date,choices);
        return post?detail(review.id):{...page,review};
      }
      const queue=await readQueue(scope,base,input,date,post,vendorsEnabled);
      return {...page,queue,properties:await managedProperties(scope)};
    }
  });
}
