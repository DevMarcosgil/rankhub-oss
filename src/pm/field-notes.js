import {createHash} from 'node:crypto';
import {normalizeVisitPhotos} from './field-notes-photos.js';
import {q} from '../db.js';
import {activity,fail,txRetry} from '../crm/store.js';
import {businessDay,dateOf,fmtDate} from '../field/store.js';
import {validId} from './operations-access.js';
import {propertyFilterSql} from './access.js';
import {lockUnitRow} from './inspections.js';
import {createRequestIn,PRIORITIES} from './requests.js';

export const visitKinds={walkthrough:'Walkthrough',move_in:'Move-in',move_out:'Move-out',periodic:'Periodic',follow_up:'Follow-up'};
export const areas={entry:'Entry and doors',living:'Living area',kitchen:'Kitchen',bath:'Bathroom',
  bedroom:'Bedroom',windows:'Windows',floors:'Floors',walls:'Walls and ceilings',heating:'Heating and cooling',
  utility:'Utility area',exterior:'Exterior',common:'Common areas'};
export const conditions={good:'Good condition',monitor:'Monitor',unavailable:'Unable to inspect',
  clean:'Cleaning needed',damage:'Visible damage',leak:'Leak or moisture',repair:'Repair needed',urgent:'Urgent concern'};
const keys=s=>[s.workspaceId,s.projectId];
const unitId=x=>{
  if(!validId(x)) fail(400,'Choose a unit.');
  return Number(x);
};
function rowsOf(values){
  return Object.entries(areas).filter(([id])=>Object.hasOwn(values,id)).map(([id,area])=>({
    area,condition:conditions[values[id]],repair:!['good','monitor','unavailable'].includes(values[id]),
    urgent:['leak','urgent'].includes(values[id])
  }));
}
const object=value=>value && typeof value==='object' && !Array.isArray(value);
function parseSheet(payload){
  if(typeof payload!=='string'||!payload.trim()) fail(400,'Capture conditions or open a saved field sheet.');
  const size=Buffer.byteLength(payload);
  if(size>970000 || (size>4096 && !payload.includes('"photos"'))) fail(413,'This field sheet is too large. Export it again with up to four photos.');
  const invalid=()=>fail(400,'Choose a valid field sheet with a visit date and at least one condition. Extra fields are refused.');
  let raw;
  try{raw=JSON.parse(payload);}catch{invalid();}
  if(!object(raw)) invalid();
  const modern=raw.version===2;
  const schema=modern?'conditions|key|kind|observed|photos|version':'conditions|key|observed|version';
  if((modern && (typeof raw.kind!=='string'||!Object.hasOwn(visitKinds,raw.kind)||!Array.isArray(raw.photos))) ||
    Object.keys(raw).sort().join('|')!==schema ||
    ![1,2].includes(raw.version) || typeof raw.key!=='string' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(raw.key) ||
    typeof raw.observed!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.observed) ||
    raw.observed<'2000-01-01' || dateOf(raw.observed,'Visit date')>businessDay().date ||
    !object(raw.conditions)||!Object.keys(raw.conditions).length) invalid();
  for(const [id,value] of Object.entries(raw.conditions)){
    if(!Object.hasOwn(areas,id)||typeof value!=='string'||!Object.hasOwn(conditions,value)) invalid();
  }
  return {version:raw.version,key:raw.key,observed:raw.observed,conditions:raw.conditions,
    ...(modern?{kind:raw.kind,photos:raw.photos}:{})};
}

