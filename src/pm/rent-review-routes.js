import { q } from '../db.js';
import { appsFor } from '../entitlements.js';
import { permissionsFor } from '../field/team.js';
import { areaDecision } from '../crm/pay-perm-w61.js';
import { can } from '../security.js';
import { gateDecision, rosContext } from '../ui/roles.js';
import { resolveView } from '../ui/library.js';
import { buildRosNativeShellLocals } from '../ros/ros-native-shell.js';
import { readRentReview } from './rent-review.js';
import { ages, dollars, kinds, pageSize, rentCsv, views } from './rent-review-model.js';
import { LEASE_LABELS } from './leases.js';
import { KIND_LABELS } from './charges.js';

export function canReviewRent(grants,seat) {
  return ['properties.view','leases.view','money.view'].every(key=>grants.has(key))
    && !grants.has('jobs.assigned_only') && !grants.has('crm.assigned_only')
    && areaDecision(grants,'transactions')!==false
    && (!seat || (seat.role?.costData===true && seat.role?.jobScope==='all'
      && ['customers','money'].every(k=>gateDecision({level:seat.access?.[k],method:'GET'})==='allow')));
}

function money(value) {
  if(value==null) return '—';
  const [whole,cents]=dollars(Math.abs(value)).split('.');
  return (value<0?'-':'')+'$'+whole.replace(/\B(?=(\d{3})+(?!\d))/g,',')+'.'+cents;
}

export function mountRentReview(app) {
  app.get('/pm/rent-review',async(req,reply)=>{
    reply.header('Cache-Control','private, no-store').header('Referrer-Policy','same-origin');
    const auth=req.auth;
    if(!auth) return reply.redirect('/login?next='+encodeURIComponent(req.url));
    const deny=()=>reply.code(403).send({error:'Property, lease and payment access is required.'});
    if(auth.kind!=='session' || auth.support || auth.internal || auth.impersonator ||
       !can(auth,'read') || !req.apps?.has('pm') || !(await appsFor(auth.workspace.id,{plan:auth.workspace.plan})).has('pm')) return deny();

    const {project:pid,format='html',...filters}=req.query;
    if(typeof pid!=='string' || !/^[1-9]\d*$/.test(pid) || !Number.isSafeInteger(Number(pid))) {
      return reply.code(404).send({error:'Business not found.'});
    }
    const scope={workspaceId:auth.workspace.id,projectId:Number(pid),userId:auth.user.id};
    const projects=await q('SELECT id,name,brand_key FROM projects WHERE workspace_id=? ORDER BY id',[scope.workspaceId]);
    const project=projects.find(p=>p.id===scope.projectId);
    if(!project) return reply.code(404).send({error:'Business not found.'});
    const seat=req.ros || await rosContext(auth,{optionalAssignment:req.uiLibraryMode!=='preview'});
    if(!canReviewRent(await permissionsFor(scope),seat)) return deny();
    if(!['csv','json','html'].includes(format)) return reply.code(400).send({error:'Choose HTML, CSV or JSON.'});

    let report;
    try {
      report=await readRentReview(scope,filters);
    } catch(e) {
      if(!e.crm) throw e;
      return reply.code(e.statusCode).send({error:e.message});
    }
    if(format==='csv') return reply.type('text/csv; charset=utf-8')
      .header('Content-Disposition','attachment; filename="rent-review-'+report.today+'.csv"').send(rentCsv(report));

    const pages=Math.max(1,Math.ceil(report.rows.length/pageSize));
    const page=Math.min(pages,report.filters.page);
    const rows=report.rows.slice((page-1)*pageSize,page*pageSize);
    const total=report.rows.length;
    if(format==='json') return {...report,rows,total,page,pages,pageSize};

    const home='/pm/rent-review?project='+pid;
    const href=change=>{
      const params=new URLSearchParams();
      for(const [k,v] of Object.entries({...filters,...change})) if(v!=null && v!=='') params.set(k,String(v));
      return home+(params.size?'&'+params:'');
    };
    const locals={projectId:project.id,project,projects,home,href,page,pages,pageSize,total,rows,money,kinds,ages,views,
      report,leaseLabels:LEASE_LABELS,chargeLabels:KIND_LABELS,title:'Rent and collections'};
    if(resolveView(req.uiPrefs,req.uiLibraryMode)!=='app')
      return reply.page('pm/rent-review.ejs',{...locals,classic:true});
    const shell=buildRosNativeShellLocals(req,{project,projects},{projectId:project.id,classicHref:href({}),
      backHref:'/pm/rent-roll?project='+pid,backLabel:'Rent roll'});
    return reply.view('pm/rent-review.ejs',{...shell,...locals,classic:false});
  });
}
