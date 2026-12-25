import {createHash} from 'node:crypto';
import {activity,fail,txRetry} from '../crm/store.js';
import {businessDay,dateOf,fmtDate} from '../field/store.js';
import {propertyFilterSql} from './access.js';
import {validId} from './operations-access.js';
import {addDays} from './leases.js';
import {sources} from './applications.js';
import {amount,integer,plan,model,funnel} from './forecast-model.js';

function day(value,today){
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value)||value<'1900-01-01'||value>today)
    fail(400,'Choose a date through today.');
  return dateOf(value);
}
function text(value,label,max){
  const v=typeof value==='string'?value.trim().replace(/\s+/g,' '):'';
  if(!v||v.length>max||/[\x00-\x1f]/.test(v))fail(400,'Enter '+label+' using up to '+max+' characters.');
  return v;
}
const stamp=(ids,name,report)=>createHash('sha256').update(JSON.stringify([ids,name,report])).digest('hex');
const firstDate=(...dates)=>dates.filter(Boolean).map(fmtDate).sort()[0]||null;

async function observations(db,ids,property,today){
  const items=await db.all(`SELECT id,reference,observed_on,beds,baths,sqft,rent_cents,term_months,offer_cents,city,state
    FROM pm_forecast_listings WHERE workspace_id=? AND project_id=? AND property_id=? AND slot=0 ORDER BY observed_on DESC,id DESC`,ids);
  return items.map(r=>({id:r.id,reference:r.reference,observed:fmtDate(r.observed_on),beds:Number(r.beds),
    baths:Number(r.baths),sqft:r.sqft,rent:Number(r.rent_cents),months:r.term_months,offer:Number(r.offer_cents),
    current:r.city===property.city&&r.state===property.state&&fmtDate(r.observed_on)>=addDays(today,-89)}));
}

async function project(db,ids,property,today,options){
  const comps=(await observations(db,ids,property,today)).filter(o=>o.current);
  const units=await db.all(`SELECT u.id,u.label,u.beds,u.baths,u.sqft,u.market_rent_cents,u.status
    FROM pm_units u WHERE u.workspace_id=? AND u.project_id=? AND u.property_id=? AND u.status<>'offline'
    AND NOT EXISTS (SELECT 1 FROM pm_beds b WHERE b.parent_unit_id=u.id AND b.workspace_id=u.workspace_id
      AND b.project_id=u.project_id AND b.property_id=u.property_id AND b.enabled=1)
    AND NOT EXISTS (SELECT 1 FROM pm_beds b WHERE b.unit_id=u.id AND b.workspace_id=u.workspace_id
      AND b.project_id=u.project_id AND b.property_id=u.property_id AND b.enabled=0)
    ORDER BY u.label,u.id`,ids);
  const leases=await db.all(`SELECT id,unit_id,start_on,end_on,move_out_on,ended_at,status,rent_cents,due_day
    FROM pm_leases WHERE workspace_id=? AND project_id=? AND property_id=? AND (status IN ('active','notice')
      OR (status='draft' AND renewal_of_id<>0 AND activated_at IS NOT NULL)
      OR (status='ended' AND activated_at IS NOT NULL)) ORDER BY id`,ids);
  const steps=await db.all(`SELECT r.lease_id,r.effective_on,r.rent_cents FROM pm_rent_steps r
    JOIN pm_leases l ON l.id=r.lease_id AND l.workspace_id=r.workspace_id AND l.project_id=r.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.property_id=? ORDER BY r.effective_on,r.id`,ids);
  const grouped=new Map(),terms=new Map();
  for(const r of steps){
    if(!grouped.has(r.lease_id))grouped.set(r.lease_id,[]);
    grouped.get(r.lease_id).push({on:fmtDate(r.effective_on),amount:Number(r.rent_cents)});
  }
  for(const r of leases){
    if(!terms.has(r.unit_id))terms.set(r.unit_id,[]);
    const end=firstDate(r.end_on,r.move_out_on,r.status==='ended'&&!r.move_out_on&&r.ended_at?businessDay(r.ended_at).date:null);
    terms.get(r.unit_id).push({id:r.id,start:fmtDate(r.start_on),end,moveOut:fmtDate(r.move_out_on),rent:Number(r.rent_cents),
      steps:grouped.get(r.id)||[],due:Number(r.due_day),status:r.status});
  }
  const homes=units.map(u=>{
    const all=terms.get(u.id)||[];
    const prior=all.filter(t=>t.status==='ended'&&t.end&&t.end<today).sort((a,b)=>b.end.localeCompare(a.end))[0];
    const priorRent=prior?.steps.filter(r=>r.on<=prior.end).at(-1)?.amount??prior?.rent;
    return {id:u.id,label:u.label,asking:u.market_rent_cents==null?null:Number(u.market_rent_cents),
      beds:u.beds,baths:Number(u.baths),sqft:u.sqft,status:u.status,priorEnd:prior?.end,priorRent,
      observations:comps,leases:all.filter(t=>t.status!=='ended')};
  });
  return model(today,homes,options);
}

