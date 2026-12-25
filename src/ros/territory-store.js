import { fail, txRetry, idOf, str } from '../crm/store.js';
import { marketMovement } from './market-movement.js';
import { businessFor } from '../tools/local.js';
import { normalizeRuns } from './territory-signals.js';
import { evaluateArea, mapPoints, priorMonth } from './territory-board.js';

const ids = s=>[s.workspaceId,s.projectId];
const parse = s=>typeof s==='string'?JSON.parse(s):s;
const text = (x,label,max=220)=>str(x,{label,min:1,max});
const monthNow = ()=>new Date().toISOString().slice(0,7);
const fold = t=>t.trim().normalize('NFC').toLowerCase();
function decimal(x,label,places,min,max) {
  const raw=text(x,label,18);
  if (!/^-?\d+(?:\.\d+)?$/.test(raw) || (raw.split('.')[1]?.length||0)>places ||
    Number(raw)<min || Number(raw)>max) fail(400,'Check '+label+' and try again.');
  return Number(raw);
}
const cents=(x,label)=>Math.round(decimal(x,label,2,0,10000000)*100);
const viewArea = row=>({id:row.id,name:row.name,lat:Number(row.lat),lon:Number(row.lon),radiusKm:Number(row.radius_km),
  coordSource:row.coord_source||null,coordQuality:row.coord_quality||null});
async function project(db,s,lock=false) {
  const p=await db.get('SELECT id,name,location_code,location_name,settings FROM projects WHERE workspace_id=? AND id=?'+(lock?' FOR UPDATE':''),ids(s));
  if(!p) fail(404,'Business not found.');
  return p;
}

async function measure(db,s,month,term='',field=false) {
  const before=priorMonth(month);
  const end=new Date(month+'-01T00:00:00Z');
  end.setUTCMonth(end.getUTCMonth()+1);
  const until=end.toISOString().slice(0,10);
  const diagnostics={};
  const runs=await db.all(`SELECT r.id,r.project_id,r.keyword,r.grid,r.run_at FROM map_rank_runs r
    JOIN projects p ON p.id=r.project_id WHERE p.workspace_id=? AND p.id=?
    AND r.run_at>=? AND r.run_at<? AND r.run_at<=UTC_TIMESTAMP()
    ORDER BY r.run_at DESC,r.id DESC LIMIT 501`,[...ids(s),before+'-01',until]);
  const rows=normalizeRuns(runs,diagnostics).filter(r=>Math.abs(r.lat)<=85);
  const filter=r=>!term||fold(r.keyword)===fold(term);
  const now=rows.filter(r=>r.month===month&&filter(r));
  const previous=rows.filter(r=>r.month===before&&filter(r));
  // Group inside SQL. The board and its exports never receive customer coordinates.
  const jobs=field?(await db.all(`SELECT ROUND(lat,2) AS latitude, ROUND(lng,2) AS longitude, COUNT(*) AS n FROM field_jobs
    WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL
      AND date_completed>=? AND date_completed<? AND date_completed<=UTC_DATE()
      AND lat BETWEEN -85 AND 85 AND lng BETWEEN -180 AND 180
      AND (lat<>0 OR lng<>0) AND (geocode_precision IS NULL OR geocode_precision NOT IN ('city','state','zip'))
    GROUP BY ROUND(lat,2),ROUND(lng,2) ORDER BY n DESC,latitude,longitude LIMIT 5001`,
    [...ids(s),month+'-01',until])).map(j=>({lat:+j.latitude,lon:+j.longitude,count:+j.n})):null;
  diagnostics.moreJobs=!!(jobs && jobs.length>5000);
  return {now,previous,jobs:jobs?.slice(0,5000)??null,diagnostics,terms:[...new Set(rows.map(r=>r.keyword))].sort()};
}

export async function readTerritories(s,query,{field,resources}) {
  const month=query.month===undefined?monthNow():text(query.month,'Month',7);
  if(!/^20\d\d-(0[1-9]|1[0-2])$/.test(month) || month>monthNow()) fail(400,'Choose a valid past or current month.');
  const term=str(query.term,{label:'Keyword',max:255});
  return txRetry(async db=>{
    const p=await project(db,s);
    const {now,previous,jobs,diagnostics,terms}=await measure(db,s,month,term,field);
    const places=await db.all('SELECT * FROM strategy_areas WHERE workspace_id=? AND project_id=? ORDER BY name',ids(s));
    const grids=await db.all(`SELECT label,city,lat,lon,radius_km FROM map_rank_grids WHERE workspace_id=? AND project_id=?
      AND ABS(lat)<=85 AND ABS(lon)<=180 ORDER BY is_default DESC,id DESC LIMIT 50`,ids(s));
    const suggestions=grids.map(g=>({name:g.city||g.label,lat:+g.lat,lon:+g.lon,radiusKm:+g.radius_km}));
    const b=businessFor(p);
    if (b.lat && b.lon && Math.abs(b.lat)<=85 && Math.abs(b.lon)<=180)
      suggestions.push({name:p.location_name||p.name,lat:b.lat,lon:b.lon,radiusKm:5});
    const turns=await db.all(`SELECT id,area_id,DATE_FORMAT(opened_at,'%Y-%m-%d') AS opened,
      DATE_FORMAT(review_on,'%Y-%m-%d') AS due,plan_json,result_json FROM
        (SELECT *, ROW_NUMBER() OVER(PARTITION BY area_id ORDER BY id DESC) AS rn FROM strategy_turns
         WHERE workspace_id=? AND project_id=?) t WHERE t.workspace_id=? AND t.project_id=? AND rn<=13 ORDER BY id DESC`,[...ids(s),...ids(s)]);
    const areas=places.filter(a=>!a.archived_at).map(a=>{
      const stock=resources?.find(r=>fold(r.name)===fold(a.name));
      const v=evaluateArea(viewArea(a),now,previous,jobs,stock);
      // Hide inaccessible destinations without substituting a guessed workforce.
      if(!resources && v.next[2]==='/ros/grow/resources') v.next=['Check staffing','Confirm capacity for this area with your team.','/ros/grow'];
      v.turns=turns.filter(t=>t.area_id===a.id).map(t=>({id:t.id,opened:t.opened,due:t.due,...parse(t.plan_json),...parse(t.result_json)}));
      return v;
    });
    return {project:{id:p.id,name:p.name},month,currentMonth:monthNow(),term,terms,diagnostics,
      resourcesEnabled:!!resources,points:mapPoints(now),movement:marketMovement(now,previous),jobs,suggestions,areas,
      archived:places.filter(a=>a.archived_at).map(a=>({id:a.id,name:a.name}))};
  });
}

