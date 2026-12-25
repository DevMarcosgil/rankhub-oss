import { ownerGrowShell } from './strategy-navigation.js';
import { directOwner } from '../launch/feature-panel.js';
import { config } from '../config.js';
import { launchState, updateLaunch, formBrief } from '../seo/launch-studio.js';
import { websitePages, websiteZip, releaseHost, brandKit } from '../seo/launch-export.js';
import { saveLaunchSite } from '../sites/launch-draft.js';

const ownerState = req => launchState(req.packScope,{ownerWeb:true,crm:req.apps.has('crm')});
const url = '/ros/grow/launch';
export function canLaunch(req) {
  return directOwner(req.auth) && req.apps?.has('seo') && (!req.ros || req.ros.access?.grow==='full');
}
export function mountLaunchStudio(app) {
  async function preHandler(req,reply) {
    reply.header('Cache-Control','private, no-store');
    if (!canLaunch(req)) return reply.code(403).send({error:'owner_only'});
  }
  const render = async (req,reply,error='') => {
    const view=await ownerState(req);
    const projectId=view.project.id;
    return reply.view('ros/page-launch.ejs',{
      projectId, view, error, kit:view.brief ? brandKit(view.brief):null, host:releaseHost(view.project.domain), mcpUrl:config.appUrl+'/mcp', crm:req.apps.has('crm'), saved:!error && req.query.saved==='1',
      ...await ownerGrowShell(req, projectId),
    });
  };
  app.get(url,{preHandler},async(req,reply)=>render(req,reply));
  app.post(url,{preHandler},async(req,reply)=>{
    const input = req.body || {};
    try {
      if (['site','prepare','attach'].includes(input.action) && !req.apps.has('crm')) return reply.code(403).send({error:'crm_required'});
      const result = await updateLaunch(req.packScope,{...input,brief:formBrief(input)},false,saveLaunchSite);
      if (result.siteId) return reply.redirect('/crm/sites?project='+req.packScope.projectId,303);
      const anchor = ['research','forget'].includes(input.action) ? 'study'
        : ['prepare','attach','detach'].includes(input.action) ? 'capture' : input.action==='approve'?'release':'preview';
      return reply.redirect(url+'?project='+req.packScope.projectId+'&saved=1#'+anchor,303);
    } catch (e) {
      if (!e.crm) throw e;
      reply.code(e.statusCode);
      return render(req,reply,e.message);
    }
  });
  app.get('/ros/grow/launch/preview',{preHandler},async(req,reply)=>{
    const state=await ownerState(req);
    if (!state.brief) {
      const accept = String(req.headers?.accept || '');
      const wantsHtml = req.query?.format !== 'json' && (accept.includes('text/html') || !accept.includes('application/json'));
      if (wantsHtml && typeof reply.view === 'function') {
        const projectId = state.project.id;
        return reply.code(409).view('ros/page-not-found.ejs', {
          ...await ownerGrowShell(req, projectId, '/ros/grow/launch'),
          projectId,
          title: 'Save a brief to preview',
          view: {
            message: 'Save a business brief in Launch Studio first so RankHub can generate your website preview.',
            back_href: '/ros/grow/launch?project=' + projectId,
            back_label: 'Back to Launch Studio',
          },
        });
      }
      return reply.code(409).send({error:'save_a_brief_first'});
    }
    const pages=websitePages(state,true);
    const page=req.query.page || 'home';
    if (typeof page!=='string' || !Object.hasOwn(pages,page)) return reply.code(404).send({error:'unknown_page'});
    return reply.type('text/html; charset=utf-8').send(pages[page]);
  });
  app.get('/ros/grow/launch/site.zip',{preHandler},async(req,reply)=>{
    const state=await ownerState(req);
    if (!state.approved) return reply.code(409).send({error:'approval_required'});
    if (state.capture.linked && !state.capture.url) return reply.code(409).send({error:'reactivate_or_detach_form'});
    reply.header('Content-Disposition','attachment; filename="website-v'+state.revision+'.zip"');
    state.canonical=req.query.canonical==='1';
    return reply.type('application/zip').send(websiteZip(state));
  });
}