export async function fieldVisit(s,input,{write=false}={}){
  const sheet=parseSheet(input.payload);
  if(sheet.photos?.length && !write) fail(403,'Editing documents and full job access are required for photo evidence.');
  const save=input.action==='save';
  if(save && input.confirm!=='1') fail(400,'Review the unit and the observations before saving.');
  if(!save && !['preview','revise'].includes(input.action)) fail(400,'Choose a visit action.');
  const photos=await normalizeVisitPhotos(sheet.photos||[],sheet.conditions);
  return txRetry(async db=>{
    const u=await lockUnitRow(db,s,unitId(input.unit));
    const prior=await db.get(`SELECT id FROM pm_field_notes WHERE workspace_id=? AND project_id=? AND capture_key=? FOR UPDATE`,
      [...keys(s),sheet.key]);
    if(prior) fail(409,'This sheet has already been imported. Start a new sheet for another visit.');
    const stamp=createHash('sha256').update(JSON.stringify([s.workspaceId,s.projectId,s.userId,u.property_id,u.property_name,
      u.id,u.revision,u.label,sheet])).digest('hex');
    if(!save) return {stamp,payload:JSON.stringify(sheet),label:u.label,property:u.property_name,
      observed:sheet.observed,unit:u.id,rows:rowsOf(sheet.conditions),kind:visitKinds[sheet.kind||'walkthrough'],
      photos:photos.map(p=>({area:areas[p.area],src:'data:image/jpeg;base64,'+p.bytes.toString('base64')}))};
    if(input.stamp!==stamp) fail(409,'The unit or sheet changed. Preview this visit again.');
    let result;
    try{
      result=await db.run(`INSERT INTO pm_field_notes (workspace_id,project_id,property_id,unit_id,capture_key,observed_on,
        conditions_json,created_by,visit_kind) VALUES (?,?,?,?,?,?,?,?,?)`,
        [...keys(s),u.property_id,u.id,sheet.key,sheet.observed,JSON.stringify(sheet.conditions),s.userId,sheet.kind||'walkthrough']);
    }catch(e){
      if(e.code==='ER_DUP_ENTRY') fail(409,'This sheet was already imported.');
      throw e;
    }
    for(const photo of photos){
      await db.run(`INSERT INTO pm_field_note_photos (workspace_id,project_id,property_id,unit_id,note_id,area_key,
        image_sha256,image_data,created_by) VALUES (?,?,?,?,?,?,?,?,?)`,
        [...keys(s),u.property_id,u.id,result.insertId,photo.area,photo.hash,photo.bytes,s.userId]);
    }
    await activity(db,s,'pm.visit.saved',result.insertId,'Field observations reviewed and saved.');
    return {id:Number(result.insertId)};
  });
}
export async function visitRepair(s,input){
  if(input.confirm!=='1' || !validId(input.note) || !PRIORITIES.includes(input.priority))
    fail(400,'Choose a priority and confirm this repair request.');
  const vis=await propertyFilterSql(s,'property_id');
  return txRetry(async db=>{
    const note=await db.get(`SELECT * FROM pm_field_notes WHERE workspace_id=? AND project_id=? AND id=?${vis.sql} FOR UPDATE`,
      [...keys(s),input.note,...vis.args]);
    if(!note) fail(404,'Field sheet not found.');
    if(Number(note.request_id)) fail(409,'A repair request already exists for this visit.');
    const u=await lockUnitRow(db,s,note.unit_id);
    if(Number(note.property_id)!==Number(u.property_id)) fail(409,'The unit moved. Check the property before continuing.');
    const repairs=rowsOf(JSON.parse(note.conditions_json)).filter(row=>row.repair);
    if(!repairs.length) fail(409,'There are no repair items on this sheet.');
    const description=['Field visit #'+note.id+' · '+fmtDate(note.observed_on),...repairs.map(row=>row.area+' — '+row.condition)].join('\n');
    const request=await createRequestIn(db,s,{unit_id:u.id,description,priority:input.priority,entry_ok:'0'});
    await db.run(`UPDATE pm_field_notes SET request_id=?,linked_by=?,linked_at=NOW(3)
      WHERE workspace_id=? AND project_id=? AND id=?`,[request.id,s.userId,...keys(s),note.id]);
    return request.id;
  });
}
export async function visitIndex(s,before){
  if(before!==undefined && !validId(before)) fail(400,'Invalid page.');
  const vis=await propertyFilterSql(s,'p.id');
  const args=[...keys(s),...vis.args];
  const [units,rows]=await Promise.all([
    q(`SELECT p.name,u.label,u.id FROM pm_units u JOIN pm_properties p ON p.workspace_id=u.workspace_id
        AND p.project_id=u.project_id AND p.id=u.property_id WHERE u.workspace_id=? AND u.project_id=?
        AND p.archived_at IS NULL${vis.sql} ORDER BY p.name,u.label,u.id`,args),
    q(`SELECT f.id,f.request_id,f.observed_on,f.visit_kind,f.conditions_json,f.created_by,p.name,u.label,r.status
      FROM pm_field_notes f JOIN pm_properties p ON p.id=f.property_id AND p.workspace_id=f.workspace_id AND p.project_id=f.project_id
      JOIN pm_units u ON u.id=f.unit_id AND u.workspace_id=f.workspace_id AND u.project_id=f.project_id AND u.property_id=p.id
      LEFT JOIN pm_requests r ON r.id=f.request_id AND r.workspace_id=f.workspace_id AND r.project_id=f.project_id AND r.property_id=p.id
      WHERE f.workspace_id=? AND f.project_id=? AND p.archived_at IS NULL${vis.sql}${before?' AND f.id<?':''}
      ORDER BY f.id DESC LIMIT 21`,before?[...args,Number(before)]:args)
  ]);
  const visits=rows.slice(0,20).map(r=>({...r,date:fmtDate(r.observed_on),items:rowsOf(JSON.parse(r.conditions_json))}));
  return {units,visits,next:rows.length>20?visits.at(-1).id:null};
}
