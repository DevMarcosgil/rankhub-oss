import { fail, idOf, str, txRetry } from '../crm/store.js';
import { utcToday } from './realty-import.js';
import { campaignPlan, campaignRound, progress, scoreCampaign } from './campaign-engine.js';

const ids=s=>[s.workspaceId,s.projectId];
const decode=v=>typeof v==='string'?JSON.parse(v):v;
const text=(v,label,max=240)=>str(v,{min:1,max,label});
function due(started,round) {
  const d=new Date(started+'T00:00:00Z');
  d.setUTCDate(d.getUTCDate()+7*round);
  return d.toISOString().slice(0,10);
}
export async function campaignBook(s,vertical) {
  return txRetry(async db=>{
    const rows=await db.all(`SELECT id,area_id,market,DATE_FORMAT(started,'%Y-%m-%d') start_day,
      state,revision,plan_json,rounds_json FROM strategy_campaigns
      WHERE workspace_id=? AND project_id=? AND vertical=? ORDER BY id DESC`,[...ids(s),vertical]);
    const campaigns=rows.map(row=>{
      const plan=decode(row.plan_json), rounds=decode(row.rounds_json);
      const nextDay=due(row.start_day,rounds.length+1);
      return {id:row.id,area:row.area_id,market:row.market,started:row.start_day,state:row.state,
        revision:row.revision,plan,rounds,...scoreCampaign(plan,rounds),
        nextDay,overdue:row.state==='active'&&nextDay<utcToday()};
    });
    return {campaigns,progress:progress(campaigns)};
  });
}
async function begin(db,s,vertical,b) {
  const args=ids(s);
  const plan=campaignPlan(b,vertical);
  let area=null,market;
  if(vertical==='services') {
    area=idOf(b.area,'Territory');
    const a=await db.get('SELECT name FROM strategy_areas WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL',[...args,area]);
    if(!a) fail(404,'Choose an active territory.');
    market=a.name;
  } else market=text(b.market,'Market',90).normalize('NFC').replace(/\s+/g,' ');
  const rows=await db.get(`SELECT COUNT(*) n,MAX(market=? AND state IN ('active','paused')) busy
    FROM strategy_campaigns WHERE workspace_id=? AND project_id=? AND vertical=?`,[market,...args,vertical]);
  if(Number(rows.busy)) fail(409,'Finish the open campaign for this market first.');
  if(rows.n>=500) fail(409,'Campaign history is full. Export your review.');
  const created=await db.run(`INSERT INTO strategy_campaigns
    (workspace_id,project_id,vertical,area_id,market,owner_id,started,revision,state,plan_json,rounds_json)
    VALUES (?,?,?,?,?,?,UTC_DATE(),1,'active',?,'[]')`,[...args,vertical,area,market,s.userId,JSON.stringify(plan)]);
  return {id:created.insertId,revision:1,detail:{area,market,plan}};
}
async function advance(db,s,vertical,b) {
  const id=idOf(b.id,'Campaign'), args=[...ids(s),vertical,id];
  const row=await db.get(`SELECT state,revision,plan_json,rounds_json FROM strategy_campaigns
    WHERE workspace_id=? AND project_id=? AND vertical=? AND id=? FOR UPDATE`,args);
  if(!row) fail(404,'Campaign not found.');
  if(!['string','number'].includes(typeof b.revision)||!(/^[1-9]\d*$/.test(String(b.revision)))) fail(400,'Enter a valid revision.');
  if(idOf(b.revision,'Revision')!==row.revision) fail(409,'This campaign has changed. Reload before reviewing.');
  const plan=decode(row.plan_json),rounds=decode(row.rounds_json);
  let state=row.state,detail;
  const closed=['stopped','finished'].includes(state);
  if(b.action==='record'||b.action==='correct') {
    const edit=b.action==='correct';
    if(!edit&&state!=='active') fail(409,'Only an active campaign accepts a new round.');
    const number=edit?idOf(b.round??rounds.length,'Round'):rounds.length+1;
    const prior=rounds[number-1];
    if(edit&&!prior) fail(400,'Choose a recorded round.');
    const round=campaignRound(b,prior?.day||utcToday());
    if(edit&&prior.decision!==round.decision) fail(400,'A correction must keep the original decision.');
    rounds[number-1]=round;
    const {constrained}=scoreCampaign(plan,rounds);
    const last=rounds.at(-1);
    if(edit&&!closed) state=constrained||(row.state==='paused'&&last.decision==='pause')?'paused':'active';
    else if(!closed) state=last.decision==='stop'?'stopped':last.decision==='finish'||rounds.length>=plan.weeks?'finished':
      constrained||last.decision==='pause'?'paused':'active';
    detail={number,round,...(edit?{reason:text(b.reason,'Correction reason'),prior}:{})};
  } else if(b.action==='resume'||b.action==='stop') {
    if(closed) fail(409,'Campaign already closed.');
    if(b.action==='resume'&&(state!=='paused'||scoreCampaign(plan,rounds).constrained))
      fail(409,'Resume only a paused campaign inside its limits.');
    state=b.action==='stop'?'stopped':'active';
    detail={reason:text(b.reason,'Decision reason')};
  } else fail(400,'Choose a campaign action.');
  const revision=row.revision+1;
  await db.run(`UPDATE strategy_campaigns SET revision=?,state=?,rounds_json=?
    WHERE workspace_id=? AND project_id=? AND vertical=? AND id=?`,[revision,state,JSON.stringify(rounds),...args]);
  return {id,revision,detail:{...detail,state}};
}
export function changeCampaign(s,vertical,b) {
  return txRetry(async db=>{
    if(!await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE',ids(s))) fail(404,'Business not found.');
    const result=b.action==='start'?await begin(db,s,vertical,b):await advance(db,s,vertical,b);
    const {id,revision,detail}=result;
    await db.run(`INSERT INTO strategy_campaign_events (workspace_id,project_id,campaign_id,revision,actor_id,action,detail_json)
      VALUES (?,?,?,?,?,?,?)`,[...ids(s),id,revision,s.userId,b.action,JSON.stringify(detail)]);
    return {id,revision};
  });
}
