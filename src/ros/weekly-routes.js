import { directOwner } from '../launch/feature-panel.js';
import { appsFor } from '../entitlements.js';
import { toCsv } from '../util/csv.js';
import { decimal, describe, directions, offset, results, units } from './weekly-metrics.js';
import { eventText, loadWeekly, updateWeekly } from './weekly-scorecard.js';

const path = '/ros/grow/scorecard';
function csv(data) {
  const columns = ['Week of','Measure','Unit','Owner','Direction','Goal','Actual','Source value','Source note','Owner correction',
    'Status','Corrective action','Assigned to','Due','Status of action','Progress note'];
  const rows = data.metrics.flatMap(item=>item.cells.map(cell=>{
    const { goal:g,action:a } = cell;
    return [cell.week,item.label,units[item.unit],g?.owner,g?directions[g.direction]:null,
      decimal(item.key,g?.threshold),decimal(item.key,cell.actual),decimal(item.key,cell.observed),cell.reason,
      cell.manual?.why,results[cell.result],a?.note,a?.owner,a?.due,a?(a.done?'Closed':'Open'):null,a?.resolution];
  }));
  return toCsv(columns.map((label,key)=>({ label,key })),rows);
}

export function mountWeekly(app) {
  const guard = async (req,reply) => {
    reply.header('Cache-Control','private, no-store');
    if (!directOwner(req.auth) || !req.packScope.canMoney || !req.packScope.canManageTeam ||
      (req.ros && req.ros.access?.grow!=='full')) return reply.code(403).send({ error:'owner_only' });
    const apps = await appsFor(req.auth.workspace.id);
    if (!apps.has('crm') || !apps.has('field')) return reply.code(403).send({ error:'app_not_enabled' });
    if (req.method==='POST' && Number(req.body?.project)!==req.packScope.projectId) {
      return reply.code(400).send({ error:'Choose a business.' });
    }
  };
  async function render(req,reply,error='') {
    const scope = req.packScope;
    const data = await loadWeekly(scope);
    if (!error && req.query.format==='json') return data;
    if (!error && req.query.format==='csv') {
      return reply.type('text/csv; charset=utf-8').header('Content-Disposition','attachment; filename="weekly-scorecard.csv"').send(csv(data));
    }
    const key = req.body?.metric ?? req.query.metric ?? data.attention[0];
    const week = req.body?.week ?? req.query.week;
    const item = data.metrics.find(m=>m.key===key) || data.metrics[0];
    const cell = [item.current,...item.cells].find(c=>c.week===week) || item.cells[0];
    const projectId = scope.projectId;
    const url = path+'?project='+projectId;
    return reply.view('ros/page-weekly-scorecard.ejs',{
      data,item,cell,url,projectId,error,describe,decimal,results,directions,units,eventText,
      ownerName:req.auth.user.name || '', due:offset(data.today,7),
      link:(key,start) => url+'&metric='+key+'&week='+start+'#measure',
      uiShell:'ros',rosSchema:{ zones:{ topbar:{ project_name:data.project,classic_toggle_href:'/overview?project='+projectId } } },
      rosBack:{ back_url:'/ros/today?project='+projectId,back_label:'Today' },
    });
  }
  app.get('/ros/grow/scorecard',{ preHandler:guard },async (req,reply)=>render(req,reply));
  app.post('/ros/grow/scorecard',{ preHandler:guard },async (req,reply)=>{
    try {
      const saved = await updateWeekly(req.packScope,req.body);
      if (req.query.format==='json') return saved;
      if (saved.reviewed) return reply.redirect(path+'?project='+req.packScope.projectId+'#review',303);
      return reply.redirect(path+'?project='+req.packScope.projectId+'&metric='+saved.metric+'&week='+saved.week+'#measure',303);
    } catch (e) {
      if (!e.crm || ![400,409].includes(e.statusCode) || req.query.format==='json') throw e;
      reply.code(e.statusCode);
      return render(req,reply,e.message);
    }
  });
}