async function leasing(db,ids,today,input){
  const from=day(input.from||addDays(today,-89),today),through=day(input.through||today,today);
  if(through<from||through>addDays(from,365))fail(400,'Choose an inquiry period of up to 366 days.');
  const args=[...ids,from,through];
  // The signature metric requires both an activated lease and recorded signature
  // evidence on its unique linked document. Never read signer data or guest answers.
  const rows=await db.all(`SELECT a.source_key source,COUNT(*) inquiries,COUNT(a.first_tour_on) tours,
    COUNT(a.first_submitted_on) submitted,COUNT(DISTINCT l.id) drafted,
    COUNT(DISTINCT CASE WHEN l.activated_at IS NOT NULL AND l.status IN ('active','notice','ended') THEN l.id END) started,
    COUNT(DISTINCT CASE WHEN l.activated_at IS NOT NULL AND l.status IN ('active','notice','ended')
      AND EXISTS (SELECT 1 FROM field_signatures fs JOIN field_documents d ON d.workspace_id=fs.workspace_id
        AND d.project_id=fs.project_id AND d.id=fs.document_id WHERE fs.workspace_id=l.workspace_id
        AND fs.project_id=l.project_id AND fs.document_id=l.document_id AND fs.kind='document' AND d.archived_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM pm_leases dup WHERE dup.workspace_id=l.workspace_id AND dup.project_id=l.project_id
        AND dup.document_id=l.document_id AND dup.id<>l.id) THEN l.id END) signed
    FROM pm_applications a LEFT JOIN pm_leases l ON l.id=a.lease_id AND l.workspace_id=a.workspace_id
      AND l.project_id=a.project_id AND l.property_id=a.property_id AND l.unit_id=a.unit_id
    WHERE a.workspace_id=? AND a.project_id=? AND a.property_id=? AND a.created_on BETWEEN ? AND ?
    GROUP BY a.source_key`,args);
  const spend=await db.all(`SELECT id,source_key source,reference,amount_cents cents,spent_on
    FROM pm_forecast_spend WHERE workspace_id=? AND project_id=? AND property_id=? AND slot=0 AND spent_on BETWEEN ? AND ? ORDER BY spent_on DESC,id DESC`,args);
  for(const r of spend){r.cents=Number(r.cents);r.day=fmtDate(r.spent_on);}
  return {from,through,spend,summary:funnel(rows,spend)};
}

