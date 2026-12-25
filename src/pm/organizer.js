import {q,one} from '../db.js';
import {activity,fail,str} from '../crm/store.js';
import {dateOf,retryTx} from '../field/store.js';
import {validId,visibleBuilding} from './operations-access.js';
import {propertyFilterSql} from './access.js';

export const types={property:'Property',unit:'Unit',lease:'Lease'};
export const kinds={text:'Short text',number:'Number',date:'Calendar date',choice:'Choose from a list',flag:'Yes or no'};
export const W=s=>[s.workspaceId,s.projectId];
export const editor=(rights,type)=>type==='lease'?rights.editLeases:rights.edit;
export function orgId(input){
  if(!validId(input)) fail(404,'Record not found.');
  return Number(input);
}
export function orgDate(value,label='Date'){
  const day=typeof value==='string'&&dateOf(value,label);
  if(!day||day<'1900-01-01'||day>'9998-12-31') fail(400,'Enter a valid '+label.toLowerCase()+'.');
  return day;
}
function pick(v,options,label){
  if(typeof v!=='string'||!Object.hasOwn(options,v)) fail(400,'Choose '+label+'.');
  return v;
}
function checkRevision(input,current){
  if(!['string','number'].includes(typeof input)||!/^(0|[1-9]\d*)$/.test(String(input))||Number(input)!==current)
    fail(409,'This record changed. Refresh the page to review it.');
}
function typeFor(rights,type){
  pick(type,types,'a record type');
  if(type==='lease'&&!rights.leases) fail(403,'Lease access is required.');
  return type;
}
function targetFor(rights,target){
  if(typeof target!=='string'||target.split(':').length!==2) fail(400,'Choose a record.');
  const [type,record]=target.split(':');
  return {type:typeFor(rights,type),id:orgId(record)};
}
export async function orgProperties(s,includeArchived=false){
  const vis=await propertyFilterSql(s,'p.id');
  return q(`SELECT p.id,p.name,p.archived_at FROM pm_properties p WHERE p.workspace_id=? AND p.project_id=?
    ${includeArchived?'':' AND p.archived_at IS NULL'}${vis.sql} ORDER BY p.name,p.id`,[...W(s),...vis.args]);
}
const fieldColumns='id,record_type,kind,label,options_json,archived_at';
const fieldScope='workspace_id=? AND project_id=? AND id=?';
export async function fieldsPage(s,rights,input,properties,canManage){
  const target=input.target?targetFor(rights,input.target):null;
  const ids=properties.map(p=>p.id);
  const options=properties.map(p=>({target:'property:'+p.id,label:p.name,property:p.id}));
  if(ids.length){
    const units=await q(`SELECT u.id,p.id AS property_id,p.name,u.label FROM pm_units u JOIN pm_properties p
      ON p.workspace_id=u.workspace_id AND p.project_id=u.project_id AND p.id=u.property_id
      WHERE u.workspace_id=? AND u.project_id=? AND p.id IN (?) AND p.archived_at IS NULL ORDER BY p.name,u.label`,[...W(s),ids]);
    for(const row of units) options.push({target:'unit:'+row.id,label:row.name+' · Unit '+row.label,property:row.property_id});
    if(rights.leases){
      const leases=await q(`SELECT l.id,p.id AS property_id,p.name,u.label,l.status FROM pm_leases l
        JOIN pm_properties p ON p.workspace_id=l.workspace_id AND p.project_id=l.project_id AND p.id=l.property_id
        JOIN pm_units u ON u.workspace_id=l.workspace_id AND u.project_id=l.project_id AND u.id=l.unit_id AND u.property_id=p.id
        WHERE l.workspace_id=? AND l.project_id=? AND p.id IN (?) AND p.archived_at IS NULL
        ORDER BY p.name,u.label,l.id DESC`,[...W(s),ids]);
      for(const row of leases) options.push({target:'lease:'+row.id,property:row.property_id,
        label:row.name+' · '+row.label+' · Lease #'+row.id+' · '+row.status});
    }
  }
  const selected=options.find(r=>r.target===input.target);
  if(target&&!selected) fail(404,'Record not found.');
  const kindsAllowed=rights.leases?Object.keys(types):['property','unit'];
  const definitions=await q(`SELECT ${fieldColumns} FROM pm_custom_fields
    WHERE workspace_id=? AND project_id=? AND record_type IN (?) ${canManage?'':' AND archived_at IS NULL'}
    ORDER BY record_type,label`,[...W(s),kindsAllowed]);
  const fields=[];
  if(target){
    const saved=await q(`SELECT field_id,text_value,revision FROM pm_custom_values
      WHERE workspace_id=? AND project_id=? AND property_id=? AND record_id=? AND field_id IN (
        SELECT id FROM pm_custom_fields WHERE workspace_id=? AND project_id=? AND record_type=? AND archived_at IS NULL)`,
    [...W(s),selected.property,target.id,...W(s),target.type]);
    const values=new Map(saved.map(row=>[row.field_id,row]));
    for(const def of definitions.filter(d=>d.record_type===target.type&&!d.archived_at)){
      const row=values.get(def.id);
      fields.push({...def,options:JSON.parse(def.options_json),value:row?.text_value??'',revision:row?.revision??0});
    }
  }
  return {definitions,options,selected,target,fields,canEdit:target&&editor(rights,target.type),kindsAllowed};
}

