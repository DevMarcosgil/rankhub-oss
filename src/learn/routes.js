import { learnLinks } from '../ros/learn-links.js';
import { trainingPage } from './navigation.js';
import { marketPage } from './market-routes.js';
import { gameShelf } from './resume.js';
import { one } from '../db.js';
import { can } from '../security.js';
import { directOwner } from '../launch/feature-panel.js';
import { buildRosNativeShellLocals } from '../ros/ros-native-shell.js';
import { courses, courseFor, cohort, personal, record } from './session.js';
import { lessons } from './lessons.js';
import { sendDebrief } from './challenges/debrief.js';
import { challengeRead,challengeWrite } from './challenges/store.js';
import { comingSoon } from './coming-soon.js';
import { topics, paths, career, assignments, calendar } from './fieldwork.js';
import { download, workbookTitles } from './downloads.js';

const manages = req => directOwner(req.auth) && req.packScope.canManageTeam;
const base = req => req.routeOptions.url + '?project=' + req.packScope.projectId +
  (typeof req.query.path==='string' && Object.hasOwn(paths,req.query.path) ? '&path='+req.query.path : '');

async function guard(req, reply) {
  reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
  if (req.auth.kind !== 'session' || req.auth.internal || req.auth.support || req.auth.impersonator)
    return reply.code(403).send({error:'Sign in as the learner.'});
  if (req.query.project !== String(req.packScope.projectId))
    return reply.code(404).send({error:'Business not found.'});
  if ((req.query.tab === 'team' || ['seller','instructor'].includes(req.query.download)) && !manages(req))
    return reply.code(403).send({error:'Owner access required.'});
}
function challengeScope(req){
  const destination=req.routeOptions.url==='/ros/grow/learn'?'grow':'today';
  return {...req.packScope,learnPath:req.routeOptions.url,
    canWrite:can(req.auth,'write') && (!req.ros || req.ros.access?.[destination]==='full')};
}
async function render(req, reply, error = '') {
  if(req.query.tab==='market')return marketPage(req,reply);
  const s = req.packScope, {projectId} = s, {track} = req.query;
  const assignmentError = error && req.body?.action === 'assign' && manages(req);
  const course = track === undefined || assignmentError ? null : courseFor(track);
  const tab = assignmentError ? 'team' : req.query.tab || (course ? 'play' : 'games');
  if (!(course ? ['play','study','history','print','apply'] : ['games','team','print','path','challenges']).includes(tab))
    return reply.code(400).send({error:'Choose a training page.'});
  const quick=tab==='challenges'?await challengeRead(challengeScope(req),
    req.query.game===undefined?{}:{game:req.query.game}):null;
  if(!error&&quick&&req.query.download==='debrief')return sendDebrief(reply,quick,req.query.revision);
  if(quick&&req.query.format==='json')return quick;
  const progress = await personal(s);
  const mine = course ? progress.find(p => p.track === course.id) : null;
  const today = new Date().toISOString().slice(0,10);
  const route = career(progress,req.query.path);
  if (!error && req.query.download==='calendar') {
    return reply.header('Content-Disposition','attachment; filename="training-dates.ics"')
      .type('text/calendar; charset=utf-8').send(calendar(progress,today,[s.workspaceId,projectId,s.userId].join('/')));
  }
  if (!error && req.query.download !== undefined) return download(reply, req.query.download, course, mine);
  const team = tab === 'team' ? await cohort(s) : [];
  if (req.query.format === 'json') return tab === 'team' ? team : tab === 'path' ? route : mine || progress;
  const project = await one('SELECT id,name,brand_key FROM projects WHERE workspace_id=? AND id=?', [s.workspaceId, projectId]);
  if (!project) return reply.code(404).send({error:'Business not found.'});
  const grow = req.routeOptions.url === '/ros/grow/learn';
  const destination = grow ? 'grow' : 'today';
  const shell = buildRosNativeShellLocals(req, {project, projects:[project]}, {
    projectId, classicHref:base(req)+(course?'&track='+course.id:'')+'&tab='+tab+(quick?.id?'&game='+quick.id:''), backHref:'/ros/' + destination + '?project=' + projectId, backLabel:grow ? 'Grow' : 'Today',
  });
  const {marketHref}=learnLinks(req,projectId);
  const shelf=tab==='games'?await gameShelf(s,marketHref):null;
  return trainingPage(req,reply,'ros/page-learn.ejs','Play & Learn', {
    ...shell, project, projectId, courses, course, lessons, workbookTitles, progress, mine, team, tab,
    quick,comingSoon:tab==='games'?comingSoon:[],
    weekNumber:typeof req.query.week==='string'&&/^[1-8]$/.test(req.query.week)?Number(req.query.week):0,
    home:base(req), market:marketHref, campaign:shelf?.campaign, shelf, owner:manages(req), error, today, titles:topics, paths, route,
    pathBase:req.routeOptions.url+'?project='+projectId,
    exercises:course?assignments(track,route.id):[],
    canTransfer:manages(req) && req.canOpenRelated?.('/ros/grow/strategy') && (!req.ros||req.ros.access?.grow==='full'),
    writable:can(req.auth, 'write') && (!req.ros || req.ros.access?.[destination] === 'full'),
  });
}
async function update(req, reply) {
  if(req.query.tab==='market')return marketPage(req,reply);
  if(req.query.tab==='challenges'){
    const f=req.body||{};
    const command={game:req.query.game,action:f.action,revision:typeof f.revision==='string'&&/^\d{1,10}$/.test(f.revision)?Number(f.revision):NaN,
      confirm:f.confirm==='yes'};
    if(f.workshop!==undefined)command.workshop=f.workshop==='yes';
    if(f.replace!==undefined)command.replace=f.replace==='yes';
    if(f.choice!==undefined)command.choice=f.choice;
    try{
      const saved=await challengeWrite(challengeScope(req),command);
      if(req.query.format==='json')return saved;
      return reply.redirect(saved.href+'#challenge-turn',303);
    }catch(e){
      if(!e.crm||req.query.format==='json')throw e;
      reply.code(e.statusCode);
      return render(req,reply,e.message);
    }
  }
  const course = courseFor(req.query.track), input = req.body || {};
  const here = base(req) + '&track=' + course.id;
  try {
    const saved = await record(req.packScope, course, input, manages(req));
    if (req.query.format === 'json') return saved;
    let next = here + '#decision';
    if (input.action === 'answer') next = here + '&tab=study#' + input.lesson;
    if (['plan','review','discardPlan'].includes(input.action)) next = here + '&tab=apply#experiment';
    if (input.action === 'share') next = here + '&tab=history#sharing';
    if (['bookmark','remove'].includes(input.action)) next = here + '&tab=print#shelf';
    if (input.action === 'assign') next = base(req) + '&tab=team#member-' + input.member + '-' + course.id;
    return reply.redirect(next, 303);
  } catch (e) {
    if (!e.crm || req.query.format === 'json') throw e;
    reply.code(e.statusCode);
    return render(req, reply, e.message);
  }
}
export function mountLearn(app) {
  const view = async (req, reply) => render(req, reply);
  app.get('/ros/grow/learn', {preHandler:guard}, view);
  app.post('/ros/grow/learn', {preHandler:guard, config:{permission:'write'}}, update);
  app.get('/ros/learn', {preHandler:guard}, view);
  app.post('/ros/learn', {preHandler:guard, config:{permission:'write'}}, update);
}
