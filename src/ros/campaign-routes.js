import { q } from '../db.js';
import { appsFor } from '../entitlements.js';
import { ownerGrowShell } from './strategy-navigation.js';
import { mode, tactics } from './campaign-engine.js';
import { changeCampaign, campaignBook } from './campaign-store.js';

const path='/ros/grow/campaigns';
export function mountCampaigns(app,preHandler) {
  async function handle(req,reply) {
    const s=req.packScope, projectId=s.projectId;
    reply.header('Referrer-Policy','no-referrer');
    if(!s.canManageTeam||!(await appsFor(s.workspaceId)).has('seo')) return reply.code(403).send({error:'owner_required'});
    const json=req.query.format==='json';
    const post=req.method==='POST';
    let vertical, error='';
    try {
      vertical=mode(req.query.vertical);
      if(post&&req.query.id!==undefined&&String(req.body?.id)!==req.query.id)
        return reply.code(404).send({error:'campaign_not_found'});
      if(post) {
        const saved=await changeCampaign(s,vertical,req.body||{});
        if(json) return saved;
        return reply.redirect(path+'?project='+projectId+'&vertical='+vertical+'&id='+saved.id+'&saved=1',303);
      }
    } catch(e) {
      if(!e.crm) throw e;
      reply.code(e.statusCode);
      if(!vertical||json||e.statusCode===404) return reply.send({error:e.message});
      error=e.message;
    }
    const book=await campaignBook(s,vertical);
    if(req.query.id!==undefined&&!book.campaigns.some(c=>String(c.id)===req.query.id))
      return reply.code(404).send({error:'campaign_not_found'});
    if(json) return book;
    const areas=vertical==='services'?await q('SELECT id,name FROM strategy_areas WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY name',[s.workspaceId,projectId]):[];
    const current=book.campaigns.find(c=>c.id===Number(req.query.id))||
      (!req.query.new&&book.campaigns.find(c=>c.state==='active'||c.state==='paused'));
    const decisions=current?await q(`SELECT revision,action,DATE_FORMAT(created_at,'%Y-%m-%d') day,
      JSON_UNQUOTE(JSON_EXTRACT(detail_json,'$.reason')) reason
      FROM strategy_campaign_events WHERE workspace_id=? AND project_id=? AND campaign_id=?
      AND action IN ('correct','resume','stop') ORDER BY revision DESC LIMIT 100`,[s.workspaceId,projectId,current.id]):[];
    return reply.view('ros/page-campaigns.ejs',{
      decisions,
      ...await ownerGrowShell(req,projectId),projectId,book,areas,current,vertical,
      tactics:tactics[vertical],error,saved:req.query.saved==='1',area:Number(req.query.area),
      canStaff:!!req.canOpenRelated?.('/ros/grow/resources'),
      canBoard:!!req.canOpenRelated?.('/ros/grow/board')
    });
  }
  app.get(path,{preHandler},handle);
  app.post(path,{preHandler},handle);
}
