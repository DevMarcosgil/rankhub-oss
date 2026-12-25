import { sections } from './business-transition.js';
import { strategyCards, ownerGrowShell } from './strategy-navigation.js';
import { directOwner } from '../launch/feature-panel.js';
import { readJourney, saveJourney, summary, stages } from './business-journey.js';

export function showJourney(req) {
  return directOwner(req.auth) && req.apps?.has('field') && req.apps?.has('crm') &&
    req.ros?.role?.costData !== false && (!req.ros || req.ros.access?.grow === 'full');
}

const path = '/ros/grow/journey';

export function mountJourney(app) {
  const preHandler = async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!showJourney(req)) return reply.code(403).send({ error: 'owner_only' });
  };
  const link = (s, stage) => path + '?project=' + s.projectId + (stage ? '&stage=' + stage : '');
  const workTab = key => typeof key === 'string' && Object.hasOwn(sections,key) ? key : '';
  const validStage = key => stages.find(st => st.key === key)?.key;
  async function render(req, reply, error = '') {
    const s = req.packScope;
    const view = await readJourney(s);
    if (req.query.format === 'json') return view;
    const selected = validStage(req.query.stage) || view.current;
    const work = workTab(req.query.work);
    return reply.view(work ? 'ros/page-business-transition.ejs' : 'ros/page-business-journey.ejs', {
      work, sections, draft: error && work && req.body?.kind === work ? req.body : {},
      prefill: {
        offerId: view.transition.offer.find(o=>String(o.id)===req.query.bid)?.id,
        type: sections.obligation.fields.find(f=>f.key==='type').values.find(([k])=>k===req.query.task)?.[0],
      },
      boardAvailable: !!req.canOpenRelated?.('/ros/grow/board'),
      view, selected, focus: req.query.focus, projectId: s.projectId, books: req.apps.has('books'), error,
      saved: req.query.saved === '1' && !error, strategyCards: strategyCards(req, s.projectId),
      ...await ownerGrowShell(req, s.projectId),
    });
  }
  app.get(path, { preHandler }, async (req, reply) => render(req, reply));
  app.get('/ros/grow/journey/summary.json', { preHandler }, async (req, reply) => {
    reply.header('Content-Disposition', 'attachment; filename="business-readiness.json"');
    return summary(await readJourney(req.packScope));
  });
  app.post(path, { preHandler }, async (req, reply) => {
    const body = req.body || {};
    try {
      const result = await saveJourney(req.packScope, body);
      if (req.query.format === 'json') return result;
      if (body.action === 'transition') {
        const anchor = workTab(body.kind) === 'plan' ? '' : '#record-' + (body.entry_id || result.revision);
        return reply.redirect(link(req.packScope) + '&work=' + workTab(body.kind) + '&saved=1' + anchor, 303);
      }
      const stage = body.action === 'stage' ? validStage(body.stage) : validStage(req.query.stage);
      const section = ['hire','deal','procedure'].includes(body.action) ? '#' + (body.action === 'procedure' ? 'procedures' : body.action) : '';
      return reply.redirect(link(req.packScope, stage) + '&saved=1' + section, 303);
    } catch (e) {
      if (!e.crm || req.query.format === 'json') throw e;
      reply.code(e.statusCode);
      return render(req, reply, e.message);
    }
  });
}
