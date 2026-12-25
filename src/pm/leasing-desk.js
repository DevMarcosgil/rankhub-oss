import {q,one} from '../db.js';
import {fail,txRetry} from '../crm/store.js';
import {consumeRateLimit} from '../security.js';
import {hashToken,newHexToken} from '../util/token-hash.js';
import {seal,unseal} from '../vault.js';
import {appsFor} from '../entitlements.js';
import {permissionsFor} from '../field/team.js';
import {businessDay,dateOf,fromBusinessTime} from '../field/store.js';
import {cardAccess,createCard,sources,W} from './applications.js';
import {addDays} from './leases.js';
import {propertyFilterSql} from './access.js';
import {rentalUnitSql} from './beds-access.js';
import {validId,pmRights} from './operations-access.js';
import {rosContext} from '../ui/roles.js';
import {mountWorkspace} from './workspace.js';
import {extractFilters,filters,localFilters,selectUnits} from './desk-ai.js';

const join=`FROM pm_units u JOIN pm_properties p ON p.id=u.property_id
  AND p.workspace_id=u.workspace_id AND p.project_id=u.project_id`;
export const vacant=`u.status='vacant' AND p.archived_at IS NULL AND p.status IN ('managed','both') AND `+rentalUnitSql+
  ` AND NOT EXISTS (SELECT 1 FROM pm_leases l WHERE l.workspace_id=u.workspace_id AND l.project_id=u.project_id
  AND l.unit_id=u.id AND (l.status IN ('active','notice') OR (l.status='draft' AND l.activated_at IS NOT NULL)))`;
const bind=(s,hash)=>'tour:'+W(s).join(':')+':'+hash;
const slotFields=`t.id,t.public_label,t.host_id,t.unit_id,t.property_id,t.workspace_id,t.project_id,t.token_hash,
  DATE_FORMAT(t.starts_on,'%Y-%m-%d') day,t.start_time,t.starts_at,t.source_key,t.application_id,t.active_slot`;

