import { directOwner } from '../launch/feature-panel.js';
import { ownerGrowShell } from '../ros/strategy-navigation.js';
import { trainingPage } from '../learn/navigation.js';
import { fenceCsv } from './fence-model.js';
import { maxRuns, readFenceForm, runCount, fenceSketch, priceNames, formatCents } from '../../public/fence-math.js';

const path = '/ros/grow/fence';
const runFields = ['label','length','gateWidth','gateOffset','joinPrevious'];

// A normal POST can add and remove rows even in the middle of an incomplete
// measurement. Keep invalid entries visible for correction, never for export.
function resize(fields, action) {
  const count = runCount(fields);
  if (action === 'add') {
    if (count >= maxRuns) throw new RangeError('A plan can have at most ' + maxRuns + ' runs.');
    fields.count = String(count+1);
    for (const key of runFields) delete fields[key+'_'+count];
    return;
  }
  const index = Number(action.slice(7));
  if (count < 2 || index >= count) throw new RangeError('Choose another run to remove.');
  for (let i=index; i<count-1; i++) {
    for (const key of runFields) fields[key+'_'+i] = fields[key+'_'+(i+1)];
  }
  // A previously shared corner may no longer exist.
  delete fields['joinPrevious_'+index];
  fields.count = String(count-1);
}

export function mountFence(app) {
  const guard = async (req,reply) => {
    reply.header('Cache-Control','private, no-store');
    const scope = req.packScope;
    if (!directOwner(req.auth) || !scope?.canManageTeam || !scope.canMoney ||
        !req.apps?.has('field') || req.ros?.role?.costData === false ||
        ['assigned','own'].includes(req.ros?.role?.jobScope) || (req.ros && [req.ros.access?.grow,req.ros.access?.jobs,req.ros.access?.money].some(level=>level!=='full'))) {
      return reply.code(403).send({error:'owner_only'});
    }
    if (req.query.project !== String(scope.projectId) ||
        (req.method === 'POST' && String(req.body?.project) !== req.query.project)) {
      return reply.code(404).send({error:'project_not_found'});
    }
  };
  async function page(req, reply, fields, result=null, error='') {
    const projectId = req.packScope.projectId;
    return trainingPage(req,reply,'ros/fence-measurements.ejs','Fence measurements',{
      ...await ownerGrowShell(req,projectId,path), projectId, url:path+'?project='+projectId,
      fields, result, error, maxRuns, priceNames, formatCents, sketches:result ? fenceSketch(result) : [],
    });
  }
  app.get('/ros/grow/fence',{preHandler:guard},async (req,reply) =>
    page(req,reply,{ count:'1', unit:'ft', panelWidth:'8', wastePct:'10' }));

  app.post('/ros/grow/fence',{preHandler:guard},async (req,reply) => {
    const { action='preview', project, _csrf, ...fields } = req.body;
    const resizeRows = action === 'add' || (typeof action === 'string' && /^remove_\d{1,2}$/.test(action));
    if ((!resizeRows && !['preview','csv','save'].includes(action)) ||
        Object.values(fields).some(value => typeof value !== 'string' || value.length > 200)) {
      return reply.code(400).send({ error:'Invalid fence form.' });
    }
    try {
      runCount(fields);
      if (resizeRows) {
        resize(fields,action);
        return page(req,reply,fields);
      }
      const result = readFenceForm(fields);
      if (action === 'save' || action === 'csv') {
        const csv = action === 'csv';
        reply.header('X-Content-Type-Options','nosniff')
          .header('Content-Disposition',csv ? 'attachment; filename="fence-materials.csv"' : 'attachment; filename="fence-plan.json"');
        return csv ? reply.type('text/csv; charset=utf-8').send(fenceCsv(result)) : reply.type('application/json').send(result.plan);
      }
      return page(req,reply,fields,result);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      reply.code(400);
      if (req.headers.accept?.includes('text/html') && /^\d{1,2}$/.test(fields.count) && Number(fields.count) <= maxRuns && Number(fields.count) >= 1) {
        return page(req,reply,fields,null,error.message);
      }
      return reply.send({error:error.message});
    }
  });
}
