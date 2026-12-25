import {exportBuildings,worklistExport,saveReview} from './worklist-export.js';
import {historyPage,retryDelivery} from './delivery-history.js';
import {q} from '../db.js';
import {can} from '../security.js';
import {fail} from '../crm/store.js';
import {mountWorkspace} from './workspace.js';
import {validId} from './operations-access.js';
import {eventTypes} from './subscriptions.js';

export function mountIntegrations(app){
  mountWorkspace(app,{slug:'integrations',title:'Property integrations',
    access:({rights,req,grants})=>req.auth.user.role==='owner'&&can(req.auth,'publish')&&rights.admin&&rights.editLeases&&
      !grants.has('properties.assigned_only')&&!grants.has('crm.assigned_only'),
    async run({scope,base,req,post,input,grants,rights,seat}){
      const ids=[scope.workspaceId,scope.projectId];
      const crm=req.apps.has('crm');
      const [endpoint,digest]=typeof input.endpoint==='string'&&/^[1-9]\d*-[a-f0-9]{64}$/.test(input.endpoint)?input.endpoint.split('-'):[];
      if(post){
        if(input.action==='review-plan')return saveReview({scope,base,input,grants,rights,seat});
        if(input.action==='retry-delivery'){
          if(!crm) fail(403,'Active CRM access is required for webhook retries.');
          await retryDelivery(scope,input);
          return {redirect:base+'&queued=1#deliveries'};
        }
        if(input.action==='revoke'&&validId(input.subscription)){
          const result=await q(`UPDATE pm_event_subscriptions SET active_slot=id,revoked_at=NOW(3),revoked_by=?
            WHERE workspace_id=? AND project_id=? AND id=? AND active_slot=0`,[scope.userId,...ids,input.subscription]);
          if(!result.affectedRows) fail(404,'Subscription not found.');
        }else if(input.action==='publish-subscription'&&crm&&input.confirm==='yes'&&validId(endpoint)&&
          typeof input.event==='string'&&Object.hasOwn(eventTypes,input.event)){
          try{
            const result=await q(`INSERT INTO pm_event_subscriptions
              (workspace_id,project_id,endpoint_id,endpoint_hash,event_name,approved_by)
              SELECT workspace_id,project_id,id,SHA2(url,256),?,? FROM crm_webhook_endpoints
              WHERE workspace_id=? AND project_id=? AND id=? AND active=1 AND url LIKE 'https://%' AND SHA2(url,256)=?`,[input.event,scope.userId,...ids,endpoint,digest]);
            if(!result.affectedRows) fail(409,'The connection changed. Reload and verify the destination.');
          }catch(e){
            if(e.errno===1062) fail(409,'That event is already connected.');
            throw e;
          }
        }else fail(400,'Choose an active connection, event and approval.');
        return {redirect:base};
      }
      if(input.download!==undefined&&!['queue','deliveries'].includes(input.download))fail(400,'Choose a report.');
      const work=await worklistExport({scope,base,input,grants,rights,seat});
      if(input.download==='queue')return work;
      const buildings=work?await exportBuildings(scope):[];
      if(input.download!==undefined&&!crm)fail(403,'CRM access is required to export deliveries.');
      const history=crm?await historyPage(scope,input,base):null;
      if(input.download==='deliveries')return history;
      const endpoints=crm?await q("SELECT id,name,url,SHA2(url,256) digest FROM crm_webhook_endpoints WHERE workspace_id=? AND project_id=? AND active=1 AND url LIKE 'https://%' ORDER BY name",ids):[];
      const subscriptions=await q(`SELECT s.id,s.event_name,s.endpoint_id,e.name,
        (e.active=1 AND e.url LIKE 'https://%' AND s.endpoint_hash=SHA2(e.url,256)) enabled,
        (SELECT d.status FROM crm_webhook_deliveries d WHERE d.workspace_id=s.workspace_id AND d.project_id=s.project_id
          AND d.endpoint_id=s.endpoint_id AND d.delivery_key LIKE CONCAT('property:',s.id,':%') ORDER BY d.id DESC LIMIT 1) latest
        FROM pm_event_subscriptions s LEFT JOIN crm_webhook_endpoints e ON e.workspace_id=s.workspace_id
          AND e.project_id=s.project_id AND e.id=s.endpoint_id
        WHERE s.workspace_id=? AND s.project_id=? AND s.active_slot=0 ORDER BY s.id DESC`,ids);
      return {crm,work,buildings,history,queued:input.queued==='1',subscriptions,eventTypes,endpoints:endpoints.map(e=>({name:e.name,id:e.id+'-'+e.digest,host:new URL(e.url).host}))};
    }
  });
}
