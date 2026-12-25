import {fail} from '../crm/store.js';
import {gateDecision} from '../ui/roles.js';
import {can} from '../security.js';
import {businessDay,businessTime,fmtDate} from '../field/store.js';
import {mountWorkspace} from './workspace.js';
import {cardAccess,stages,steps} from './applications.js';
import {callQueue,callDetails,logCall,outcomes,permissions,bridgeCall,handoffs} from './leasing-calls.js';

export function mountLeasingCalls(app){
  mountWorkspace(app,{
    slug:'leasing-calls',title:'Leasing calls',access:cardAccess,
    async run({scope,post,req,input,base,rights,seat}){
      const admin=!!(rights.admin&&req.apps.has('crm')&&can(req.auth,'admin')&&
        (!seat||gateDecision({level:seat.access?.calls,method:'POST'})==='allow'));
      if(post){
        if(req.query.card!==undefined&&String(req.query.card)!==String(input.card)) fail(400,'Choose one guest card.');
        if(input.action==='preview'&&input.card===undefined)fail(400,'Choose a guest card.');
        if(input.action==='resolve-bridge'&&(!admin||req.query.share_view==='1'))
          fail(403,'Open the workspace as a CRM manager to verify callback results.');
        if(input.action==='bridge'&&(!can(req.auth,'run')||req.query.share_view==='1'))
          fail(403,'Open the workspace as a CRM manager before calling.');
        if(input.action!=='preview'){
          const id=await (input.action==='bridge'?bridgeCall:logCall)(scope,input,admin);
          return {redirect:base+'&card='+id+'&saved=1'};
        }
      }
      const data=input.card!==undefined?await callDetails(scope,input.card,admin,post?input:null):await callQueue(scope,input,admin);
      return {admin,card:null,stages,steps,outcomes,permissions,handoffs,fmtDate,businessTime,today:businessDay().date,saved:input.saved==='1',...data};
    }
  });
}
