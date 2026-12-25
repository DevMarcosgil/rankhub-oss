import {appsFor} from '../entitlements.js';
import {fail} from '../crm/store.js';
import {can} from '../security.js';
import {mountWorkspace} from './workspace.js';
import {access,changeBank,readBank} from './bank-feed.js';
import {bankPushRoutes} from './bank-feed-push.js';
import {simplefinAction,simplefinView} from './bank-feed-simplefin.js';

export function mountBankFeed(app){
  app.register(bankPushRoutes);
  mountWorkspace(app,{
    slug:'bank-feed',title:'Bank feeds and reconciliation',access,
    async run({scope,req,input,post,base}){
      if(!req.apps.has('books')||!(await appsFor(scope.workspaceId,{plan:req.auth.workspace.plan})).has('books')){
        if(post)fail(403,'Enable Books before managing bank feeds.');
        return {books:false};
      }
      const owner=req.auth.user.role==='owner'&&can(req.auth,'admin')&&can(req.auth,'run')&&req.query.share_view!=='1';
      if(post){
        if(req.query.bank!==undefined&&req.query.bank!==input.bank)fail(400,'Choose one bank account.');
        if(typeof input.action==='string'&&input.action.startsWith('simplefin-')){
          if(!owner)fail(403,'Only the workspace owner can manage a SimpleFIN grant.');
          const fields={...input};
          delete input.simplefin_token;
          await simplefinAction(scope,fields,app.pmSimplefinTransport);
          return {redirect:base+'&bank='+input.bank+'&done='+input.action+'#simplefin'};
        }
        if((input.action==='connect'||input.action==='disconnect')&&!can(req.auth,'admin'))
          fail(403,'Only a workspace administrator can manage feed keys.');
        await changeBank(scope,input);
        return {redirect:base+'&bank='+input.bank+'&done='+input.action};
      }
      const data=await readBank(scope,input);
      const simplefin=owner&&data.bank?await simplefinView(scope,data.bank):null;
      const messages={
        'simplefin-claim':'SimpleFIN connected. Select the matching USD account before importing.',
        'simplefin-map':'Mapping saved. Select the period to review and refresh.',
        'simplefin-list':'Account list updated. No transactions imported.',
        'simplefin-reviewed':'Review acknowledged. No transaction was edited.',
        'simplefin-refresh':'Refresh complete. Review the results and compare your statement.',
        'simplefin-disconnect':'Local grant removed. Revoke the access token in SimpleFIN Bridge as well.',
        connect:'Adapter public key registered. Check for a signed delivery below.',
        disconnect:'Feed disconnected. Existing records remain in Books.',
        match:'Linked the bank line to its ledger entry.',begin:'Statement opened. Confirm cleared entries in Books.'};
      return {...data,simplefin,books:true,manage:can(req.auth,'admin'),
        done:typeof input.done==='string'&&Object.hasOwn(messages,input.done)?messages[input.done]:null};
    }
  });
}
