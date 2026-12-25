import { q } from '../db.js';
import { fail } from '../crm/store.js';
import { resolveView } from '../ui/library.js';
import { buildRosNativeShellLocals } from '../ros/ros-native-shell.js';
import { addDays } from './leases.js';
import { canReviewRent } from './rent-review-routes.js';
import { dollars } from './rent-review-model.js';
import { propertyContext, validId } from './operations-access.js';
import { cadences, reasons, installmentQueue, leaseInstallments, scheduleRows } from './installments.js';

const money=value=>'$'+dollars(value).replace(/\B(?=(\d{3})+\.)/g,',');

export function mountInstallments(app){
  const handle=async(req,reply)=>{
    reply.header('Cache-Control','private, no-store').header('Referrer-Policy','same-origin');
    try {
      if(!req.auth) return reply.redirect('/login?next='+encodeURIComponent(req.url));
      if(req.auth.kind!=='session') fail(403,'Sign in to your workspace.');
      const post=req.method==='POST';
      const pid=req.query.project??req.body?.project;
      if(!validId(pid)) fail(404,'Business not found.');
      const projectId=Number(pid);
      const scope={workspaceId:req.auth.workspace.id,userId:req.auth.user.id,projectId};
      const projects=await q('SELECT id,name,brand_key FROM projects WHERE workspace_id=? ORDER BY id',[scope.workspaceId]);
      const project=projects.find(p=>p.id===projectId);
      if(!project) fail(404,'Business not found.');
      const {rights,grants,seat}=await propertyContext(req,scope);
      if(!rights.statements || !canReviewRent(grants,seat)) fail(403,'Property, lease and payment access is required.');
      const editable=rights.editLeases && rights.saveStatement;
      if(post && !editable) fail(403,'Editing leases and money is required to change a schedule.');
      const wanted=req.query.lease??req.body?.lease;
      if(wanted!==undefined && !validId(wanted)) fail(404,'Lease not found.');
      const id=wanted===undefined?null:Number(wanted);
      if(post && (!validId(req.body?.lease) || Number(req.body.lease)!==id || !validId(req.body?.project)))
        fail(400,'Choose one business and lease before continuing.');

      const base='/pm/installments?project='+projectId;
      const detail=id?base+'&lease='+id:base;
      const classic=resolveView(req.uiPrefs,req.uiLibraryMode)!=='app';
      const local={projectId,project,projects,classic,title:'Rent installments',base,detail,money,cadences,reasons,
        editable,addDays,scheduleRows,problem:null,lease:null};
      if(id){
        let model;
        try {
          model=await leaseInstallments(scope,id,post?req.body:null);
        } catch(e){
          if(!post || !e.crm || ![400,409,422].includes(e.statusCode)) throw e;
          model=await leaseInstallments(scope,id);
          reply.code(e.statusCode);
          local.problem=e.message;
        }
        if(model.saved) return reply.redirect(detail,303);
        Object.assign(local,model);
        const value=(key,fallback)=>typeof req.body?.[key]==='string'?req.body[key].slice(0,20):fallback;
        local.form={first:value('first',addDays(model.today,7)),cadence:value('cadence','monthly'),
          initial:value('initial',''),count:value('count','3')};
      } else Object.assign(local,await installmentQueue(scope));
      if(classic) return reply.page('pm/installments.ejs',local);
      const shell=buildRosNativeShellLocals(req,{project,projects},{projectId,classicHref:detail,
        backHref:id?base:'/pm/home?project='+projectId,backLabel:id?'Rent installments':'Property management'});
      return reply.view('pm/installments.ejs',{...shell,...local});
    } catch(e){
      if(!e.crm) throw e;
      return reply.code(e.statusCode).send({error:e.message});
    }
  };
  app.get('/pm/installments',handle);
  app.post('/pm/installments',handle);
}
