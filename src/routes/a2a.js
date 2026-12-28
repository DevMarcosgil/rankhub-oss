/**
 * G-03 (Dec 28, 2026): A2A agent card + delegation surface — the serving
 * layer for the card built by src/a2a.js and the delegation endpoint peer
 * agents call.
 *
 *   GET  /.well-known/agent-card.json   the A2A Agent Card (protocol
 *                                       0.3.0): identity, the /a2a
 *                                       endpoint, both auth schemes and
 *                                       the estimate / dispatch /
 *                                       follow-up skills.
 *   GET  /a2a-agent                     the public status page: what the
 *                                       surface is, the skills, the auth,
 *                                       and the card validator's verdict.
 *                                       Honest states only.
 *   POST /a2a                           the JSON-RPC 2.0 delegation
 *                                       endpoint (authenticated — a
 *                                       scoped rh_ key or an OAuth 2.1
 *                                       token, the same credentials as
 *                                       /mcp):
 *     message/send   accept a delegated task into the caller's workspace
 *                    queue (a2a_tasks, migration 956) in state
 *                    `submitted`, scoped to a project the key may touch
 *                    and one of the card's skills. Acceptance is not
 *                    execution: the workspace's own AI works the task
 *                    under harness/delegate and the owner approves
 *                    sends — see src/a2a.js.
 *     tasks/get      read one task back (A2A Task shape), workspace-
 *                    scoped; unknown id -> -32001 TaskNotFoundError.
 *     tasks/list     the workspace's delegation queue (RankHub
 *                    extension method, named as such in docs/A2A.md).
 *     tasks/cancel   cancel a non-terminal task; a terminal task ->
 *                    -32002 TaskNotCancelableError.
 *     message/stream refused -32004 UnsupportedOperationError — the card
 *                    declares streaming: false, and the surface keeps
 *                    that promise.
 *
 * Flag-gated (A2A, FEATURES_OPT_IN carry only): flag off, the routes are
 * never registered and none of the paths is in the security PUBLIC set —
 * exactly as on main. Parity: the card and endpoint are the single shared
 * machine surface every client (and both shells' users) reach identically,
 * the G-04 pattern; the queue is readable by any authenticated caller.
 */
import crypto from 'node:crypto';
import { config } from '../config.js';
import { q, one } from '../db.js';
import {
  buildAgentCard, validateAgentCard, extractMessageText, resolveSkillId, a2aTaskFromRow,
  A2A_SKILL_IDS, A2A_TERMINAL_STATES,
} from '../a2a.js';

const rpcError = (reply, id, code, message) => reply.send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const rpcResult = (reply, id, result) => reply.send({ jsonrpc: '2.0', id: id ?? null, result });