async function snapshot(db,s,a) {
  const month=monthNow();
  const {now}=await measure(db,s,month);
  const {measurements,first,top3,points,latest}=evaluateArea(viewArea(a),now,[],null,null);
  return {month,measurements,first,top3,points,latest};
}
export async function playTurn(s,input) {
  const args=ids(s);
  return txRetry(async db=>{
    await project(db,s,true);
    if(input.action==='claim') {
      const name=text(input.name,'Territory name',90).normalize('NFC');
      const lat=decimal(input.lat,'latitude',6,-85,85);
      const lon=decimal(input.lon,'longitude',6,-180,180);
      const r=decimal(input.radiusKm,'radius in km',2,0.5,250);
      const existing=await db.get('SELECT COUNT(*) AS n, MAX(name=?) AS used FROM strategy_areas WHERE workspace_id=? AND project_id=?',[name,...args]);
      if(Number(existing.used)) fail(409,'This name already exists. Restore the territory if archived.');
      if(existing.n>=100) fail(409,'Up to 100 saved areas per business.');
      const ins=await db.run(`INSERT INTO strategy_areas (workspace_id,project_id,name,lat,lon,radius_km,created_by,coord_source,coord_quality)
        VALUES (?,?,?,?,?,?,?,'owner','precise')`,[...args,name,lat,lon,r,s.userId]);
      return {id:ins.insertId};
    }
    const id=idOf(input.id,'Territory');
    const a=await db.get('SELECT * FROM strategy_areas WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE',[...args,id]);
    if(!a) fail(404,'Territory not found.');
    const open=await db.get('SELECT id FROM strategy_turns WHERE workspace_id=? AND project_id=? AND area_id=? AND reviewed_at IS NULL FOR UPDATE',[...args,id]);
    if(input.action==='archive'||input.action==='restore') {
      if(open) fail(409,'Review the active experiment before archiving.');
      if(input.action==='archive'&&await db.get(`SELECT id FROM strategy_campaigns WHERE workspace_id=? AND project_id=?
        AND area_id=? AND state IN ('active','paused') LIMIT 1`,[...args,id])) fail(409,'Close the active growth campaign before archiving.');
      if(input.action==='archive'&&await db.get(`SELECT id FROM strategy_moves WHERE workspace_id=? AND project_id=?
        AND area_id=? AND closed_at IS NULL LIMIT 1`,[...args,id])) fail(409,'Review this territory’s active strategy turns before archiving.');
      const archive=input.action==='archive';
      await db.run('UPDATE strategy_areas SET archived_at=IF(?,UTC_TIMESTAMP(3),NULL) WHERE workspace_id=? AND project_id=? AND id=?',[archive,...args,id]);
      return {id:archive?null:id};
    }
    if(a.archived_at) fail(409,'This area is archived.');
    if(input.action==='plan') {
      if(open) fail(409,'Review this area’s current experiment first.');
      const days=decimal(input.days,'review period',0,1,91);
      const brief={owner:text(input.owner,'Owner',80),hypothesis:text(input.hypothesis,'Test'),
        stopRule:text(input.stopRule,'Stop rule'),budgetCents:cents(input.budget,'Budget'),
        goal:decimal(input.goal,'target qualified leads',0,1,1000000),baseline:await snapshot(db,s,a)};
      await db.run(`INSERT INTO strategy_turns (workspace_id,project_id,area_id,opened_by,review_on,plan_json)
        VALUES (?,?,?,?,DATE_ADD(UTC_DATE(),INTERVAL ? DAY),?)`,[...args,id,s.userId,days,JSON.stringify(brief)]);
    } else if(input.action==='review') {
      if(!open || String(open.id)!==String(input.turn)) fail(409,'This experiment has changed. Refresh to see the current one.');
      if(!['stop','adjust','repeat'].includes(input.outcome)) fail(400,'Choose the next step.');
      const result={lesson:text(input.lesson,'Lesson'),outcome:input.outcome,actualCents:cents(input.actual,'Actual spend'),
        qualified:decimal(input.qualified,'qualified leads',0,0,1000000),end:await snapshot(db,s,a)};
      await db.run(`UPDATE strategy_turns SET reviewed_at=UTC_TIMESTAMP(3),reviewed_by=?,result_json=?
        WHERE workspace_id=? AND project_id=? AND area_id=? AND id=? AND reviewed_at IS NULL`,
        [s.userId,JSON.stringify(result),...args,id,open.id]);
    } else fail(400,'Choose an action.');
    return {id};
  });
}
