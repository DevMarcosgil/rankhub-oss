import {timingSafeEqual} from 'node:crypto';
import {fail,txRetry} from '../crm/store.js';
import {validId,visibleBuilding} from './operations-access.js';
import {reviewMac,scopeIds} from './sanctions-queue.js';
import {vendorAccess} from './vendors.js';

const size=25;
const missing=()=>fail(404,'Record unavailable.');
const stale=()=>fail(409,'The selected record changed or is no longer available. Choose the current record and try again.');
function checkKind(ctx,kind){
  if(kind==='tenant'||(kind==='vendor'&&vendorAccess(ctx)))return;
  missing();
}

function records(s,kind,property){
  if(kind==='vendor')return {
    fields:'x.id,x.name,x.company',
    sql:' FROM books_vendors x WHERE x.workspace_id=? AND x.project_id=? AND x.archived_at IS NULL',
    args:scopeIds(s)
  };
  return {
    fields:'x.id,c.name,x.lease_id,x.contact_id,l.unit_id,u.label',
    sql:` FROM pm_lease_parties x
      JOIN pm_leases l ON l.workspace_id=x.workspace_id AND l.project_id=x.project_id AND l.id=x.lease_id
      JOIN pm_properties p ON p.workspace_id=x.workspace_id AND p.project_id=x.project_id AND p.id=l.property_id
      JOIN pm_units u ON u.workspace_id=x.workspace_id AND u.project_id=x.project_id AND u.property_id=p.id AND u.id=l.unit_id
      JOIN crm_contacts c ON c.workspace_id=x.workspace_id AND c.project_id=x.project_id AND c.id=x.contact_id
      WHERE x.workspace_id=? AND x.project_id=? AND p.id=? AND p.archived_at IS NULL AND p.kind='commercial'
        AND x.role='tenant' AND l.status IN ('draft','active','notice')
        AND c.deleted_at IS NULL AND c.archived_at IS NULL AND c.merged_into_id IS NULL`,
    args:[...scopeIds(s),property]
  };
}

// The picker value is specific to a user. The sealed record fingerprint is
// independent of the reviewer so another authorized person can follow up.
function snapshot(s,kind,property,r){
  const key=reviewMac(s,'pm-source-v1',kind,Number(property),r.id,r.name,r.company,r.lease_id,r.contact_id,r.unit_id,r.label);
  return {kind,id:r.id,key};
}
const token=(s,data)=>data.id+'.'+reviewMac(s,'pm-picker-v1',s.userId,data.key);

export async function pickSource(ctx){
  const {scope:s,input:{source,building,page='1'},base}=ctx;
  checkKind(ctx,source);
  if(!validId(page)||Number(page)>1000000)fail(400,'Choose a valid page.');
  const property=await visibleBuilding(s,building);
  const {fields,sql,args}=records(s,source,property.id);
  return txRetry(async db=>{
    const {n}=await db.get('SELECT COUNT(*) n'+sql,args);
    const pages=Math.max(1,Math.ceil(n/size)),current=Math.min(Number(page),pages);
    const entries=await db.all('SELECT '+fields+sql+' ORDER BY name,x.id LIMIT ? OFFSET ?',[...args,size,(current-1)*size]);
    const link=i=>base+'&source='+source+'&building='+property.id+'&page='+i;
    const rows=entries.map(r=>({
      selection:token(s,snapshot(s,source,property.id,r)),name:r.name,
      label:source==='vendor'?r.name+' · Vendor #'+r.id:r.name+' · Unit '+r.label+' · Lease #'+r.lease_id+' · Party #'+r.id
    }));
    return {property,source,page:current,pages,rows,prev:current>1?link(current-1):null,next:current<pages?link(current+1):null};
  });
}

async function current(db,s,kind,property,id,lock){
  const {fields,sql,args}=records(s,kind,property);
  return db.get('SELECT '+fields+sql+' AND x.id=?'+(lock?' FOR UPDATE':''),[...args,id]);
}

export async function selectedRecord(db,ctx){
  const {scope:s,input:{name,source,selection,property}}=ctx;
  if(source===undefined&&selection===undefined)return {name:typeof name==='string'?name.trim():'',link:null};
  checkKind(ctx,source);
  if(name!==undefined)fail(400,'Choose a record or type a name, not both.');
  const id=typeof selection==='string'&&/^([1-9]\d*)\.[a-f0-9]{64}$/.exec(selection)?.[1];
  if(!validId(id))stale();
  const r=await current(db,s,source,property,id,true);
  if(!r)stale();
  const link=snapshot(s,source,property,r);
  if(!timingSafeEqual(Buffer.from(selection),Buffer.from(token(s,link))))stale();
  return {name:r.name.trim(),link};
}

export async function sourceChanged(db,s,row,lock){
  const {source_kind:kind,source_id:id,property_id:property,link}=row;
  if(!kind&&!id&&!link)return false;
  if(!link||link.kind!==kind||link.id!==id)missing();
  const r=await current(db,s,kind,property,id,lock);
  return !r||link.key!==snapshot(s,kind,property,r).key;
}
