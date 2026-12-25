// src/tools/grow-journey.js — Business Journey Classic surface (/grow/journey): the Classic
// twin of /ros/grow/journey. Every read and write runs through the SAME shell-agnostic
// service the ROS route calls — readJourney / saveJourney / summary / stages from
// src/ros/business-journey.js and sections from src/ros/business-transition.js — so the
// two shells cannot drift. No duplicate journey logic lives here.
// Gate mirrors showJourney() in src/ros/business-journey-routes.js: the direct owner
// (session login, owner role, no impersonation/support/internal) plus the field & crm
// apps, cost data on, and full grow access when a ROS seat is present on the request.
// Classic requests carry no ROS seat, so the seat checks apply only when req.ros exists.
// Reads and writes arrive by POST forms (a GET never carries an action, app.js rule);
// revision-locked writes surface the service's CrmError message honestly, with the
// transition draft preserved for the work-tab form, exactly like the ROS route.
// Summary download: the tool page's ?format=json path returns this handler's view model,
// which always carries extra.summary — the exact object the ROS route serves from
// /ros/grow/journey/summary.json (summary(readJourney(scope))). The page's download
// link points at that JSON path; there is no second summary route in Classic.
import { registerTool } from './registry.js';
import { directOwner } from '../launch/feature-panel.js';
import { readJourney, saveJourney, summary, stages } from '../ros/business-journey.js';
import { sections } from '../ros/business-transition.js';

const src = () => ({ name: 'RankHub database', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Choose a business first. The Business Journey runs on the selected project.', source: src() });
const denied = () => ({ state: 'error', statusCode: 403, message: 'Only the business owner can use the Business Journey. It needs the Field and CRM apps, cost data on, and full Grow access.', source: src() });

/** The ROS route's scope is req.packScope; the tool handler builds the same shape. */
export const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id });

/** showJourney() (business-journey-routes.js) translated to the tool ctx. */
export function journeyAllowed(ctx) {
  const req = ctx.req || {};
  if (!directOwner(req.auth)) return false;
  if (req.apps && !(req.apps.has('field') && req.apps.has('crm'))) return false;
  if (req.ros && (req.ros.role?.costData === false || req.ros.access?.grow !== 'full')) return false;
  return true;
}

const param = (ctx, ...keys) => { for (const k of keys) { const v = ctx.req.query?.[k]; if (v != null && v !== '') return v; } return null; };
const actionOf = (ctx) => (ctx.req.method === 'POST' ? String(ctx.req.query?.action || '') : '');
const workTab = (key) => (typeof key === 'string' && Object.hasOwn(sections, key) ? key : '');
const validStage = (key) => stages.find((st) => st.key === key)?.key;

registerTool('grow/journey', async (ctx) => {
  if (!ctx.project) return noProject();
  if (!journeyAllowed(ctx)) return denied();
  const scope = scopeOf(ctx);
  const work = workTab(param(ctx, 'work'));
  const viewName = work ? 'grow-journey-transition' : 'grow-journey';
  const baseExtra = (view, extra = {}) => ({
    view, sections, work, selected: validStage(param(ctx, 'stage')) || view.current,
    focus: param(ctx, 'focus') || '', projectId: scope.projectId,
    books: !!ctx.req.apps?.has('books'), error: '', saved: false, draft: {},
    prefill: {
      offerId: view.transition.offer.find((o) => String(o.id) === String(param(ctx, 'bid') || ''))?.id,
      type: sections.obligation.fields.find((f) => f.key === 'type').values.find(([k]) => k === param(ctx, 'task'))?.[0],
    },
    summary: summary(view),
    ...extra,
  });

  const action = actionOf(ctx);
  if (action) {
    const body = { ...(ctx.req.query || {}) };
    try {
      await saveJourney(scope, body);
    } catch (e) {
      if (!e.crm) throw e;
      const view = await readJourney(scope);
      const errWork = body.action === 'transition' ? workTab(body.kind) : work;
      return {
        state: 'ok', statusCode: e.statusCode || 400, view: errWork ? 'grow-journey-transition' : 'grow-journey', source: src(),
        flash: e.message,
        extra: baseExtra(view, {
          error: e.message,
          draft: body.action === 'transition' ? body : {},
          work: errWork,
        }),
      };
    }
    const view = await readJourney(scope);
    const nextWork = action === 'transition' ? workTab(body.kind) : work;
    return {
      state: 'ok', view: nextWork ? 'grow-journey-transition' : 'grow-journey', source: src(),
      flash: 'Changes saved.',
      extra: baseExtra(view, { saved: true, work: nextWork }),
    };
  }

  const view = await readJourney(scope);
  return {
    state: 'ok', view: viewName, source: src(),
    ...(param(ctx, 'saved') === '1' ? { flash: 'Changes saved.' } : {}),
    extra: baseExtra(view, { saved: param(ctx, 'saved') === '1' }),
  };
}, { cost: 'local' });
