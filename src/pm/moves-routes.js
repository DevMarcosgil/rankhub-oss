import {fail} from '../crm/store.js';
import {handoverPage} from './moves-handover.js';
import {mountWorkspace} from './workspace.js';
import {gateDecision} from '../ui/roles.js';
import {businessDay,fmtDate} from '../field/store.js';
import {movePeople,moveStates} from './lease-move-in.js';
import {responseStates} from './moves-requests.js';
import {moves,actions,bookingStates} from './moves.js';

export function mountMoves(app){
  mountWorkspace(app,{
    slug:'moves',title:'Move desk',
    access:({rights,grants,seat})=>rights.editLeases&&rights.jobs&&grants.has('jobs.edit')&&!grants.has('crm.assigned_only')&&
      (!seat||gateDecision({level:seat.access?.jobs,method:'POST'})==='allow'),
    async run(ctx){
      const {scope,post,input,base}=ctx;
      if(post&&ctx.req.query.property!==undefined&&String(ctx.req.query.property)!==String(input.property))
        fail(400,'Choose one property.');
      const handover=post?['walkthrough','handover','disposition','remittance'].includes(input.action):input.exit!==undefined;
      const result=handover?await handoverPage(ctx):await moves(scope,input,post);
      if(result.redirect||result.csv)return result;
      const root=result.property?base+'&property='+result.property.id:base;
      if(result.suffix)return {redirect:root+result.suffix};
      return {root,today:businessDay().date,fmtDate,actions,bookingStates,responseStates,moveStates,movePeople,
        properties:null,batch:null,entry:null,exitInfo:null,...result};
    }
  });
}