async function offer(scope,input){
  const today=businessDay().date;
  if(!validId(input.unit)||typeof input.label!=='string'||!input.label.trim()||input.label.length>140||
     !Object.hasOwn(sources,input.source)||typeof input.source!=='string') fail(400,'Choose a unit, a public description and a source.');
  const day=dateOf(input.on,'Tour date');
  if(!day||day<today||day>addDays(today,60)||!/^([01]\d|2[0-3]):(00|30)$/.test(input.time))
    fail(400,'Pick a half-hour slot within 60 days.');
  const starts=fromBusinessTime(day,input.time);
  if(starts<=new Date()||Number(input.time.slice(0,2))<7||Number(input.time.slice(0,2))>20)
    fail(400,'Choose a future time between 7 am and 8:30 pm Eastern.');
  const vis=await propertyFilterSql(scope);
  const token=newHexToken(),hash=hashToken(token);
  try{
    await txRetry(async db=>{
      const unit=await db.get('SELECT u.id,u.property_id '+join+' WHERE u.workspace_id=? AND u.project_id=? AND u.id=? AND '+vacant+vis.sql+' FOR UPDATE',
        [...W(scope),input.unit,...vis.args]);
      if(!unit) fail(409,'This unit is no longer available.');
      await db.run(`INSERT INTO pm_vacancy_tours (workspace_id,project_id,property_id,unit_id,host_id,
        public_label,source_key,starts_at,starts_on,start_time,token_hash,token_sealed) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
        [...W(scope),unit.property_id,unit.id,scope.userId,input.label.trim(),input.source,starts,day,input.time,hash,
          JSON.stringify(seal(token,bind(scope,hash)))]);
    });
  }catch(e){
    if(e.errno===1062) fail(409,'This unit or host already has a tour at that time. Choose a different slot.');
    throw e;
  }
}

async function openTour(token,body){
  if(!/^[a-f0-9]{32}$/.test(token)) fail(404,'Tour not found.');
  const hash=hashToken(token);
  // The bearer credential resolves the workspace. Every subsequent read is scoped.
  const link=await one(`SELECT t.workspace_id,t.project_id,t.host_id,u.role FROM pm_vacancy_tours t
    JOIN projects p ON p.workspace_id=t.workspace_id AND p.id=t.project_id
    JOIN users u ON u.workspace_id=t.workspace_id AND u.id=t.host_id AND u.deactivated_at IS NULL
    JOIN workspace_members m ON m.workspace_id=t.workspace_id AND m.user_id=t.host_id
    JOIN workspaces w ON w.id=t.workspace_id AND w.delete_requested_at IS NULL
    WHERE t.token_hash=?`,[hash]);
  if(!link||!(await appsFor(link.workspace_id)).has('pm')) fail(404,'Tour not found.');
  const scope={workspaceId:link.workspace_id,projectId:link.project_id,userId:link.host_id};
  const grants=await permissionsFor(scope);
  const auth={kind:'session',workspace:{id:scope.workspaceId},user:{id:scope.userId,role:link.role}};
  const seat=await rosContext(auth,{optionalAssignment:true});
  if(!cardAccess({rights:pmRights({auth},grants,seat),grants})) fail(404,'Tour not found.');
  const vis=await propertyFilterSql(scope);
  return txRetry(async db=>{
    const tour=await db.get('SELECT '+slotFields+' '+join+`
      JOIN pm_vacancy_tours t ON t.workspace_id=u.workspace_id AND t.project_id=u.project_id AND t.unit_id=u.id AND t.property_id=p.id
      WHERE t.workspace_id=? AND t.project_id=? AND t.token_hash=? AND t.active_slot=0 AND t.starts_at>UTC_TIMESTAMP()
      AND t.application_id IS NULL AND `+vacant+vis.sql+' FOR UPDATE',[...W(scope),hash,...vis.args]);
    if(!tour) fail(409,'This time is no longer available. Please ask for another tour.');
    if(body){
      if(body.consent!=='yes') fail(400,'Confirm your request to reserve this visit.');
      const card=await createCard(db,scope,{unit:tour.unit_id,name:body.name,email:body.email,source:tour.source_key,due:tour.day,step:'tour'},
        {publicOrigin:'Public tour reservation · guest consent'});
      await db.run(`UPDATE pm_vacancy_tours SET application_id=?,booked_at=UTC_TIMESTAMP(3)
        WHERE workspace_id=? AND project_id=? AND id=?`,[card.id,...W(scope),tour.id]);
    }
    return {label:tour.public_label,day:tour.day,time:tour.start_time};
  });
}

export function mountLeasingDesk(app){
  mountWorkspace(app,{slug:'leasing-desk',title:'Leasing desk',access:cardAccess,
    async run({scope,post,input,rights,financial,base}){
      const vis=await propertyFilterSql(scope);
      if(post&&input.action==='offer'){
        await offer(scope,input);
        return {redirect:base+'#visits'};
      }
      if(post&&input.action==='cancel'){
        if(!validId(input.tour)) fail(404,'Tour not found.');
        const r=await q(`UPDATE pm_vacancy_tours t JOIN pm_properties p
          ON t.workspace_id=p.workspace_id AND t.project_id=p.project_id AND t.property_id=p.id
          SET t.active_slot=t.id,t.canceled_by=?,t.canceled_at=UTC_TIMESTAMP(3)
          WHERE t.workspace_id=? AND t.project_id=? AND t.host_id=? AND t.id=? AND t.active_slot=0 AND (t.application_id IS NULL OR ?='yes')`+vis.sql,
          [scope.userId,...W(scope),scope.userId,input.tour,input.contacted==='yes'?'yes':'no',...vis.args]);
        if(!r.affectedRows) fail(409,'Only the current host can cancel an open visit.');
        return {redirect:base+'#visits'};
      }
      const local=post&&input.action==='local';
      if(post&&!local&&input.action!=='assist') fail(400,'Choose an action.');
      if(!financial&&(input.rent!==undefined||post)) fail(403,'Money access is required for price filters and AI inquiries.');
      if(post&&!local&&(!rights.admin||input.confirm!=='yes')) fail(403,'A manager must authorize this AI request.');
      const selected=local?localFilters(input.question):post?await extractFilters(scope,input.question):filters(input.beds,input.rent);
      const all=await q(`SELECT u.id,u.label,u.beds,IF(?,u.market_rent_cents,NULL) market_rent_cents,p.name property `+join+
        ' WHERE p.workspace_id=? AND p.project_id=? AND '+vacant+vis.sql+' ORDER BY p.name,u.label,u.id',[financial?1:0,...W(scope),...vis.args]);
      const tours=await q('SELECT '+slotFields+`,t.token_sealed,u.label,p.name property, (`+vacant+') available '+join+`
        JOIN pm_vacancy_tours t ON t.workspace_id=u.workspace_id AND t.project_id=u.project_id AND t.unit_id=u.id AND t.property_id=p.id
        WHERE t.workspace_id=? AND t.project_id=? AND t.active_slot=0 AND t.starts_at>UTC_TIMESTAMP()`+vis.sql+' ORDER BY t.starts_at,t.id',
        [...W(scope),...vis.args]);
      for(const t of tours) if(t.available&&!t.application_id) t.path='/share/vacancy/'+unseal(t.token_sealed,bind(scope,t.token_hash));
      const today=businessDay().date;
      return {units:selectUnits(all,selected),total:all.length,selected,today,until:addDays(today,60),tours,sources,
        host:scope.userId,assisted:post&&!local,local,selectedUnit:validId(input.unit)?Number(input.unit):null};
    }
  });
  async function visit(req,reply){
    reply.header('Cache-Control','private, no-store').header('Referrer-Policy','no-referrer')
      .header('X-Robots-Tag','noindex, nofollow').header('X-Frame-Options','DENY');
    const post=req.method==='POST';
    const page={title:'Rental tour',customerDoc:true,embed:true,problem:null,booked:false,visit:null};
    try{
      if(!await consumeRateLimit('pm-visit:'+req.method+':'+req.ip,{limit:post?20:180,seconds:900})) fail(429,'Try again later.');
      page.visit=await openTour(req.params.token,post?req.body||{}:null);
      page.booked=post;
    }catch(e){
      if(!e.crm) throw e;
      reply.code(e.statusCode);
      page.problem=e.message;
    }
    return reply.view('pm/visit.ejs',page,{layout:'layout-public.ejs'});
  }
  app.get('/share/vacancy/:token',visit);
  app.post('/share/vacancy/:token',{bodyLimit:16384,config:{rawMultipart:true}},visit);
}