export default function a2aRoutes(app) {
  if (!config.a2a) return;

  app.get('/.well-known/agent-card.json', async (req, reply) => reply
    .header('Cache-Control', 'public, max-age=3600')
    .send(buildAgentCard(config.appUrl)));

  app.get('/a2a-agent', async (req, reply) => {
    const card = buildAgentCard(config.appUrl);
    const problems = validateAgentCard(card, config.appUrl);
    return reply.view('public/a2a.ejs', {
      title: 'RankHub for peer agents (A2A)',
      card,
      problems,
      member: req.auth?.kind === 'session',
    }, { layout: 'layout-public.ejs' });
  });

  app.post('/a2a', async (req, reply) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const id = body.id ?? null;
    const method = String(body.method || '');
    const params = body.params && typeof body.params === 'object' ? body.params : {};
    // The security gate answers unauthenticated JSON callers with a 401
    // before this runs; this check is the route's own belt — a delegation
    // surface never accepts work it cannot attribute to a workspace.
    if (!req.auth?.workspace?.id) return rpcError(reply, id, -32001, 'authentication_required: delegate with a scoped RankHub API key or an OAuth 2.1 access token (see /.well-known/agent-card.json).');
    const ws = Number(req.auth.workspace.id);

    if (method === 'message/stream') return rpcError(reply, id, -32004, 'UnsupportedOperationError: this agent does not stream (agent card capabilities.streaming is false). Use message/send and poll tasks/get.');

    if (method === 'message/send') {
      const message = params.message && typeof params.message === 'object' ? params.message : null;
      if (!message) return rpcError(reply, id, -32602, 'InvalidParamsError: params.message is required.');
      // Skill: named on the message metadata; the configuration object is
      // the second A2A spelling peers use.
      const skillId = resolveSkillId(message) ?? resolveSkillId(params.configuration || {});
      const namedSkill = message.metadata?.skillId ?? message.metadata?.skill_id ?? message.skillId ?? params.configuration?.skillId ?? null;
      if (namedSkill != null && !skillId) return rpcError(reply, id, -32602, `InvalidParamsError: unknown skill "${String(namedSkill).slice(0, 40)}". This agent accepts: ${A2A_SKILL_IDS.join(', ')}.`);
      if (!skillId) return rpcError(reply, id, -32602, `InvalidParamsError: name the skill in message.metadata.skillId — one of: ${A2A_SKILL_IDS.join(', ')}. The agent does not guess what a delegation means.`);
      const text = extractMessageText(message);
      if (!text) return rpcError(reply, id, -32602, 'InvalidParamsError: the message carries no text part — a delegation needs a brief.');
      const projectRaw = message.metadata?.project ?? message.metadata?.project_id ?? message.metadata?.projectId ?? params.configuration?.project ?? null;
      const projectId = Number(projectRaw) || 0;
      if (!projectId) return rpcError(reply, id, -32602, 'InvalidParamsError: name the project in message.metadata.project — delegated tasks are scoped to one project in the caller\'s workspace.');
      const project = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [projectId, ws]);
      if (!project) return rpcError(reply, id, -32602, 'InvalidParamsError: that project is not in this key\'s workspace — delegated tasks never cross workspace scope.');
      const taskId = `a2a_${crypto.randomBytes(12).toString('hex')}`;
      const contextId = String(message.contextId || params.contextId || taskId).slice(0, 128);
      const storedMessage = {
        role: String(message.role || 'user').slice(0, 20),
        parts: Array.isArray(message.parts) ? message.parts.slice(0, 50) : [],
        messageId: message.messageId ? String(message.messageId).slice(0, 128) : undefined,
        contextId,
        taskId,
      };
      await q(
        'INSERT INTO a2a_tasks (workspace_id, project_id, task_id, context_id, skill_id, state, message_json, created_by_user_id, api_key_id) VALUES (?,?,?,?,?,?,?,?,?)',
        [ws, projectId, taskId, contextId, skillId, 'submitted', JSON.stringify(storedMessage), req.auth.user?.id ?? null, req.auth.apiKeyId ?? null],
      );
      const row = await one('SELECT * FROM a2a_tasks WHERE workspace_id = ? AND task_id = ?', [ws, taskId]);
      return rpcResult(reply, id, a2aTaskFromRow(row));
    }

    if (method === 'tasks/get' || method === 'tasks/cancel') {
      const taskId = String(params.id ?? params.taskId ?? params.task_id ?? '').slice(0, 64);
      if (!taskId) return rpcError(reply, id, -32602, 'InvalidParamsError: params.id (the task id) is required.');
      const row = await one('SELECT * FROM a2a_tasks WHERE workspace_id = ? AND task_id = ?', [ws, taskId]);
      if (!row) return rpcError(reply, id, -32001, 'TaskNotFoundError: no task with that id in this workspace.');
      if (method === 'tasks/get') return rpcResult(reply, id, a2aTaskFromRow(row));
      if (A2A_TERMINAL_STATES.includes(row.state)) return rpcError(reply, id, -32002, `TaskNotCancelableError: task is already ${row.state}.`);
      await q("UPDATE a2a_tasks SET state = 'canceled' WHERE workspace_id = ? AND task_id = ? AND state NOT IN ('completed','canceled','failed','rejected')", [ws, taskId]);
      const updated = await one('SELECT * FROM a2a_tasks WHERE workspace_id = ? AND task_id = ?', [ws, taskId]);
      if (updated.state !== 'canceled') return rpcError(reply, id, -32002, `TaskNotCancelableError: task is already ${updated.state}.`);
      return rpcResult(reply, id, a2aTaskFromRow(updated));
    }

    if (method === 'tasks/list') {
      const limit = Math.min(200, Math.max(1, Number(params.pageSize) || 50));
      const rows = await q('SELECT * FROM a2a_tasks WHERE workspace_id = ? ORDER BY id DESC LIMIT ?', [ws, limit]);
      return rpcResult(reply, id, { tasks: rows.map(a2aTaskFromRow) });
    }

    return rpcError(reply, id, -32601, `MethodNotFoundError: "${method.slice(0, 60)}" is not an A2A method this agent serves. Served: message/send, tasks/get, tasks/cancel, tasks/list.`);
  });
}
