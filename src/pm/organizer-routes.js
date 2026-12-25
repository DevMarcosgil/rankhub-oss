import {toCsv} from '../util/csv.js';
import {fail} from '../crm/store.js';
import {q} from '../db.js';
import {businessDay} from '../field/store.js';
import {addDays} from './leases.js';
import {mountWorkspace} from './workspace.js';
import {types,kinds,orgId,orgDate,orgProperties,fieldsPage,organizerAction} from './organizer.js';
import {agenda} from './organizer-agenda.js';
import {orgAudit} from './organizer-audit.js';

export function mountOrganizer(app){
  mountWorkspace(app,{
    slug:'organizer',title:'Property organizer',access:({rights})=>rights.view,
    async run(ctx){
      const {scope:s,rights,input,req,post,base}=ctx;
      const canManage=rights.admin&&['owner','admin'].includes(req.auth.user.role);
      if(post){
        if(req.query.property!==undefined&&String(req.query.property)!==String(input.property))
          fail(400,'Choose one property for this action.');
        return {redirect:base+await organizerAction(s,input,rights,canManage)};
      }
      const tab=input.tab||'agenda';
      if(!['agenda','fields','audit'].includes(tab)) fail(400,'Choose a section.');
      if(tab==='audit'&&!canManage) fail(403,'Workspace administrator access is required.');
      const today=businessDay().date;
      const shared={today,canManage,tab,types,kinds};
      const properties=await orgProperties(s,tab==='audit');
      const canSeeUnlinked=tab==='audit'&&req.auth.user.role==='owner'&&
        !['properties.assigned_only','crm.assigned_only','jobs.assigned_only'].some(key=>ctx.grants.has(key));
      const unlinked=tab==='audit'&&input.property==='unlinked';
      if(unlinked&&!canSeeUnlinked) fail(403,'Workspace owner access is required.');
      const property=!unlinked&&input.property?orgId(input.property):null;
      const selected=property?properties.filter(row=>row.id===property):properties;
      if(property&&!selected.length) fail(404,'Property not found.');
      if(tab==='fields') return {...shared,properties,...await fieldsPage(s,rights,input,selected,canManage)};
      const from=input.from?orgDate(input.from,'Start date'):tab==='audit'?addDays(today,-30):today;
      const to=input.to?orgDate(input.to,'End date'):tab==='audit'?today:addDays(from,30);
      if(to<from||to>addDays(from,365)) fail(400,'Choose dates in order within one year.');
      const actor=input.actor?orgId(input.actor):null;
      const page=input.page?orgId(input.page):1;
      if(page>1000000) fail(400,'Choose an earlier page.');
      const range={from,to,actor,page,unlinked,canSeeUnlinked,completed:input.completed==='yes',property};
      if(tab==='audit'){
        const history=await orgAudit(s,selected,range);
        if(input.export==='csv'){
          const columns=['id','time','actor','building','property_id','action','entity_id'].map(key=>({key,label:key==='time'?'time_et':key}));
          return {csv:toCsv(columns,history.rows),filename:'property-activity-'+from+'-'+to+'-'+page+'.csv'};
        }
        const actors=await q('SELECT id,name FROM users WHERE workspace_id=? ORDER BY name,id',[s.workspaceId]);
        return {...shared,properties,actors,range,...history};
      }
      const events=await agenda(ctx,selected,range);
      const offset=(page-1)*75;
      return {...shared,properties,range,addDays,rows:events.slice(offset,offset+75),more:events.length>offset+75,
        total:events.length};
    },
  });
}
