// src/tools/grow-launch.js — Launch Studio (/grow/launch): the Classic twin of the ROS
// Launch Studio (/ros/grow/launch, src/ros/launch-routes.js). A thin Classic mount over the
// SAME service layer the ROS route calls — launchState / updateLaunch / formBrief
// (src/seo/launch-studio.js), brandKit / releaseHost (src/seo/launch-export.js) and
// saveLaunchSite (src/sites/launch-draft.js) — so the two shells cannot drift.
// Gate mirrors canLaunch() in launch-routes.js: direct owner session + the seo app
// (the ROS-only grow-access check does not apply outside the ROS shell). The grow
// toolkit itself is app 'seo', so toolPage already 403s a locked seo app before here.
// Writes arrive by POST forms (a GET never carries an action, toolPage rule). The two
// things the tool-page contract cannot do are linked, not faked: the site.zip download
// streams from the ROS export route (/ros/grow/launch/site.zip — app-mounted, gated by
// the same canLaunch), and each generated page previews on the ROS preview route
// (/ros/grow/launch/preview — raw generated HTML, shell-agnostic, same gate).
import { registerTool } from './registry.js';
import { directOwner } from '../launch/feature-panel.js';
import { config } from '../config.js';
import { launchState, updateLaunch, formBrief } from '../seo/launch-studio.js';
import { brandKit, releaseHost } from '../seo/launch-export.js';
import { saveLaunchSite } from '../sites/launch-draft.js';

const src = () => ({ name: 'RankHub database', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Choose a business first. Launch Studio runs on the selected project.', source: src() });
const forbidden = () => ({ state: 'error', statusCode: 403, message: 'Launch Studio is for the business owner on a workspace with the SEO app enabled.', source: src() });

/** The ROS canLaunch() gate, Classic side: direct owner + seo app. Exported for tests. */
export function canLaunchClassic(ctx) {
  return directOwner(ctx.req?.auth) && !!ctx.req?.apps?.has('seo');
}

const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id });
const actionOf = (ctx) => (ctx.req.method === 'POST' ? String(ctx.req.query?.action || '') : '');

registerTool('grow/launch', async (ctx) => {
  if (!ctx.project) return noProject();
  if (!canLaunchClassic(ctx)) return forbidden();
  const pid = ctx.project.id;
  const crm = !!ctx.req.apps?.has('crm');
  const scope = scopeOf(ctx);
  let error = '';
  let flash = null;
  const action = actionOf(ctx);
  if (action) {
    // Mirror launch-routes.js: site / prepare / attach need the CRM app.
    if (['site', 'prepare', 'attach'].includes(action) && !crm) {
      return { state: 'error', statusCode: 403, message: 'That launch step needs the CRM app enabled.', source: src() };
    }
    const input = { ...(ctx.req.query || {}) };
    try {
      const result = await updateLaunch(scope, { ...input, brief: formBrief(input) }, false, saveLaunchSite);
      // Mirror launch-routes.js: a finished site lands on the CRM sites list.
      if (result.siteId) return { redirect: `/crm/sites?project=${pid}` };
      flash = `Saved version ${result.revision}.`;
    } catch (e) {
      if (!e.crm) throw e;
      error = e.message; // CrmError: re-render the studio with the message, like the ROS page
    }
  }
  const view = await launchState(scope, { ownerWeb: true, crm });
  return {
    state: 'ok',
    view: 'grow-launch',
    source: src(),
    ...(flash ? { flash } : {}),
    extra: {
      view,
      kit: view.brief ? brandKit(view.brief) : null,
      host: releaseHost(view.project.domain),
      mcpUrl: config.appUrl + '/mcp',
      crm,
      error,
      saved: !!flash,
      today: new Date().toISOString().slice(0, 10),
      zipUrl: `/ros/grow/launch/site.zip?project=${pid}`,
    },
  };
}, { cost: 'local' });
