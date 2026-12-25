// src/ros/ros-tasks-plugin.js — Tasks overhaul (2026-12-18, Claude): the ROS Tasks app.
// ROS had no Tasks page (only /ros/follow-ups, which is stale bids). This mounts the same task engine
// Classic uses (src/crm/tasks-extra.js + tasks-w12.js) at /ros/tasks and /ros/tasks/:id, behind
// ROS_FULL_SUITE like every other ROS native page, with policies in ros-request-scope.js.
// GET routes answer ?format=json. POSTs are plain forms (CSRF is handled by the app shell) and
// redirect back to the ROS page they came from.
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { translator } from '../i18n.js';
import * as tk from '../crm/tasks-extra.js';
import * as tw from '../crm/tasks-w12.js';
import { q } from '../db.js';

export function registerRosTasksRoutes(app, { enabled = false, store = null } = {}) {
  if (!enabled) return { mounted: false, routes: [] };
  const routes = [];
  const scopeOf = (req) => ({ workspaceId: req.packScope.workspaceId, projectId: req.packScope.projectId, userId: req.packScope.userId });
  const settingsOf = async (projectId) => {
    if (!projectId || !store?.getSettingsData) return { project: { id: projectId, name: 'RankHub' }, projects: [] };
    try { return (await store.getSettingsData({ projectId })) || { project: { id: projectId, name: 'RankHub' }, projects: [] }; }
    catch { return { project: { id: projectId, name: 'RankHub' }, projects: [] }; }
  };
  const page = async (req, reply, template, locals, jsonPayload, backHref) => {
    if (req.query?.format === 'json') return jsonPayload;
    if (typeof reply.view !== 'function') return jsonPayload;
    const settings = await settingsOf(locals.projectId);
    const shellLocals = buildRosNativeShellLocals(req, settings, { projectId: locals.projectId, backHref, classicHref: '/crm/tasks?project=' + (locals.projectId || '') });
    return reply.view(template, { ...shellLocals, ...locals, tr: translator(req.lang) });
  };
  const wrap = (handler) => async (req, reply) => {
    try { return await handler(req, reply); }
    catch (err) {
      if (err.crm && [400, 403, 404, 409].includes(err.statusCode)) {
        if (req.query?.format === 'json' || req.method === 'GET') return reply.code(err.statusCode).send({ error: err.message });
        return reply.code(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  };
  const filtersOf = (query) => ({
    status: ['open', 'done', 'all'].includes(query.status) ? query.status : 'open',
    assignee_id: query.mine === '1' ? undefined : (query.assignee || ''),
    q: query.q || '',
    due: tk.DUE_BUCKETS.includes(query.due) ? query.due : '',
    priority: query.priority || '',
    type_id: query.type || '',
  });

  app.get('/ros/tasks', wrap(async (req, reply) => {
    const { projectId } = req.packScope;
    const scope = scopeOf(req);
    const query = req.query || {};
    const filters = filtersOf(query);
    if (query.mine === '1') filters.assignee_id = scope.userId;
    const tasks = await tk.listTasksFull(scope, filters);
    const [types, members] = await Promise.all([
      tk.listTaskTypes(scope, { includeArchived: true }).catch(() => []),
      q('SELECT id, name, email FROM users WHERE workspace_id=? ORDER BY id LIMIT 200', [scope.workspaceId]),
    ]);
    const now = Date.now();
    const view = {
      tasks, filters, types, members, me: scope.userId,
      counts: { total: tasks.length, overdue: tasks.filter(t => !t.completed_at && t.due_at && new Date(t.due_at).getTime() < now).length },
      flash: query.saved ? String(query.saved).slice(0, 120) : null,
    };
    return page(req, reply, 'ros/page-tasks.ejs', { projectId, view }, view, '/ros/today?project=' + projectId);
  }));
  routes.push('GET /ros/tasks');

  app.get('/ros/tasks/:id', wrap(async (req, reply) => {
    const { projectId } = req.packScope;
    const scope = scopeOf(req);
    const opened = await tw.openTask(scope, req.params.id, {});
    if (!opened) return reply.code(404).send({ error: 'Task not found' });
    const [types, members, linkOptions] = await Promise.all([
      tk.listTaskTypes(scope, { includeArchived: true }).catch(() => []),
      q('SELECT id, name, email FROM users WHERE workspace_id=? ORDER BY id LIMIT 200', [scope.workspaceId]),
      tk.listTaskLinkOptions(scope, opened.task.contact_id),
    ]);
    const view = { openTask: opened, types, members, linkOptions, priorities: tk.PRIORITIES, freqs: tk.FREQS, me: scope.userId, flash: req.query?.saved ? String(req.query.saved).slice(0, 120) : null };
    return page(req, reply, 'ros/page-task.ejs', { projectId, view }, view, '/ros/tasks?project=' + projectId);
  }));
  routes.push('GET /ros/tasks/:id');

  // One POST endpoint for every task write; `action` names the engine call, exactly like Classic.
  app.post('/ros/tasks', wrap(async (req, reply) => {
    const { projectId } = req.packScope;
    const scope = scopeOf(req);
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const manager = ['owner', 'admin'].includes(req.packScope.role);
    let back = '/ros/tasks?project=' + projectId;
    if (b.action === 'create') { const t = await tw.createTask(scope, b); back = '/ros/tasks/' + t.id + '?project=' + projectId; }
    else if (b.action === 'bulk-tasks') { await tw.bulkTasks(scope, b, { manager }); back = '/ros/tasks?project=' + projectId + '&saved=' + encodeURIComponent('Bulk action done.'); }
    else if (b.action === 'restore-task') { if (!manager) return reply.code(403).send({ error: 'Only an owner or admin can restore a deleted task.' }); await tw.restoreTask(scope, b); }
    else return reply.code(400).send({ error: 'Unknown action' });
    if (req.query?.format === 'json') return { ok: true };
    return reply.redirect(back, 303);
  }));
  routes.push('POST /ros/tasks');

  app.post('/ros/tasks/:id', wrap(async (req, reply) => {
    const { projectId } = req.packScope;
    const scope = scopeOf(req);
    const b = { ...(req.body && typeof req.body === 'object' ? req.body : {}), task_id: req.params.id };
    const manager = ['owner', 'admin'].includes(req.packScope.role);
    const self = '/ros/tasks/' + req.params.id + '?project=' + projectId;
    if (b.action === 'update') await tw.updateTask(scope, b);
    else if (b.action === 'complete') await tk.completeTaskFull(scope, b);
    else if (b.action === 'skip-task') await tk.skipTask(scope, b);
    else if (b.action === 'duplicate') { const c = await tk.duplicateTask(scope, b); return reply.redirect('/ros/tasks/' + c.id + '?project=' + projectId, 303); }
    else if (b.action === 'edit-series') await tw.editSeries(scope, b);
    else if (b.action === 'delete-series') await tw.deleteSeries(scope, b, { manager });
    else if (b.action === 'add-comment') await tw.addComment(scope, b);
    else if (b.action === 'delete-comment') await tw.deleteComment(scope, b, { manager });
    else if (b.action === 'delete-task') { await tw.deleteTaskKeep(scope, b, { manager }); return reply.redirect('/ros/tasks?project=' + projectId, 303); }
    else if (b.action === 'add-subtask') { const t = await tw.createTask(scope, { ...b, parent_task_id: req.params.id, title: b.subtask_title, contact_id: b.contact_id || undefined, internal: b.contact_id ? undefined : '1' }); void t; }
    else return reply.code(400).send({ error: 'Unknown action' });
    if (req.query?.format === 'json') return { ok: true };
    return reply.redirect(self + '&saved=' + encodeURIComponent('Saved.'), 303);
  }));
  routes.push('POST /ros/tasks/:id');

  app.get('/ros/tasks-deleted', wrap(async (req, reply) => {
    const { projectId } = req.packScope;
    const scope = scopeOf(req);
    const deletedTasks = await tw.listDeletedTasks(scope);
    const view = { deletedTasks };
    return page(req, reply, 'ros/page-tasks-deleted.ejs', { projectId, view }, view, '/ros/tasks?project=' + projectId);
  }));
  routes.push('GET /ros/tasks-deleted');

  return { mounted: true, routes };
}
export default registerRosTasksRoutes;
