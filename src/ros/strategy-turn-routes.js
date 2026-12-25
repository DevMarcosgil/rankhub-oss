import { practiceDraft } from '../learn/session.js';
import { readinessCards } from './strategy-readiness.js';
import { q } from '../db.js';
import { appsFor } from '../entitlements.js';
import { paths,strategyCatalog } from './strategy-catalog.js';
import { mode } from './campaign-engine.js';
import { getSeason,takeAction } from './strategy-turns.js';
import { ownerGrowShell } from './strategy-navigation.js';

const path='/ros/grow/strategy';
function assignsDraft(req,picked) {
  return req.body.action==='allocate' && picked && req.body.aim===picked.aim &&
    typeof req.query.practice==='string' && /^[a-z]{1,16}$/.test(req.query.practice);
}
export function mountStrategyTurns(app,preHandler) {
  async function handle(req,reply) {
    const s=req.packScope,projectId=s.projectId;
    reply.header('Referrer-Policy','no-referrer');
    if(!s.canManageTeam||!(await appsFor(s.workspaceId)).has('seo')) return reply.code(403).send({error:'owner_required'});
    const json=req.query.format==='json';
    let error='',vertical;
    try {
      vertical=mode(req.query.vertical);
      if(req.method==='POST'){
        const result=await takeAction(s,vertical,req.body||{});
        if(json) return result;
        const params=new URLSearchParams({project:String(projectId),vertical,saved:'1'});
        const picked=strategyCatalog(vertical).find(t=>t.key===req.query.track);
        const assigning=['allocate','next'].includes(req.body.action);
        if(picked&&(!assigning||picked.aim===req.body.aim)){
          params.set('track',picked.key);
          if(assigning&&picked.plays.some(p=>p.id===req.query.play)) params.set('play',req.query.play);
        }
        if(assignsDraft(req,picked))params.set('practice',req.query.practice);
        const area=Number(req.body.area||req.query.area);
        if(vertical==='services'&&Number.isSafeInteger(area)&&area>0) params.set('area',String(area));
        return reply.redirect(path+'?'+params.toString(),303);
      }
    } catch(e) {
      if(!e.crm) throw e;
      reply.code(e.statusCode);
      if(!vertical||json||e.statusCode===404) return reply.send({error:e.message});
      error=e.message;
    }
    const view=await getSeason(s,vertical);
    if(req.query.archive!==undefined){
      const season=Number(req.query.archive);
      if(!Number.isSafeInteger(season)||season<1||season>=view.season) return reply.code(404).send({error:'season_not_found'});
      const moves=await q(`SELECT play,market,objective,due,created_at,reserved_cents,reserved_hours,resolution,earned,closed_at
        FROM strategy_moves WHERE workspace_id=? AND project_id=? AND vertical=? AND season=? ORDER BY id`,
        [s.workspaceId,projectId,vertical,season]);
      const limits=await q(`SELECT action,detail,created_at FROM strategy_events WHERE workspace_id=? AND project_id=? AND vertical=?
        AND season=? AND action IN ('allocate','next','correct') ORDER BY revision`,[s.workspaceId,projectId,vertical,season]);
      reply.header('Content-Disposition','attachment; filename="strategy-'+vertical+'-'+season+'.json"');
      return {season,vertical,moves,limits,units:'Money in cents. Measurements and hours in hundredths.'};
    }
    if(json) return view;
    const ids=[s.workspaceId,projectId];
    const areas=vertical==='services'?await q('SELECT id,name FROM strategy_areas WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY name',ids):[];
    const past=await q(`SELECT season,COUNT(*) turns,SUM(earned) wins,MAX(DATE_FORMAT(closed_at,'%Y-%m-%d')) ended
      FROM strategy_moves WHERE workspace_id=? AND project_id=? AND vertical=? AND season<?
      GROUP BY season ORDER BY season DESC LIMIT 24`,[...ids,vertical,view.season]);
    const history=await q(`SELECT action,season,DATE_FORMAT(created_at,'%Y-%m-%d') day,
      JSON_UNQUOTE(JSON_EXTRACT(detail,'$.reason')) reason FROM strategy_events
      WHERE workspace_id=? AND project_id=? AND vertical=? AND action IN ('allocate','next','correct')
      ORDER BY revision DESC LIMIT 25`,[...ids,vertical]);
    const track=view.tracks.find(t=>t.key===req.query.track)||view.tracks.find(t=>t.aim===view.aim);
    const selected=track.plays.find(p=>p.id===req.query.play)||
      track.plays.find(p=>view.available.includes(p.id)&&!view.earned.includes(p.id))||track.plays[0];
    const practice=await practiceDraft(s,req.query.practice,vertical,selected.id);
    const tool='/ros/grow/'+track.tool;
    const readiness=await readinessCards(req,view);
    const href=readiness.find(item=>item.track===track.key)?.href || (req.canOpenRelated?.(tool)?tool+'?project='+projectId+
      (['territories','campaigns'].includes(track.tool)?'&vertical='+vertical:''):null);
    const canJourney=req.canOpenRelated?.('/ros/grow/journey');
    const phase=canJourney?(await q('SELECT stage FROM business_journeys WHERE workspace_id=? AND project_id=?',ids))[0]?.stage||'solo':null;
    return reply.view('ros/page-strategy-turns.ejs',{
      ...await ownerGrowShell(req,projectId),projectId,error,saved:req.query.saved==='1',
      view,readiness,practice,canDiscuss:req.canOpenRelated?.('/ros/grow/board'),track,selected,areas,past,history,vertical,paths,href,phase,area:Number(req.query.area),
    });
  }
  app.get(path,{preHandler},handle);
  app.post(path,{preHandler},handle);
}
