import { directOwner } from '../launch/feature-panel.js';
import { appsFor } from '../entitlements.js';
import { one } from '../db.js';
import { columns, monthOf, utcToday } from './realty-import.js';
import { sparkEnabled } from './realty-spark.js';
import { stockHeader } from './realty-stock.js';
import { previewRealty, readRealtySales, saveRealty } from './realty-sales.js';
import { config } from '../config.js';

const path = '/ros/grow/realty';
const dollars = new Intl.NumberFormat('en-US',{ style:'currency',currency:'USD' });

export function registerRealtySales(app) {
  async function guard(req,reply) {
    reply.header('Cache-Control','private, no-store').header('Referrer-Policy','no-referrer');
    if (!directOwner(req.auth) || !req.packScope.canManageTeam || (req.ros && req.ros.access?.grow!=='full') ||
        !(await appsFor(req.auth.workspace.id)).has('seo')) return reply.code(403).send({ error:'An owner session with SEO access is required.' });
    const id = req.method==='POST' ? req.body?.project : req.query.project;
    if (!id || Number(id)!==req.packScope.projectId) return reply.code(400).send({ error:'Choose a business first.' });
  }
  async function page(req,reply,preview=null,error='') {
    const scope = req.packScope;
    const { workspaceId,projectId } = scope;
    const report = await readRealtySales(scope,req.query.month);
    const project = await one('SELECT name FROM projects WHERE workspace_id=? AND id=?',[workspaceId,projectId]);
    const sparkReady=sparkEnabled() && !!await one("SELECT project_id FROM project_connections WHERE workspace_id=? AND project_id=? AND kind='spark'",[workspaceId,projectId]);
    return reply.view('ros/page-realty-sales.ejs',{
      spark:sparkEnabled(),sparkReady,stockHeader,flexmlsUi:!!config.flexmlsUi,
      projectId,project,report,preview,error,today:utcToday(),header:columns.join(','),url:path+'?project='+projectId,
      money:n=>n==null?'—':dollars.format(n/100), uiShell:'ros',
      rosSchema:{ zones:{ topbar:{ project_name:project.name,classic_toggle_href:'/overview?project='+projectId } } },
      rosBack:{ back_url:'/ros/grow?project='+projectId,back_label:'Grow' },
    });
  }
  app.get('/ros/grow/realty',{ preHandler:guard },async(req,reply)=>{
    if (req.query.format==='stock-template') {
      return reply.type('text/csv; charset=utf-8').header('Content-Disposition','attachment; filename="acs-housing-stock.csv"').send(stockHeader+'\r\n');
    }
    if (req.query.format==='template') {
      return reply.type('text/csv; charset=utf-8').header('Content-Disposition','attachment; filename="property-export-template.csv"').send(columns.join(',')+'\r\n');
    }
    if (req.query.format==='json') return readRealtySales(req.packScope,req.query.month);
    return page(req,reply);
  });
  app.post('/ros/grow/realty',{ preHandler:guard },async(req,reply)=>{
    const json=req.query.format==='json';
    const month=monthOf(req.query.month ?? utcToday().slice(0,7));
    try {
      if (req.body.action==='preview') {
        const preview=await previewRealty(req.packScope,req.body);
        return json ? preview : page(req,reply,preview);
      }
      const result=await saveRealty(req.packScope,req.body);
      if (json) return result;
      return reply.redirect(path+'?project='+req.packScope.projectId+'&month='+(result.month||month)+'#report',303);
    } catch (e) {
      if (!e.crm || json || ![400,403,404,409,429,502].includes(e.statusCode)) throw e;
      reply.code(e.statusCode);
      return page(req,reply,null,e.message);
    }
  });
}