async function record(db,s,ids,property,input,today){
  const listing=['listing','retireListing'].includes(input.action);
  const dest=listing?'market':'leasing';
  let recordId;
  if(['retireListing','retireSpend'].includes(input.action)){
    if(input.confirm!=='1'||!validId(input.record))fail(400,'Confirm the correction.');
    const sql=listing?'UPDATE pm_forecast_listings':'UPDATE pm_forecast_spend';
    const r=await db.run(sql+' SET slot=id,retired_by=?,retired_at=NOW(3) WHERE workspace_id=? AND project_id=? AND property_id=? AND id=? AND slot=0',
      [s.userId,...ids,Number(input.record)]);
    if(!r.affectedRows)fail(404,'Record not found.');
    recordId=Number(input.record);
  }else{
    const when=day(input.day,today),ref=text(input.reference,'a unique reference',100);
    if(listing){
      if(input.confirm!=='1'||!property.city||!property.state)
        fail(400,'Check the city and state and confirm this is a distinct listing in the same market.');
      const beds=integer(input.beds,0,99,'bedrooms'),sqft=integer(input.sqft,1,1000000,'floor area');
      if(typeof input.baths!=='string'||!/^\d{1,2}(?:\.[05])?$/.test(input.baths)||Number(input.baths)<=0)
        fail(400,'Enter the bathroom count in half-bath increments.');
      const months=integer(input.months,1,60,'months');
      const rent=amount(input.rent,'the asking rent'),offer=amount(input.offer,'the full concession');
      if(!rent||offer>=rent*months)fail(400,'The concession must be below the full lease value.');
      recordId=(await db.run(`INSERT INTO pm_forecast_listings
        (workspace_id,project_id,property_id,observed_on,reference,city,state,beds,baths,sqft,rent_cents,term_months,offer_cents,created_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,[...ids,when,ref,property.city,property.state,beds,input.baths,sqft,rent,months,offer,s.userId])).insertId;
    }else{
      if(typeof input.source!=='string'||!Object.hasOwn(sources,input.source))fail(400,'Select a leasing source.');
      const cents=amount(input.amount,'marketing spend');
      recordId=(await db.run(`INSERT INTO pm_forecast_spend
        (workspace_id,project_id,property_id,spent_on,reference,source_key,amount_cents,created_by) VALUES (?,?,?,?,?,?,?,?)`,
        [...ids,when,ref,input.source,cents,s.userId])).insertId;
    }
  }
  await activity(db,s,'pm.forecast.'+input.action,recordId,'Property #'+property.id);
  return {destination:'&view='+dest};
}

export async function forecast(s,input,post){
  const vis=await propertyFilterSql(s,'p.id'),today=businessDay().date;
  const where=' FROM pm_properties p WHERE p.workspace_id=? AND p.project_id=? AND p.archived_at IS NULL'+vis.sql;
  const args=[s.workspaceId,s.projectId,...vis.args];
  return txRetry(async db=>{
    if(!post&&input.property===undefined)return {properties:await db.all('SELECT p.id,p.name'+where+' ORDER BY p.name,p.id',args)};
    if(!validId(input.property))fail(404,'Property not found.');
    const property=await db.get('SELECT p.id,p.name,p.kind,p.status,p.city,p.state'+where+' AND p.id=?'+(post?' FOR UPDATE':''),
      [...args,Number(input.property)]);
    if(!property)fail(404,'Property not found.');
    const ids=[s.workspaceId,s.projectId,property.id];
    if(post&&!['preview','save'].includes(input.action)){
      if(!['spend','listing','retireSpend','retireListing'].includes(input.action))fail(400,'Choose an action.');
      try{return await record(db,s,ids,property,input,today);}
      catch(e){
        if(e.code==='ER_DUP_ENTRY')fail(409,'This reference is already listed. Retire the old entry to correct it.');
        throw e;
      }
    }
    if(!post&&input.view==='leasing')return {property,today,leasing:await leasing(db,ids,today,input)};
    if(!post&&input.view==='market'){
      const obs=await observations(db,ids,property,today);
      return {property,today,obs,report:await project(db,ids,property,today,plan({pricing:'market'}))};
    }
    if(!post&&input.saved!==undefined){
      if(!validId(input.saved))fail(404,'Saved forecast not found.');
      const stored=await db.get('SELECT id,name,model_json FROM pm_forecast_cases WHERE workspace_id=? AND project_id=? AND property_id=? AND id=?',[...ids,Number(input.saved)]);
      if(!stored)fail(404,'Saved forecast not found.');
      return {property,today,report:JSON.parse(stored.model_json),saved:stored.id,name:stored.name};
    }
    const report=await project(db,ids,property,today,plan(post?input:{}));
    const name=post?text(input.name,'a scenario name',80):'Operating plan';
    const signature=stamp(ids,name,report);
    if(post&&input.action==='save'){
      if(input.stamp!==signature)fail(409,'Inputs, leases or pricing changed. Preview again to check the new projection.');
      const existing=await db.get('SELECT id FROM pm_forecast_cases WHERE workspace_id=? AND project_id=? AND property_id=? AND signature=?',[...ids,signature]);
      if(existing)return {destination:'&saved='+existing.id};
      const r=await db.run(`INSERT INTO pm_forecast_cases
        (workspace_id,project_id,property_id,name,signature,model_json,created_by) VALUES (?,?,?,?,?,?,?)`,
        [...ids,name,signature,JSON.stringify(report),s.userId]);
      await activity(db,s,'pm.forecast.saved',r.insertId,'Property #'+property.id);
      return {destination:'&saved='+r.insertId};
    }
    const history=await db.all('SELECT id,name,created_at FROM pm_forecast_cases WHERE workspace_id=? AND project_id=? AND property_id=? ORDER BY id DESC LIMIT 50',ids);
    return {property,today,report,name,history,signature:post?signature:null};
  });
}
