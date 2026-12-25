import {q} from '../db.js';
import {fail} from '../crm/store.js';
import {resolveView} from '../ui/library.js';
import {buildRosNativeShellLocals} from '../ros/ros-native-shell.js';
import {propertyContext,validId} from './operations-access.js';
import {canReviewRent} from './rent-review-routes.js';
import {dollars} from './rent-review-model.js';

// The dashboard consults the exact same policies as the individual routes.
const catalog=new WeakMap();
export function availableWorkspaces(app,ctx){
  return new Set((catalog.get(app)||[]).filter(item=>item.access(ctx)).map(item=>item.slug));
}
function money(value){
  if(value==null) return '—';
  const [whole,cents]=dollars(Math.abs(value)).split('.');
  return (value<0?'-':'')+'$'+whole.replace(/\B(?=(\d{3})+(?!\d))/g,',')+'.'+cents;
}

export function mountWorkspace(app,{slug,title,access,run}){
  if(!catalog.has(app)) catalog.set(app,[]);
  catalog.get(app).push({slug,access});
  const path='/pm/'+slug;
  const handle=async(req,reply)=>{
    reply.header('Cache-Control','private, no-store').header('Referrer-Policy','no-referrer');
    let page;
    try{
      if(!req.auth) return reply.redirect('/login?next='+encodeURIComponent(req.url));
      if(req.auth.kind!=='session') fail(403,'Sign in to your workspace.');
      const post=req.method==='POST';
      const pid=req.query.project??req.body?.project;
      if(!validId(pid)) fail(404,'Business not found.');
      if(post&&!validId(req.body?.project)) fail(400,'Choose the business before continuing.');
      const projectId=Number(pid);
      const scope={workspaceId:req.auth.workspace.id,userId:req.auth.user.id,projectId};
      const projects=await q('SELECT id,name,brand_key FROM projects WHERE workspace_id=? ORDER BY id',[scope.workspaceId]);
      const project=projects.find(row=>Number(row.id)===projectId);
      if(!project) fail(404,'Business not found.');
      const ctx=await propertyContext(req,scope);
      const financial=ctx.rights.statements&&canReviewRent(ctx.grants,ctx.seat);
      if(!access({...ctx,financial,req})) fail(403,'You need permission to use this property tool.');
      const base=path+'?project='+projectId;
      const classic=resolveView(req.uiPrefs,req.uiLibraryMode)!=='app';
      const shared={project,projectId,projects,classic,title,base,financial,rights:ctx.rights,money,problem:null};
      page=(file,data)=>{
        if(classic) return reply.page(file,{...shared,...data});
        const shell=buildRosNativeShellLocals(req,{project,projects},{projectId,classicHref:base,
          backHref:'/pm/home?project='+projectId,backLabel:'Property management'});
        return reply.view(file,{...shell,...shared,...data});
      };
      const result=await run({...shared,...ctx,req,post,input:post?req.body:req.query});
      if(slug==='local-forms'&&!post&&typeof result.draftText==='string'&&/^draft-[a-z0-9-]+\.txt$/.test(result.filename)){
        return reply.type('text/plain; charset=utf-8').header('X-Content-Type-Options','nosniff')
          .header('Content-Disposition','attachment; filename="'+result.filename+'"').send(result.draftText);
      }
      if(slug==='listings'&&!post&&typeof result.preview==='string'&&['json','xml'].includes(result.format)&&
        /^preview-[1-9]\d*-[1-9]\d*\.(json|xml)$/.test(result.filename)){
        return reply.type('application/'+result.format+'; charset=utf-8').header('X-Content-Type-Options','nosniff')
          .header('Content-Disposition','attachment; filename="'+result.filename+'"').send(result.preview);
      }
      if(typeof result.csv==='string' && /^[a-z0-9-]+\.csv$/.test(result.filename)){
        return reply.type('text/csv; charset=utf-8').header('Content-Disposition',
          'attachment; filename="'+result.filename+'"').send(result.csv);
      }
      if(result.redirect){
        if(!/^\/(?:pm|share)\/[a-z0-9-]+(?:[?#]|$)/i.test(result.redirect)) throw new Error('Invalid property redirect');
        return reply.redirect(result.redirect,303);
      }
      return page('pm/'+slug+'.ejs',result);
    }catch(e){
      if(!e.crm) throw e;
      reply.code(e.statusCode);
      if(page && req.headers.accept?.includes('text/html') && [400,402,409,413,422,502,503].includes(e.statusCode))
        return page('pm/workspace-error.ejs',{problem:e.message});
      return reply.send({error:e.message});
    }
  };
  app.get(path,handle);
  app.post(path,handle);
}