async function defineField(db,s,input,rights){
  const type=typeFor(rights,input.type);
  const kind=pick(input.kind,kinds,'a field type');
  const label=str(input.label,{min:1,max:64,label:'Field name'});
  let options=[];
  if(kind==='choice'){
    options=str(input.choices,{max:2500,label:'Choices'}).split(/\r?\n/).map(v=>v.trim()).filter(Boolean);
    if(options.length<2||options.length>30||options.some(v=>v.length>60)||new Set(options.map(v=>v.toLowerCase())).size!==options.length)
      fail(400,'Enter 2 to 30 distinct choices, one per line. Use up to 60 characters each.');
  }else if(kind==='flag') options=['Yes','No'];
  let result;
  try{
    result=await db.run(`INSERT INTO pm_custom_fields (workspace_id,project_id,record_type,kind,label,options_json,created_by)
      VALUES (?,?,?,?,?,?,?)`,[...W(s),type,kind,label,JSON.stringify(options),s.userId]);
  }catch(e){
    if(e.code==='ER_DUP_ENTRY') fail(409,'This name is already in use. Restore the existing field or use another name.');
    throw e;
  }
  await activity(db,s,'pm.definition.created',result.insertId,type);
}

function normalizedValue(def,value){
  if(typeof value!=='string') fail(400,'Enter a field value or clear it.');
  const text=str(value,{label:'Field value',max:500});
  if(!text) return '';
  if(def.kind==='number'&&!/^-?(0|[1-9]\d{0,11})(\.\d{1,6})?$/.test(text)) fail(400,'Use a number with up to 12 digits and 6 decimal places.');
  if(def.kind==='date') return orgDate(text);
  if(['choice','flag'].includes(def.kind)&&!JSON.parse(def.options_json).includes(text)) fail(400,'Choose one listed value.');
  return text;
}
async function saveValue(db,s,input,rights){
  const {type,id}=targetFor(rights,input.target);
  if(!editor(rights,type)) fail(403,'Record editing permission is required.');
  const vis=await propertyFilterSql(s,'p.id');
  const source=type==='property'?'pm_properties p':
    (type==='lease'?'pm_leases':'pm_units')+' r JOIN pm_properties p ON p.id=r.property_id AND p.project_id=r.project_id AND p.workspace_id=r.workspace_id';
  const record=await db.get(`SELECT p.id FROM ${source} WHERE p.workspace_id=? AND p.project_id=?
    AND ${type==='property'?'p':'r'}.id=? AND p.archived_at IS NULL${vis.sql} FOR UPDATE`,[...W(s),id,...vis.args]);
  if(!record) fail(404,'Record not found.');
  const def=await db.get(`SELECT ${fieldColumns} FROM pm_custom_fields WHERE ${fieldScope}
    AND record_type=? AND archived_at IS NULL FOR UPDATE`,[...W(s),orgId(input.field),type]);
  if(!def) fail(404,'Field not found.');
  const text=normalizedValue(def,input.value);
  const date=def.kind==='date'&&text?text:null;
  const key=[...W(s),record.id,id,def.id];
  const found=await db.get(`SELECT id,revision FROM pm_custom_values
    WHERE workspace_id=? AND project_id=? AND property_id=? AND record_id=? AND field_id=? FOR UPDATE`,key);
  checkRevision(input.revision,found?.revision??0);
  let valueId=found?.id;
  if(found) await db.run(`UPDATE pm_custom_values SET text_value=?,date_value=?,updated_by=?,revision=revision+1,updated_at=NOW(3)
      WHERE ${fieldScope}`,[text,date,s.userId,...W(s),valueId]);
  else{
    if(!text) fail(400,'Enter a value before saving.');
    const out=await db.run(`INSERT INTO pm_custom_values (workspace_id,project_id,property_id,record_id,field_id,text_value,date_value,updated_by)
      VALUES (?,?,?,?,?,?,?,?)`,[...key,text,date,s.userId]);
    valueId=out.insertId;
  }
  await activity(db,s,text?'pm.value.saved':'pm.value.cleared',valueId,type+' #'+id+' · field #'+def.id);
}

