import {renewalAccess} from './renewal-desk-policy.js';
import {signatureAccess} from './signatures.js';
import {fail} from '../crm/store.js';
import {mountWorkspace} from './workspace.js';
import {renewalDesk,setRenewalPolicy,prepareRenewals,reviewIncrease} from './renewal-desk.js';

export function mountRenewalDesk(app){
  mountWorkspace(app,{
    slug:'renewal-desk',title:'Renewals and rent increases',
    access:renewalAccess,
    async run({input,scope,post,rights,grants,base}){
      const administer=rights.admin && !grants.has('properties.assigned_only');
      let preview=null;
      if(post){
        if(input.action==='policy'){
          if(!administer) fail(403,'A business administrator with access to all properties must set renewal defaults.');
          await setRenewalPolicy(scope,input);
          return {redirect:base};
        }
        if(input.action==='preview'||input.action==='save') preview=await prepareRenewals(scope,input);
        else if(input.action==='apply'||input.action==='withdraw') await reviewIncrease(scope,input);
        else fail(400,'Choose a renewal action.');
        if(!preview) return {redirect:base+'#review'};
      }
      return {...await renewalDesk(scope),administer,preview,canUseForms:signatureAccess({rights,grants})};
    }
  });
}
