import {fail} from '../crm/store.js';
import {appsFor} from '../entitlements.js';
import {mountWorkspace} from './workspace.js';
import {trustAccount,trustBanks} from './trust.js';

export function mountTrust(app){
  mountWorkspace(app,{
    slug:'trust',title:'Trust accounts',
    access:({rights,financial,grants})=>rights.admin && financial && rights.saveStatement &&
      grants.has('books.view') && grants.has('books.close') && !grants.has('properties.assigned_only'),
    async run({req,scope,input,post,base}){
      const books=req.apps.has('books') && (await appsFor(scope.workspaceId,{plan:req.auth.workspace.plan})).has('books');
      if(!books){
        if(post) fail(403,'Enable Books to work with trust accounts.');
        return {books:false};
      }
      if(!post && input.bank===undefined) return {books:true,account:null,banks:await trustBanks(scope)};
      if(post && req.query.bank!==undefined && req.query.bank!==input.bank) fail(400,'Choose one account.');
      const account=await trustAccount(scope,input,post);
      const detail=base+'&bank='+account.bank.id;
      if(post) return {redirect:detail+'#'+(['sign','reopen'].includes(input.action)?'review':'balances')};
      return {books:true,account,detail};
    },
  });
}
