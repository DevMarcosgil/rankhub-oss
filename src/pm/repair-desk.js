import {mountRepairMedia,repairMediaModel,canDispatch,requireDispatchScope} from './repair-media.js';
import {q} from '../db.js';
import {fail} from '../crm/store.js';
import {businessTime} from '../field/store.js';
import {mountWorkspace} from './workspace.js';
import {validId} from './operations-access.js';
import {propertyFilterSql} from './access.js';
import {PRIORITIES,OPEN_REQUEST,REQUEST_LEASE_MATCH,readRequest,triageRequest} from './requests.js';
import {prepareRepair,repairHazardPattern,suggestRepair} from './desk-ai.js';

async function history(scope,input){
  const vis=await propertyFilterSql(scope,'r.property_id');
  const search=typeof input.find==='string'?input.find.trim().slice(0,100):'';
  const page=validId(input.page)?Math.min(50000,Number(input.page)):1;
  const filters=[scope.workspaceId,scope.projectId,...vis.args];
  const where=['r.workspace_id=? AND r.project_id=?'+vis.sql,REQUEST_LEASE_MATCH];
  if(input.history!=='all') where.push("r.status IN ('new','triaged','scheduled','waiting_owner')");
  if(search){
    where.push("LOCATE(?,CONCAT_WS(' ',p.name,u.label,c.name,r.description,r.id))>0");
    filters.push(search);
  }
  // Alert on the whole open queue before pagination. The alert is a prompt
  // to review the original report, never an automatic change to dispatch.
  const rows=await q(`SELECT r.id,p.name property,u.label unit,c.name contact,r.description,r.status,r.priority,r.created_at,
      (r.status IN (?) AND r.priority<>'emergency' AND LOWER(r.description) REGEXP ?) AS possible_emergency
    FROM pm_requests r
    LEFT JOIN pm_properties p ON r.workspace_id=p.workspace_id AND r.project_id=p.project_id AND r.property_id=p.id
    LEFT JOIN pm_units u ON r.workspace_id=u.workspace_id AND r.project_id=u.project_id AND r.unit_id=u.id
    LEFT JOIN crm_contacts c ON r.workspace_id=c.workspace_id AND r.project_id=c.project_id AND r.contact_id=c.id
      AND c.deleted_at IS NULL AND c.merged_into_id IS NULL
    WHERE `+where.join(' AND ')+' ORDER BY '+(input.history==='all'?'':"CASE WHEN r.priority='emergency' THEN 0 WHEN possible_emergency THEN 1 WHEN r.priority='urgent' THEN 2 ELSE 3 END,")+
    'r.created_at DESC,r.id DESC LIMIT 31 OFFSET ?',[OPEN_REQUEST,repairHazardPattern,...filters,30*(page-1)]);
  const query=new URLSearchParams({find:search,history:input.history==='all'?'all':'open'}).toString();
  return {rows:rows.slice(0,30),more:rows.length>30,page,search,query,all:input.history==='all'};
}
export function mountRepairDesk(app){
  mountRepairMedia(app);
  mountWorkspace(app,{slug:'repair-desk',title:'Repair desk',
    access:canDispatch,
    async run({scope,rights,grants,input,post,base}){
      await requireDispatchScope(scope);
      const data={businessTime,priorities:PRIORITIES,current:null,assisted:false};
      if(input.request===undefined&&!post) return {...data,...await history(scope,input)};
      if(!validId(input.request)) fail(400,'Choose a repair request.');
      const r=await readRequest(scope,input.request);
      if(post&&(!r.open||Number(input.revision)!==r.revision||!validId(input.revision)))
        fail(409,'This request changed. Review the latest details before continuing.');
      if(post&&input.action==='triage'){
        const priority=prepareRepair(r,{priority:input.priority}).priority;
        if(!PRIORITIES.includes(input.priority)||priority!==input.priority)
          fail(409,'This may be an emergency or a higher priority was already set. Confirm safety before reassessing in Maintenance.');
        if(typeof input.summary!=='string'||!input.summary.trim()||input.summary.length>1000)
          fail(400,'Add a short internal dispatch note up to 1,000 characters.');
        await triageRequest(scope,{request_id:r.id,revision:r.revision,priority},{dispatchNote:input.summary.trim()});
        return {redirect:base+'&request='+r.id+'&saved=1'};
      }
      const args=[scope.workspaceId,scope.projectId];
      // A standing maintenance job can cover every resident in the building.
      // Recheck the exact current request and attachment list on each assist.
      const photos=rights.admin&&rights.documents&&r.job_id&&r.work_order_id&&r.open&&!r.property_archived?await q(`
        SELECT f.id,f.caption FROM pm_requests r
        JOIN field_work_orders w ON w.workspace_id=r.workspace_id AND w.project_id=r.project_id
          AND w.id=r.work_order_id AND w.job_id=r.job_id AND w.unit_id=r.unit_id
        JOIN field_jobs j ON j.workspace_id=w.workspace_id AND j.project_id=w.project_id AND j.id=w.job_id
          AND j.property_id=r.property_id AND (j.unit_id IS NULL OR j.unit_id=r.unit_id)
        JOIN field_photos f ON f.workspace_id=w.workspace_id AND f.project_id=w.project_id AND f.job_id=w.job_id
        WHERE r.workspace_id=? AND r.project_id=? AND r.id=? AND r.revision=? AND r.work_order_id=? AND r.job_id=?
          AND w.status NOT IN ('canceled','declined') AND j.archived_at IS NULL AND j.deleted_at IS NULL AND f.deleted_at IS NULL
          AND JSON_CONTAINS(IF(JSON_VALID(w.photo_ids),w.photo_ids,'[]'),CAST(f.id AS CHAR),'$')
        ORDER BY f.taken_at DESC,f.id DESC LIMIT 24`,[...args,r.id,r.revision,r.work_order_id,r.job_id]):[];
      let draft;
      if(post){
        if(input.action!=='assist'||!rights.admin||r.property_archived||input.confirm!=='yes') fail(403,'Confirm permission for AI review.');
        if(input.photo&&(!validId(input.photo)||!photos.some(p=>p.id===Number(input.photo)))) fail(404,'Photo unavailable for this work order.');
        if(typeof input.report!=='string'||!input.report.trim()||input.report.length>1000) fail(400,'Enter up to 1,000 characters of non-identifying symptoms.');
        draft=await suggestRepair(scope,input.report.trim(),Number(input.photo)||null);
        data.assisted=true;
      }
      data.media=rights.documents?await repairMediaModel(scope,r,grants.has('documents.edit')):null;
      const notes=await q(`SELECT reviewed_by,priority,summary,saved_at FROM pm_dispatch_notes
        WHERE workspace_id=? AND project_id=? AND request_id=? ORDER BY request_revision DESC`,[...args,r.id]);
      return {...data,current:r,draft:prepareRepair(r,draft),notes,photos,saved:input.saved==='1'&&!post};
    }
  });
}
