import { directOwner } from '../launch/feature-panel.js';
import { trainingPage } from '../learn/navigation.js';
import { ownerGrowShell } from './strategy-navigation.js';
import { readWebsiteHealth, saveWebsiteAction } from '../seo/website-actions.js';
import { toCsv } from '../util/csv.js';

const path = '/ros/grow/website-health';
const filters = {all:'All checks',urgent:'Urgent',review:'Review',unknown:'No evidence',pass:'Passing',open:'Open fixes',overdue:'Overdue'};
const priorities = ['urgent','review','unknown','pass'];
const id = r => 'health-'+r.site+'-'+r.check;
function filtered(report,filter) {
  const sites = report.sites.map(site=>({...site,checks:[...site.checks]}));
  for(const task of report.retired) {
    sites.push({key:task.site,label:'Previous website · '+task.site.slice(0,8),checks:[{
      id:task.check,label:task.check,status:'retired',source:'Saved work',detail:'The original site or check is no longer available.',
      action:'Close this item once you have reviewed the change.',task,
    }]});
  }
  return sites.map(site=>({...site,checks:site.checks
    .filter(c=>filter==='all'||filter===c.status||(['open','overdue'].includes(filter)&&c.task?.[filter]))
    .sort((a,b)=> {
      if (filter==='open'||filter==='overdue') {
        const due=(a.task.due||'9999-99-99').localeCompare(b.task.due||'9999-99-99');
        if(due) return due;
      }
      return priorities.indexOf(a.status)-priorities.indexOf(b.status);
    })})).filter(s=>s.checks.length);
}
function csv(sites) {
  const labels = ['Website','Check','Status','Evidence','Source','Observed','Next step','Fix status','Due (UTC)','Note','Last edit'];
  return toCsv(labels.map((label,key)=>({key,label})),sites.flatMap(s=>s.checks.map(c=>[
    s.label,c.label,c.status,c.detail,c.source,c.observedAt,c.action,c.task?.status,c.task?.due,c.task?.note,c.task?.updatedAt,
  ])));
}

export function mountWebsiteHealth(app) {
  const guard=async (req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    if(!directOwner(req.auth)||!req.apps?.has('seo')||(req.ros&&req.ros.access?.grow!=='full'))
      return reply.code(403).send({error:'owner_only'});
    if (req.query.project!==String(req.packScope.projectId) ||
        (req.method==='POST' && String(req.body?.project)!==req.query.project))
      return reply.code(404).send({error:'Business not found.'});
    if(!Object.hasOwn(filters,req.query.filter??'all') || typeof (req.query.filter??'all')!=='string'
        || !['html','csv','json'].includes(req.query.format??'html') || (req.method==='POST'&&req.query.format==='csv'))
      return reply.code(400).send({error:'Choose a valid filter and format.'});
  };
  async function render(req,reply,error='') {
    const scope=req.packScope;
    const {format,filter='all'}=req.query;
    const report=await readWebsiteHealth(scope);
    const sites=filtered(report,filter);
    if(format==='json') return {...report,sites};
    if(format==='csv') return reply.type('text/csv; charset=utf-8')
      .header('Content-Disposition','attachment; filename="website-health-'+report.asOf+'.csv"').send(csv(sites));
    const home=path+'?project='+scope.projectId;
    return trainingPage(req,reply,'ros/website-health.ejs','Website health',{
      ...await ownerGrowShell(req,scope.projectId,path),projectId:scope.projectId,
      home,filter,filters,report,sites,error,saved:req.query.saved==='1',anchor:id,
    });
  }
  app.get('/ros/grow/website-health',{preHandler:guard},(req,reply)=>render(req,reply));
  app.post('/ros/grow/website-health',{preHandler:guard,bodyLimit:16384},async (req,reply)=>{
    const {project,_csrf,...body}=req.body;
    body.confirm=body.confirm==='1'||body.confirm===true;
    if(typeof body.revision==='string' && /^(0|[1-9]\d*)$/.test(body.revision)) body.revision=Number(body.revision);
    if(body.due==='') body.due=null;
    try {
      const result=await saveWebsiteAction(req.packScope,body);
      if(req.query.format==='json') return result;
      const filter=req.query.filter||'all';
      const target=(['open','overdue'].includes(filter)||['resolve','dismiss'].includes(body.action))?'fixes':id(body);
      return reply.redirect(path+'?project='+req.packScope.projectId+'&filter='+filter+'&saved=1#'+target,303);
    } catch(e) {
      if(!e.crm) throw e;
      reply.code(e.statusCode);
      if(req.query.format==='json') return reply.send({error:e.message});
      return render(req,reply,e.message);
    }
  });
}
