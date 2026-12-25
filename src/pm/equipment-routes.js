import {fail} from '../crm/store.js';
import {fmtDate} from '../field/store.js';
import {woVisibility} from '../field/work-orders.js';
import {gateDecision} from '../ui/roles.js';
import {directOwner} from '../launch/feature-panel.js';
import {appsFor} from '../entitlements.js';
import {mountWorkspace} from './workspace.js';
import {equipmentChange,equipmentData} from './equipment.js';

export function mountEquipment(app){
  mountWorkspace(app,{
    slug:'equipment',title:'Equipment and parts',
    access:({rights,grants,seat})=>rights.jobs&&rights.edit&&grants.has('jobs.edit')&&!grants.has('crm.assigned_only')&&
      (!seat||gateDecision({level:seat.access?.jobs,method:'POST'})==='allow'),
    async run({scope,req,post,input,base,financial,grants}){
      if(!(await woVisibility(scope)).all) fail(403,'Equipment management needs access to all work orders.');
      const apps=await appsFor(scope.workspaceId,{plan:req.auth.workspace.plan});
      const stock=directOwner(req.auth)&&financial&&grants.has('admin')&&apps.has('field')&&req.apps.has('field')&&req.packScope?.canMoney!==false;
      if(post){
        if(req.query.property!==undefined&&String(req.query.property)!==String(input.property)) fail(400,'Choose one property.');
        const asset=await equipmentChange(scope,apps,input,stock);
        return {redirect:base+'&property='+Number(input.property)+'&asset='+asset+'&saved=1'};
      }
      return {...await equipmentData(scope,input,stock),fmtDate,saved:input.saved==='1'};
    },
  });
}