const taskLabels={claim:'claimed',release:'released',complete:'completed',reopen:'reopened','change-date':'rescheduled'};
// The REST/MCP gateway verifies the owner, write scope and explicit approval.
// Browser task forms never accept a caller-provided replay key.
export async function createConfirmedTask(s,input){
  try{
    return await retryTx(db=>taskEdit(db,s,{...input,action:'task'},input.request_id));
  }catch(e){
    if(e.errno===1062) fail(409,'This request ID already belongs to a different task.');
    throw e;
  }
}
async function taskEdit(db,s,input,request=null){
  const pid=orgId(input.property);
  await visibleBuilding(s,pid);
  const key=[...W(s),pid];
  const held=await db.get(`SELECT id FROM pm_properties WHERE ${fieldScope} AND archived_at IS NULL FOR UPDATE`,key);
  if(!held) fail(404,'Property not found.');
  if(input.action==='task'){
    const title=str(input.title,{min:1,max:150,label:'Task name'});
    const due=orgDate(input.due,'Due date');
    if(request){
      const prior=await db.get(`SELECT t.id,t.property_id,t.created_by,t.revision,t.title,DATE_FORMAT(t.due_on,'%Y-%m-%d') due
        FROM pm_task_requests r JOIN pm_calendar_tasks t ON t.id=r.task_id AND t.workspace_id=r.workspace_id AND t.project_id=r.project_id
        WHERE r.workspace_id=? AND r.project_id=? AND r.request_uuid=? FOR UPDATE`,[...W(s),request]);
      if(prior){
        if(prior.property_id!==pid||prior.created_by!==s.userId||prior.title!==title||prior.due!==due||prior.revision!==1)
          fail(409,'This request was used or the task changed. Check the calendar first.');
        return {saved:true,task:prior.id,revision:1};
      }
    }
    const out=await db.run(`INSERT INTO pm_calendar_tasks
      (workspace_id,project_id,property_id,title,due_on,created_by) VALUES (?,?,?,?,?,?)`,[...key,title,due,s.userId]);
    if(request) await db.run('INSERT INTO pm_task_requests (workspace_id,project_id,request_uuid,task_id) VALUES (?,?,?,?)',
      [...W(s),request,out.insertId]);
    await activity(db,s,'pm.task.created',out.insertId,due);
    return request?{saved:true,task:out.insertId,revision:1}:due;
  }
  const state=taskLabels[pick(input.action,taskLabels,'a task action')];
  const row=await db.get(`SELECT * FROM pm_calendar_tasks WHERE workspace_id=? AND project_id=? AND property_id=? AND id=? FOR UPDATE`,
    [...key,orgId(input.task)]);
  if(!row) fail(404,'Task not found.');
  checkRevision(input.revision,row.revision);
  if(Boolean(row.completed_at)!==(state==='reopened')) fail(409,'This task is already in a different state.');
  if(state==='claimed'){
    if(row.claimed_by) fail(409,'Someone already claimed this task.');
    row.claimed_by=s.userId;
  }
  if(state==='released') row.claimed_by=null;
  if(state==='rescheduled') row.due_on=orgDate(input.due,'Due date');
  const completed=state==='completed';
  await db.run(`UPDATE pm_calendar_tasks SET due_on=?,claimed_by=?,completed_by=?,completed_at=IF(?,NOW(3),NULL),
    revision=revision+1 WHERE ${fieldScope} AND property_id=?`,
  [row.due_on,row.claimed_by,completed?s.userId:null,completed,...W(s),row.id,pid]);
  await activity(db,s,'pm.task.'+state,row.id,state==='rescheduled'?row.due_on:'');
  return state==='rescheduled'?row.due_on:null;
}

export async function organizerAction(s,input,rights,canManage){
  return retryTx(async db=>{
    if(['define','archive','restore'].includes(input.action)){
      if(!canManage) fail(403,'Workspace administrator access is required.');
      if(input.action==='define') await defineField(db,s,input,rights);
      else{
        const id=orgId(input.field);
        const archive=input.action==='archive';
        const changed=await db.run(`UPDATE pm_custom_fields SET archived_at=${archive?'NOW(3)':'NULL'}
          WHERE ${fieldScope} AND archived_at IS ${archive?'':'NOT'} NULL`,[...W(s),id]);
        if(!changed.affectedRows) fail(409,'Refresh the list to check the current field status.');
        await activity(db,s,archive?'pm.definition.archived':'pm.definition.restored',id,'');
      }
      return '&tab=fields';
    }
    if(input.action==='save'){
      await saveValue(db,s,input,rights);
      return '&tab=fields&target='+encodeURIComponent(input.target);
    }
    if(!rights.edit) fail(403,'Property editing access is required to update tasks.');
    const day=await taskEdit(db,s,input);
    return '&tab=agenda&property='+orgId(input.property)+(day?'&from='+day:'')+(input.action==='complete'?'&completed=yes':'');
  });
}
