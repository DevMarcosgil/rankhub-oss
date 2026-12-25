import {fail} from '../crm/store.js';
import {businessDay,fmtDate} from '../field/store.js';
import {mountWorkspace} from './workspace.js';
import {managedProperties} from './operations.js';
import {dollars} from './rent-review-model.js';
import {feeId,feeOverview,planFees,generateFees,reviseFees,confirmFee} from './fee-plans.js';
import {reviewWaiver,waiverOverview} from './fee-plans-waivers.js';

export function mountFeePlans(app){
  mountWorkspace(app,{
    slug:'fee-plans',title:'Recurring fees and waivers',
    access:({rights,financial})=>rights.editLeases && financial && rights.saveStatement,
    async run({scope,input,post,base,rights,req}){
      const buildings=await managedProperties(scope);
      const id=input.property===undefined && !post?buildings[0]?.id:feeId(input.property,'property');
      if(post && req.query.property!==undefined && feeId(req.query.property,'property')!==id)
        fail(400,'Choose one property.');
      const building=buildings.find(b=>Number(b.id)===Number(id));
      if(id && !building) fail(404,'Property not found.');
      if(!building) return {buildings,building:null};
      const url=base+'&property='+id;
      let preview=null;
      if(post){
        const action=input.action;
        if(action==='schedule'||action==='preview') preview=await planFees(scope,input);
        else if(action==='cancel'||action==='reprice') await reviseFees(scope,input);
        else if(action==='generate'){
          confirmFee(input);
          await generateFees(scope,{property:id});
        }else if(['policy','request','approve','deny','withdraw'].includes(action)){
          await reviewWaiver(scope,input,rights.admin);
          return {redirect:url+'#waivers'};
        }else fail(400,'Choose a fee action.');
        if(action!=='preview') return {redirect:url+'#schedules'};
      }
      const [overview,waiver]=await Promise.all([feeOverview(scope,id),waiverOverview(scope,id)]);
      return {buildings,building,url,today:businessDay().date,dollars,fmtDate,preview,userId:scope.userId,...overview,...waiver};
    }
  });
}
