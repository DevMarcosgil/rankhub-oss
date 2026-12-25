// Field > Add Instant Estimator to your site (Roofr RX-w7-05). The owner pastes one of their estimator links; the page shows the
// copy-paste snippets (a sandboxed iframe, or a script tag that builds it) and a live preview of the framed form. Reading needs
// money.view, as the Instant Estimator page does. Nothing is saved. The preview is the real embed route (/estimate/<token>/embed),
// the one route of the estimator that other sites may frame; every other estimator page stays frame-ancestors 'self'.
import { registerTool } from './registry.js';
import * as team from '../field/team.js';
import { q } from '../db.js';
import { config } from '../config.js';
import { embedKitFor, linkChoices } from '../field/estimator-embed-kit.js';

registerTool('field/estimator-embed', async (ctx) => {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Estimator links belong to a project (one per brand or business).' };
  const s = { workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id };
  if (!(await team.can(s, 'money.view'))) return team.denied('money.view', 'Adding the Instant Estimator to your site');
  const req = ctx.req;
  let kit = null; let error = null; let statusCode = 0;
  if (req.method === 'POST') {
    try { kit = await embedKitFor(s, req.query.link, config.appUrl); } catch (e) { if (!e.crm) throw e; error = e.message; statusCode = e.statusCode || 400; }
  }
  const links = await linkChoices(s, q);
  const vm = {
    state: 'ok', view: 'field-estimator-embed',
    kpis: [{ label: 'Links on', value: links.filter((l) => l.active).length }, { label: 'Links', value: links.length }],
    source: { name: 'RankHub Instant Estimator (own records)', fetchedAt: new Date().toISOString(), cost: 0 },
    extra: { links, kit },
  };
  if (error) { vm.statusCode = statusCode; vm.flash = error; vm.error = error; }
  return vm;
}, { cost: 'local' });
