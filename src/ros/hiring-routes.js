import * as trainingTools from './training-matrix.js';
import { workforceAction, skills, rubric, stages, reasons, levels } from './hiring-workforce.js';
import { ownerGrowShell } from './strategy-navigation.js';
import { randomUUID } from 'node:crypto';
import { directOwner } from '../launch/feature-panel.js';
import { appsFor } from '../entitlements.js';
import { toCsv } from '../util/csv.js';
import { afterDays, choices, prefill, sections } from './hiring-model.js';
import { readHiring, saveHiring } from './hiring-store.js';

const path = '/ros/grow/hiring';
const cash = new Intl.NumberFormat('en-US',{ style:'currency',currency:'USD',maximumFractionDigits:2 });
const time = new Intl.NumberFormat('en-US',{ maximumFractionDigits:1 });
const formatter = new Intl.DateTimeFormat('en-US',{ month:'short', year:'numeric', timeZone:'UTC' });
const month = key => formatter.format(new Date(key+'-01T00:00:00Z'));
const money = value => value == null ? '—' : cash.format(value/100);
const hours = value => value == null ? '—' : time.format(value/60) + ' h';

function csv(plan) {
  const cols = ['Option','Month','Incoming hours','Total capacity hours','Delivered hours','Waiting hours','Revenue','Collected',
    'Additional labor','Setup','Total spending','Net before collection timing','Ending cash','Lowest cash','Downside ending cash'];
  const rows = Object.keys(choices).flatMap(key => plan.forecast.options[key].rows.map(r => [
    choices[key], r.month, ...[r.incoming,r.capacity,r.served,r.backlog].map(m => (m/60).toFixed(2)),
    ...[r.revenue,r.receipts,r.labor,r.setup,r.out,r.net,r.cash,r.low,r.downsideCash].map(c => (c/100).toFixed(2)),
  ]));
  return toCsv(cols.map((label,key) => ({ label,key })),rows);
}

export function mountHiring(app) {
  const guard = async (req, reply) => {
    reply.header('Cache-Control','private, no-store');
    if (!directOwner(req.auth) || !req.packScope.canMoney || !req.packScope.canManageTeam ||
        (req.ros && req.ros.access?.grow !== 'full')) {
      return reply.code(403).send({ error:'owner_only' });
    }
    const apps = await appsFor(req.auth.workspace.id);
    if (!apps.has('field') || !apps.has('crm')) return reply.code(403).send({ error:'app_not_enabled' });
    if (req.method === 'POST' && (!req.body?.project || Number(req.body.project) !== req.packScope.projectId)) {
      return reply.code(400).send({ error:'Choose the business for this forecast.' });
    }
  };
  async function render(req, reply, error = '') {
    const s = req.packScope;
    const query = error
      ? { ...req.query, plan:req.body.plan ?? req.query.plan, worker:req.body.worker ?? req.query.worker, format:'' }
      : req.query;
    if (req.method==='GET' && query.format==='training-calendar') {
      const calendar=await trainingTools.calendarForTeam(s);
      return reply.type('text/calendar; charset=utf-8').header('Content-Disposition','attachment; filename="team-deadlines.ics"').send(calendar);
    }
    const view = await readHiring(s, query);
    const { live, plan } = view;
    if (!error && query.format === 'json') return view;
    if (!error && query.format === 'guide') {
      if (!plan?.skill) return reply.code(404).send({error:'Open a position first.'});
      const lang = query.lang ?? 'en';
      if (!['en','es'].includes(lang)) return reply.code(400).send({error:'Choose English or Spanish.'});
      reply.header('X-Robots-Tag','noindex, noarchive');
      return reply.view('ros/hiring-guide.ejs',{lang,skill:plan.skill,sample:skills[plan.skill]});
    }
    if (!error && query.format === 'csv') {
      if (!plan) return reply.code(404).send({ error:'Save a forecast first.' });
      return reply.type('text/csv; charset=utf-8').header('Content-Disposition','attachment; filename="staffing-forecast.csv"').send(csv(plan));
    }
    const editing = !plan || query.edit === '1' || query.new === '1' || req.body?.action === 'forecast';
    const values = prefill(query.new === '1' ? null : plan?.forecast, live);
    const best = plan?.forecast.staffing?.best;
    if (editing && best && query.variant === '1') {
      values.count = best.count;
      const offset = live.months.findIndex(row => row.month === best.start);
      values.lead = Math.max(0,offset);
    }
    if (error && editing) {
      for (const key of Object.keys(values)) {
        if (typeof req.body[key] === 'string') values[key] = req.body[key].slice(0,100);
      }
    }
    return reply.view('ros/page-hiring.ejs', {
      practiceTeam: req.canOpenRelated?.('/ros/learn') && (!req.ros || req.ros.access?.today === 'full'),
      ...view, trainingTools, skills, rubric, stages, reasons, levels, editing, values, choices, sections, error, hours, month, money,
      reviewDate:afterDays(live.date,60), requestId:randomUUID(), projectId:s.projectId,
      url:path+'?project='+s.projectId, ...await ownerGrowShell(req, s.projectId),
    });
  }
  app.get('/ros/grow/hiring', { preHandler:guard }, async (req,reply) => render(req,reply));
  app.post('/ros/grow/hiring', { preHandler:guard }, async (req,reply) => {
    try {
      const result = await saveHiring(req.packScope,req.body);
      if (req.query.format === 'json') return result;
      if (result.worker) {
        const params = new URLSearchParams({project:req.packScope.projectId,worker:result.worker});
        if (/^[1-9]\d{0,13}$/.test(req.query.plan)) params.set('plan',req.query.plan);
        return reply.redirect(path+'?'+params+'#employee',303);
      }
      const action = req.body.action;
      const target = path+'?project='+req.packScope.projectId+'&plan='+result.id;
      if (workforceAction(action)) {
        const q = new URLSearchParams();
        if (action !== 'admit' && ['recruit','team','archive','all'].includes(req.query.group)) {
          q.set('group',req.query.group);
          if (/^[1-9]\d{0,8}$/.test(req.query.roster)) q.set('roster',req.query.roster);
        }
        const section = result.applicant && (!q.size || q.get('group')==='all') ? 'person-'+result.applicant : 'workforce';
        return reply.redirect(target+(q.size ? '&'+q : '')+'#'+section,303);
      }
      const section = action==='forecast' ? 'comparison' : action==='decide' && req.body.choice==='hire' ? 'workforce' : 'decision';
      return reply.redirect(target+'#'+section,303);
    } catch (error) {
      if (!error.crm || req.query.format === 'json' || ![400,409].includes(error.statusCode)) throw error;
      reply.code(error.statusCode);
      return render(req,reply,error.message);
    }
  });
}
