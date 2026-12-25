import { config } from '../config.js';
import { one } from '../db.js';
import { isNative } from '../native.js';
import { resolveView } from '../ui/library.js';
import { directOwner } from '../launch/feature-panel.js';

const ros = req => resolveView(req.uiPrefs,req.uiLibraryMode)==='app';
const valid = id => typeof id==='string' && /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));

// An installed app must not retain a customer id. Resolve it from the current session
// after sign-in. A link to an unavailable business must never start model setup for another.
async function business(req,explicit) {
  if(req.auth?.kind!=='session')return null;
  const wid=req.auth.workspace.id;
  if(explicit!==undefined){
    if(!valid(explicit))return null;
    return one('SELECT id,name FROM projects WHERE workspace_id=? AND id=?',[wid,Number(explicit)]);
  }
  const cookie=req.cookies?.rh_project;
  return one('SELECT id,name FROM projects WHERE workspace_id=? ORDER BY (id=?) DESC,id LIMIT 1',
    [wid,valid(cookie)?Number(cookie):0]);
}

export function mountInstall(app) {
  app.get('/app/start',async(req,reply)=>{
    if(req.auth?.kind!=='session')return reply.code(403).send({error:'session_required'});
    const p=await business(req);
    if(!p&&directOwner(req.auth))return reply.redirect('/onboarding');
    return reply.redirect((ros(req)?'/library':'/overview')+(p?'?project='+p.id:''));
  });
  app.get('/download',async(req,reply)=>{
    if(isNative(req))return reply.redirect('/app/start');
    const signedIn=req.auth?.kind==='session';
    const project=await business(req,req.query.project);
    const canPlan=!!(project&&config.harness?.tab&&directOwner(req.auth));
    const prefix=signedIn&&ros(req)&&config.rosFullSuite?.enabled?'/ros':'';
    reply.header('Cache-Control','private, no-store');
    return reply.view('public/install.ejs',{
      title:'Install RankHub',signedIn,signupOpen:config.signupEnabled!==false,
      models:canPlan?prefix+'/harness?project='+project.id+'#models':null,
      businessName:canPlan?project.name:null
    },{layout:false});
  });
}
