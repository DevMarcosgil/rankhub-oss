import { serverAllowsDelivery } from './workspace-delivery.js';
import { config } from '../config.js';
import { q, one } from '../db.js';
import { txRetry, activity } from '../crm/store.js';
import { PROJECT_FLAGS, ROS_SHELL_FLAG, WORKFLOW_FLAGS, WORKSPACE_FLAGS, WAVE3_DARK_FLAGS, transitionDarkFlag } from './owner-gates.js';

const route = '/settings/feature-switches';
const descriptions = {
  jobber_booking_hub: 'Let customers book visits and use a client portal.',
  quote_followup_drafts: 'Prepare follow-up drafts for open quotes.',
  gbp_ai_drafts: 'Prepare suggested Google Business Profile updates.',
  indexnow_push: 'Tell search engines when a page changes.',
  firecrawl_live: 'Use a paid service to read public webpages.',
  seo_fix_engine_live: 'Publish approved website changes to a connected site.',
};

export function directOwner(auth) {
  return auth?.kind === 'session' && auth.user?.role === 'owner' && !!auth.workspace?.id &&
    !auth.internal && !auth.support && !auth.impersonator;
}

function positiveId(value) {
  if (!['string', 'number'].includes(typeof value) || !/^[1-9]\d*$/.test(String(value))) return null;
  return Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

function serverAllows(flag) {
  if (flag.delivery) return serverAllowsDelivery(flag);
  if (flag === ROS_SHELL_FLAG) return config.rosFullSuite.enabled && config.rosFullSuite.guardedShell;
  return !!flag.setting && config.crm[flag.setting] === true;
}

// Existing server defaults are preserved until a project override is recorded.
// A saved approval never opens an unavailable server capability.
function effective(flag, row) {
  return serverAllows(flag) && (!row || (row.is_enabled === 1 && row.staging_verified === 1));
}

// Resolved from the signed-in workspace on each use. No cross-request cache or mutation of config.
async function workspaceLimits(workspaceId, db) {
  const query = db ? db.all : q;
  const rows = await query('SELECT flag_key FROM launch_workspace_flags WHERE workspace_id=? AND is_enabled=0', [workspaceId]);
  return new Set(rows.map(row => row.flag_key));
}

// The independent workspace veto also protects older views which do not use
// a server switch for their raw data. It never enables a server capability.
export async function workspaceRestrictions(workspaceId) {
  return config.featureTogglePanel ? workspaceLimits(workspaceId) : new Set();
}

export async function workspaceDisabled(workspaceId, key) {
  return (await workspaceRestrictions(workspaceId)).has(key);
}

export async function workspaceDisplay(workspaceId) {
  const disabled = await workspaceRestrictions(workspaceId);
  return Object.fromEntries(WORKSPACE_FLAGS.filter(f => f.setting)
    .map(f => [f.setting, serverAllows(f) && !disabled.has(f.key)]));
}

function rowsFor(workspaceId, projectId) {
  return q('SELECT flag_key, is_enabled, staging_verified FROM launch_dark_flags WHERE workspace_id=? AND project_id=?',
    [workspaceId, projectId]);
}

export async function shellForProject(req) {
  if (!config.featureTogglePanel) return true;
  const wid = req.auth.workspace.id;
  if ((await workspaceLimits(wid)).has(ROS_SHELL_FLAG.key)) return false;
  const requested = positiveId(req.query?.project || req.cookies?.rh_project);
  // Match the library's fallback to the first owned business. Never act on a foreign ID.
  const project = await one('SELECT id FROM projects WHERE workspace_id=? ORDER BY (id=?) DESC, id LIMIT 1',
    [wid, requested || 0]);
  if (!project) return false;
  const row = await one('SELECT is_enabled, staging_verified FROM launch_dark_flags WHERE workspace_id=? AND project_id=? AND flag_key=?',
    [wid, project.id, ROS_SHELL_FLAG.key]);
  return effective(ROS_SHELL_FLAG, row);
}

export async function projectWorkflowControls(scope, existing) {
  const [rows, display] = await Promise.all([rowsFor(scope.workspaceId, scope.projectId), workspaceDisplay(scope.workspaceId)]);
  const controls = { ...existing };
  for (const flag of WORKFLOW_FLAGS) {
    if (!effective(flag, rows.find(r => r.flag_key === flag.key))) delete controls[flag.setting];
  }
  for (const key of ['workflowSwitcher', 'workflowPanelResize', 'workflowShortcuts']) {
    if (!display[key]) delete controls[key];
  }
  return controls;
}

function problem(statusCode, message) {
  return Object.assign(new Error(message), { statusCode, panelError: true });
}

async function change(scope, flag, expected, enabled, workspace) {
  const { workspaceId, projectId, userId } = scope;
  return txRetry(async db => {
    // Take the same lock for business and workspace writes before checking the outer limit.
    await db.get('SELECT id FROM workspaces WHERE id=? FOR UPDATE', [workspaceId]);
    // Serialize creation as well as updates. Competing identical submissions get one audit event.
    const project = await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE', [workspaceId, projectId]);
    if (!project) throw problem(404, 'Business not found.');
    const owner = await db.get("SELECT id FROM users WHERE workspace_id=? AND id=? AND role='owner' AND deactivated_at IS NULL FOR UPDATE",
      [workspaceId, userId]);
    if (!owner) throw problem(403, 'Only a business owner can change feature switches.');
    const disabled = await workspaceLimits(workspaceId, db);
    if (workspace) {
      const before = !disabled.has(flag.key);
      if (!serverAllows(flag) || before !== expected || enabled === before) {
        throw problem(409, 'This switch changed or is unavailable. Reload the page.');
      }
      await db.run(`INSERT INTO launch_workspace_flags (workspace_id, flag_key, is_enabled) VALUES (?,?,?)
        ON DUPLICATE KEY UPDATE is_enabled=VALUES(is_enabled)`, [workspaceId, flag.key, Number(enabled)]);
      const saved = await db.get('SELECT is_enabled FROM launch_workspace_flags WHERE workspace_id=? AND flag_key=? FOR UPDATE',
        [workspaceId, flag.key]);
      if (saved?.is_enabled !== Number(enabled)) throw problem(409, 'Could not verify workspace settings.');
      return activity(db, { ...scope, projectId: 0 }, 'launch.workspace.changed', workspaceId,
        JSON.stringify({ key: flag.key, from: before, to: enabled }));
    }
    if (disabled.has(flag.key)) throw problem(409, 'Off for this workspace. Check the workspace switches first.');
    const params = [workspaceId, projectId, flag.key];
    const read = () => db.get('SELECT id, flag_key, is_enabled, staging_verified, flipped_by_user_id FROM launch_dark_flags WHERE workspace_id=? AND project_id=? AND flag_key=? FOR UPDATE', params);
    const current = await read();
    const before = effective(flag, current);
    if (!serverAllows(flag) || before !== expected || enabled === before) {
      throw problem(409, 'This switch changed or is unavailable. Reload the page.');
    }
    if (enabled && current?.staging_verified !== 1) {
      throw problem(409, 'This feature still needs staging verification.');
    }
    const next = transitionDarkFlag(current || { flag_key: flag.key }, { enable: enabled, userId });
    if (current) {
      await db.run('UPDATE launch_dark_flags SET is_enabled=?, flipped_by_user_id=?, flipped_at=NOW() WHERE workspace_id=? AND project_id=? AND flag_key=?',
        [Number(next.is_enabled), userId, ...params]);
    } else {
      await db.run('INSERT INTO launch_dark_flags (workspace_id, project_id, flag_key, is_enabled, flipped_by_user_id, flipped_at) VALUES (?,?,?,?,?,NOW())',
        [...params, Number(next.is_enabled), userId]);
    }
    const saved = await read();
    if (!saved || effective(flag, saved) !== enabled || saved.is_enabled !== Number(enabled) || saved.flipped_by_user_id !== userId) {
      throw problem(409, 'The new setting could not be verified. Nothing was saved.');
    }
    await activity(db, scope, 'launch.flag.changed', saved.id, JSON.stringify({ key: flag.key, from: before, to: enabled }));
  });
}

export function mountFeaturePanel(app, { requireAuth, projectsFor }) {
  const preHandler = [requireAuth, async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!config.featureTogglePanel) return reply.code(404).send('Not found');
    if (!directOwner(req.auth)) return reply.code(403).send('Only the business owner can use feature switches.');
  }];
  app.get(route, { preHandler }, async (req, reply) => {
    const projects = await projectsFor(req);
    const id = positiveId(req.query.project);
    const project = projects.find(p => p.id === id);
    if (!project) return reply.code(404).send('Choose a business from Settings → Apps.');
    const wid = req.auth.workspace.id;
    const [rows, disabled, changes] = await Promise.all([
      rowsFor(wid, id), workspaceLimits(wid),
      q(`SELECT a.project_id, a.detail, a.created_at, a.actor_id, u.name
         FROM crm_activity a LEFT JOIN users u ON u.id=a.actor_id AND u.workspace_id=a.workspace_id
         WHERE a.workspace_id=? AND ((a.project_id=0 AND a.action='launch.workspace.changed')
         OR (a.project_id=? AND a.action='launch.flag.changed')) ORDER BY a.id DESC LIMIT 25`, [wid, id]),
    ]);
    const history = changes.flatMap(change => {
      let data;
      try { data = JSON.parse(change.detail); } catch { return []; }
      const flag = WORKSPACE_FLAGS.find(f => f.key === data?.key);
      return flag ? [{ ...change, label: flag.label, on: data.to === true }] : [];
    });
    const workspaceSwitches = WORKSPACE_FLAGS.map(flag => ({
      ...flag, on: serverAllows(flag) && !disabled.has(flag.key), verified: true,
      reason: serverAllows(flag) ? null : 'Unavailable on this server',
    }));
    const switches = PROJECT_FLAGS.map(flag => {
      const row = rows.find(r => r.flag_key === flag.key);
      const on = !disabled.has(flag.key) && effective(flag, row);
      const reason = !serverAllows(flag) ? 'Unavailable on this server' : disabled.has(flag.key) ? 'Off for this workspace' :
        !on && row?.staging_verified !== 1 ? 'Waiting for staging' : null;
      return { ...flag, on, reason, verified: row?.staging_verified === 1 };
    });
    const locked = WAVE3_DARK_FLAGS.map(flag => ({ label: flag.label, description: descriptions[flag.key] }));
    return reply.page('settings/feature-switches.ejs', {
      title: 'Feature switches', auth: req.auth, projects, project, switches, workspaceSwitches, history, locked, embed: false,
    });
  });
  // Reject ambiguous project IDs before any shared preHandler coerces them to a different ID.
  const preValidation = async (req, reply) => {
    const id = positiveId(req.body?.project);
    if (!id || (req.query.project != null && positiveId(req.query.project) !== id)) {
      return reply.code(400).send('Invalid business.');
    }
  };
  const save = workspace => async (req, reply) => {
    const body = req.body || {};
    const projectId = positiveId(body.project);
    const flag = (workspace ? WORKSPACE_FLAGS : PROJECT_FLAGS).find(item => item.key === body.key);
    if (!flag || !['0', '1'].includes(body.expected) || !['0', '1'].includes(body.enabled)) {
      return reply.code(400).send('Invalid switch or business.');
    }
    if (flag.delivery && body.enabled === '1' && body.confirm !== '1') {
      return reply.code(400).send('Confirm that pending work can resume.');
    }
    try {
      await change({ workspaceId: req.auth.workspace.id, userId: req.auth.user.id, projectId },
        flag, body.expected === '1', body.enabled === '1', workspace);
    } catch (err) {
      if (!err.panelError) throw err;
      return reply.code(err.statusCode).send(err.message);
    }
    // Always fetch the committed state in a new request. No optimistic success banner.
    return reply.redirect(route + '?project=' + projectId + (workspace ? '#workspace-' + flag.key : ''), 303);
  };
  app.post(route, { preHandler, preValidation }, save(false));
  app.post('/settings/feature-switches/workspace', { preHandler, preValidation }, save(true));
}
