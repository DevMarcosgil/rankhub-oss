import { mountMarketReview } from './market-review.js';
import { mountStrategyTurns } from './strategy-turn-routes.js';
import { getSeason } from './strategy-turns.js';
import { mountCampaigns } from './campaign-routes.js';
import { mountLiveCampaigns } from './live-campaign-routes.js';
import { mountRivalMovement } from './rival-movement-routes.js';
import { mountStrategyCoach } from './strategy-coach-routes.js';
import { mountExperiments } from './experiment-tracker-routes.js';
import { mountGtmHarness } from './gtm-harness-routes.js';
import { mountStrategyTasks } from './strategy-task-routes.js';
import { campaignBook } from './campaign-store.js';
import { q } from '../db.js';
import { directOwner } from '../launch/feature-panel.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { ownerGrowShell } from './strategy-navigation.js';
import { readRealtySales } from './realty-sales.js';
import { compareNeighborhoods } from './realty-board.js';
import { priorMonth } from './territory-board.js';
import { monthOf, utcToday } from './realty-import.js';
import { appsFor } from '../entitlements.js';
import { profileMap, companyBoard } from './company-profiles.js';
import { readTerritories, playTurn } from './territory-store.js';
import { backfillTerritoryGeography } from './territory-geography.js';
import { config } from '../config.js';

const path='/ros/grow/territories';
export const canPlay=req=>directOwner(req.auth) && req.apps?.has('seo') && (!req.ros||req.ros.access?.grow==='full');
export function mountTerritoryBoard(app,{readResources}={}) {
  async function preHandler(req,reply) {
    reply.header('Cache-Control','private, no-store');
    if(!canPlay(req)) return reply.code(403).send({error:'owner_only'});
    // A plain navigation link follows the selected starter. Explicit modes,
    // prior views, API requests and form actions keep their original meaning.
    if(req.method==='GET' && Object.keys(req.query).every(k=>k==='project')) {
      const {workspaceId,projectId}=req.packScope;
      const [setup]=await q("SELECT trade FROM contractor_setups WHERE workspace_id=? AND project_id=?",[workspaceId,projectId]);
      if(setup?.trade==='realty') return reply.redirect(req.routeOptions.url+'?project='+projectId+'&vertical=realty');
    }
  }
  mountCampaigns(app,preHandler);
  mountLiveCampaigns(app,preHandler);
  mountRivalMovement(app,preHandler);
  mountStrategyCoach(app,preHandler);
  mountExperiments(app,preHandler);
  mountGtmHarness(app,preHandler);
  mountStrategyTurns(app,preHandler);
  mountStrategyTasks(app,preHandler);
  mountMarketReview(app,preHandler,readResources);
  async function show(req,reply,error='') {
    const s=req.packScope;
    if(req.query.vertical==='realty'){
      reply.header('Referrer-Policy','no-referrer');
      if(!s.canManageTeam || !(await appsFor(s.workspaceId)).has('seo')) return reply.code(403).send({error:'owner_required'});
      const today=utcToday();
      const month=monthOf(req.query.month??today.slice(0,7));
      if(month<'2000-01'||month>today.slice(0,7)) return reply.code(400).send({error:'invalid_month'});
      const {previous=[],...sales}=await readRealtySales(s,month,priorMonth(month));
      const data={...sales,...compareNeighborhoods(sales.areas,previous)};
      if(req.query.format==='json') return data;
      return reply.view('ros/page-realty-map.ejs',{
        ...await ownerGrowShell(req,s.projectId),projectId:s.projectId,today,data,campaigns:await campaignBook(s,'realty'),season:await getSeason(s,'realty'),
      });
    }
    const field=!!req.apps.has('field') && !!req.apps.has('crm') && (!req.ros||req.ros.access?.jobs==='full')
      && !!req.canOpenRelated?.('/ros/jobs');
    const roster=field && readResources && req.canOpenRelated?.('/ros/grow/resources') ?
      await readResources(s) : null;
    const resources=roster?.territories;
    const data=await readTerritories(s,error?{}:req.query,{field,resources});
    data.companies=await profileMap(s,data.month);
    if(req.query.format==='json') return data;
    const projects=await q('SELECT id,name FROM projects WHERE workspace_id=? ORDER BY name',[s.workspaceId]);
    const projectId=s.projectId;
    const [campaigns,signals,season]=await Promise.all([campaignBook(s,'services'),companyBoard(s,data.month),getSeason(s,'services')]);
    const ranked=new Set(data.movement.companies.map(c=>c.domain));
    const companies=signals.companies.filter(c=>c.metrics.length||c.permits.length||c.roles)
      .sort((a,b)=>Number(ranked.has(b.domain))-Number(ranked.has(a.domain))||
        String(b.lastObservedOn||'').localeCompare(String(a.lastObservedOn||''))||a.domain.localeCompare(b.domain));
    const movements={companies:companies.slice(0,30),limited:signals.limited||companies.length>30};
    for(const a of data.areas) {
      a.campaign=campaigns.campaigns.find(c=>c.area===a.id);
      a.roster=(roster?.allocations||[]).filter(r=>r.territory.trim().normalize('NFC').toLowerCase()===a.name.trim().normalize('NFC').toLowerCase());
    }
    return reply.view('ros/page-territories.ejs',{
      ...buildRosNativeShellLocals(req,{projects,project:data.project},{projectId,
        classicHref:'/local/map-rank?project='+projectId,backHref:'/ros/grow?project='+projectId,backLabel:'Grow'}),
      boardReview:req.canOpenRelated?.('/ros/grow/board'), weekly:req.canOpenRelated?.('/ros/grow/scorecard'),
      projectId,data,campaigns,movements,season,error,selected:Number(req.query.area)||0,saved:req.query.saved==='1'&&!error,
      geoBackfill:config.territoryGeoBackfill,
      geoNotice:req.query.geoFilled!==undefined?{filled:Number(req.query.geoFilled)||0,unresolved:Number(req.query.geoUnresolved)||0}:null,
    });
  }
  app.get(path,{preHandler},async(req,reply)=>{
    try { return await show(req,reply); }
    catch(e) {
      if(!e.crm) throw e;
      return reply.code(e.statusCode).send({error:e.message});
    }
  });
  app.post(path,{preHandler},async(req,reply)=>{
    try {
      if((req.body||{}).action==='backfill-geography') {
        if(!config.territoryGeoBackfill) return reply.code(404).send({error:'not_found'});
        const report=await backfillTerritoryGeography(req.packScope);
        if(req.query.format==='json') return report;
        return reply.redirect(path+'?project='+req.packScope.projectId+'&geoFilled='+report.filled.total+
          '&geoUnresolved='+report.unresolved.length,303);
      }
      const result=await playTurn(req.packScope,req.body||{});
      if(req.query.format==='json') return result;
      return reply.redirect(path+'?project='+req.packScope.projectId+'&saved=1'+(result.id?'&area='+result.id:''),303);
    } catch(e) {
      if(!e.crm) throw e;
      reply.code(e.statusCode);
      if(req.query.format==='json'||e.statusCode===404) return reply.send({error:e.message});
      return show(req,reply,e.message);
    }
  });
}
