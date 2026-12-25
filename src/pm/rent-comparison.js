// Read-only comparison of this business's own current residential terms.
// Never join contacts, charges, applicant records or address-level data.
import { fail,tx } from '../crm/store.js';
import { businessDay } from '../field/store.js';
import { propertyFilterSql } from './access.js';
import { validId } from './operations-access.js';

const minimum=3;
const criteria={
  source:'Current monthly rent on permitted residential leases in this business, including effective rent steps.',
  area:'Same city and state',
  rooms:'Same bedroom and bathroom counts',
  floorArea:'Within 20% of the selected unit’s floor area',
  minimum,
};
const homes=`FROM pm_units u JOIN pm_properties p ON p.id=u.property_id
  AND p.workspace_id=u.workspace_id AND p.project_id=u.project_id`;
const eligible=`p.workspace_id=? AND p.project_id=? AND p.archived_at IS NULL
  AND p.kind='residential' AND p.status<>'inactive' AND u.status<>'offline'`;

function benchmark(values){
  if(values.length<minimum) return null;
  values.sort((a,b)=>a-b);
  const middle=Math.floor(values.length/2);
  // Compute the midpoint in integer cents. Half-cent ties round up.
  const median=values.length%2 ? values[middle] :
    Number((BigInt(values[middle-1])+BigInt(values[middle])+1n)/2n);
  return {medianCents:median,lowCents:values[0],highCents:values.at(-1)};
}

export async function readRentComparison(scope,unit) {
  if(!validId(scope?.userId) || !validId(scope?.workspaceId) || !validId(scope?.projectId))
    fail(403,'Sign in to a business with property access.');
  if(unit!==undefined && !validId(unit)) fail(400,'Choose a residential unit.');
  const today=businessDay().date;
  const vis=await propertyFilterSql(scope,'p.id');
  const args=[scope.workspaceId,scope.projectId,...vis.args];
  return tx(async db=>{
    const homesList=await db.all(`SELECT u.id,u.label,p.name property,p.id propertyId,
      TRIM(p.city) city,TRIM(p.state) state,u.beds,u.baths,u.sqft ${homes}
      WHERE ${eligible}${vis.sql} ORDER BY p.name,p.id,u.label,u.id`,args);
    const units=homesList.map(({id,label,property})=>({id:Number(id),label,property}));
    const data={today,criteria,units,target:null,missing:[],sampleSize:null,propertyCount:null,comparison:null};
    if(unit===undefined) return data;
    const selected=homesList.find(home=>Number(home.id)===Number(unit));
    if(!selected) fail(404,'Residential unit not found.');
    const {city,state,label,property}=selected;
    const target={id:Number(unit),propertyId:Number(selected.propertyId),label,property,city,state,
      beds:selected.beds==null?null:Number(selected.beds),
      baths:selected.baths==null?null:Number(selected.baths),
      sqft:selected.sqft==null?null:Number(selected.sqft),currentCents:null};
    data.target=target;
    if(!city) data.missing.push('city');
    if(!state) data.missing.push('state');
    if(target.beds==null || target.beds<0) data.missing.push('bedrooms');
    if(!(target.baths>0)) data.missing.push('bathrooms');
    if(!(target.sqft>0)) data.missing.push('floor area');
    if(data.missing.length) return data;

    // Scope the rate lookup in SQL too. A move-out is included only through its final day.
    // The selected unit can supply a current rent for context, never a comparable.
    const rows=await db.all(`SELECT u.id,p.id propertyId,
      COALESCE((SELECT s.rent_cents FROM pm_rent_steps s
        WHERE s.workspace_id=l.workspace_id AND s.project_id=l.project_id AND s.lease_id=l.id
          AND s.effective_on<=? ORDER BY s.effective_on DESC,s.id DESC LIMIT 1),l.rent_cents) rent
      ${homes}
      JOIN pm_leases l ON l.workspace_id=u.workspace_id AND l.project_id=u.project_id
        AND l.property_id=p.id AND l.unit_id=u.id
      WHERE ${eligible}${vis.sql}
        AND LOWER(TRIM(p.city))=LOWER(?) AND UPPER(TRIM(p.state))=UPPER(?)
        AND u.beds=? AND u.baths=? AND u.sqft BETWEEN ? AND ?
        AND l.status IN ('active','notice') AND l.start_on<=?
        AND (l.end_on IS NULL OR l.end_on>=?) AND (l.move_out_on IS NULL OR l.move_out_on>=?)`,
      [today,...args,city,state,target.beds,target.baths,Math.ceil(target.sqft*4/5),Math.floor(target.sqft*6/5),today,today,today]);

    // Conflicting current records on one unit are ambiguous. Drop the whole unit.
    const unique=new Map();
    for(const row of rows) unique.set(row.id,unique.has(row.id)?null:row);
    const properties=new Set(),amounts=[];
    for(const row of unique.values()){
      const cents=Number(row?.rent);
      if(!row || !Number.isSafeInteger(cents) || cents<=0) continue;
      if(Number(row.id)===target.id){ target.currentCents=cents; continue; }
      properties.add(row.propertyId);
      amounts.push(cents);
    }
    data.sampleSize=amounts.length;
    data.propertyCount=properties.size;
    data.comparison=benchmark(amounts);
    return data;
  });
}
