// MariaDB Persistence Store for RankHub Flows (Migration 725: va_flow_*)
// Pool contract:
//   - Production callers MUST pass getPool() from src/db.js.
//   - Never silently falls back to in-memory storage when pool is null unless { inMemory: true } is explicitly passed (unit tests only).

import crypto from 'node:crypto';
import { stampActivationEvent } from '../activation-events.js';

export function hashWebhookToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function computeTokenHint6(token) {
  const t = String(token || '').trim();
  return t.length >= 6 ? t.slice(-6) : null;
}

export function generateWebhookToken() {
  const token = `rhf_${crypto.randomBytes(24).toString('hex')}`;
  return {
    token,
    hash: hashWebhookToken(token),
    hint: computeTokenHint6(token),
  };
}

function makeSlug(name, fallback = 'flow') {
  const base = String(name || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
  return `${base || fallback}-${crypto.randomBytes(3).toString('hex')}`;
}

export function createFlowStore({ pool = null, inMemory = false } = {}) {
  if (!pool && !inMemory) {
    const err = new Error('flow_store_requires_mysql_pool_or_explicit_in_memory_flag');
    err.code = 'FLOW_STORE_POOL_REQUIRED';
    throw err;
  }

  // Explicit opt-in in-memory store for isolated unit tests ONLY
  if (!pool && inMemory) {
    let wfSeq = 1;
    let exSeq = 1;
    let apSeq = 1;
    const workflows = new Map();
    const executions = new Map();
    const approvals = new Map();

    return {
      isInMemory: true,

      async listWorkflows(scope) {
        return Array.from(workflows.values())
          .filter((w) => w.workspace_id === scope.workspaceId && w.project_id === scope.projectId && w.status !== 'archived')
          .sort((a, b) => b.id - a.id);
      },

      async getWorkflow(scope, id) {
        const wf = workflows.get(Number(id));
        if (!wf || wf.workspace_id !== scope.workspaceId || wf.project_id !== scope.projectId) return null;
        return wf;
      },

      async findWorkflowByWebhookToken(token) {
        const hint = computeTokenHint6(token);
        const hash = hashWebhookToken(token);
        if (!hint) return null;
        for (const wf of workflows.values()) {
          if (wf.webhook_token_hint === hint && wf.webhook_token_hash === hash && wf.status === 'active') {
            return wf;
          }
        }
        return null;
      },

      async createWorkflow(scope, data) {
        const id = wfSeq++;
        const now = new Date().toISOString();
        const wh = data.trigger_kind === 'webhook' ? generateWebhookToken() : null;
        const rec = {
          id,
          workspace_id: scope.workspaceId,
          project_id: scope.projectId,
          name: String(data.name || 'Untitled Flow').slice(0, 180),
          slug: data.slug || makeSlug(data.name),
          description: data.description || null,
          status: data.status || 'draft',
          trigger_kind: data.trigger_kind || 'manual',
          trigger_event_key: data.trigger_event_key || null,
          schedule_cron: data.schedule_cron || null,
          webhook_token_hash: wh ? wh.hash : null,
          webhook_token_hint: wh ? wh.hint : null,
          external_live_enabled: 0, // Always ship dark on creation
          version_num: 1,
          graph_json: typeof data.graph === 'string' ? data.graph : JSON.stringify(data.graph || { nodes: [], connections: {} }),
          settings_json: data.settings ? JSON.stringify(data.settings) : null,
          pin_data_json: data.pin_data ? JSON.stringify(data.pin_data) : null,
          created_by_user_id: scope.userId ?? null,
          updated_by_user_id: scope.userId ?? null,
          created_at: now,
          updated_at: now,
        };
        workflows.set(id, rec);
        return { workflow: rec, webhook_token_once: wh ? wh.token : null };
      },

      async updateWorkflow(scope, id, patch) {
        const wf = await this.getWorkflow(scope, id);
        if (!wf) return null;
        if (patch.name !== undefined) wf.name = String(patch.name).slice(0, 180);
        if (patch.description !== undefined) wf.description = patch.description;
        if (patch.status !== undefined) wf.status = patch.status;
        if (patch.trigger_kind !== undefined) wf.trigger_kind = patch.trigger_kind;
        if (patch.trigger_event_key !== undefined) wf.trigger_event_key = patch.trigger_event_key;
        if (patch.schedule_cron !== undefined) wf.schedule_cron = patch.schedule_cron;
        if (patch.graph !== undefined) {
          wf.graph_json = typeof patch.graph === 'string' ? patch.graph : JSON.stringify(patch.graph);
          wf.version_num += 1;
        }
        if (patch.pin_data !== undefined) {
          wf.pin_data_json = patch.pin_data ? JSON.stringify(patch.pin_data) : null;
        }
        wf.updated_by_user_id = scope.userId ?? wf.updated_by_user_id;
        wf.updated_at = new Date().toISOString();
        return wf;
      },

      async archiveWorkflow(scope, id) {
        const wf = await this.getWorkflow(scope, id);
        if (!wf) return false;
        wf.status = 'archived';
        wf.updated_at = new Date().toISOString();
        return true;
      },

      async recordExecution(scope, data) {
        const id = exSeq++;
        const rec = {
          id,
          workspace_id: scope.workspaceId,
          project_id: scope.projectId,
          workflow_id: Number(data.workflow_id),
          workflow_version: Number(data.workflow_version || 1),
          trigger_source: data.trigger_source || 'manual',
          status: data.status || 'succeeded',
          mode: data.mode || 'dry_run',
          triggered_by_user_id: scope.userId ?? null,
          input_json: JSON.stringify(data.input ?? {}),
          run_data_json: JSON.stringify(data.run_data ?? {}),
          summary_json: JSON.stringify(data.summary ?? {}),
          error_node_id: data.error_node_id || null,
          error_message: data.error_message || null,
          duration_ms: Number.isInteger(data.duration_ms) ? data.duration_ms : 0,
          created_at: new Date().toISOString(),
        };
        executions.set(id, rec);
        return rec;
      },

      async listExecutions(scope, workflowId, limit = 25) {
        return Array.from(executions.values())
          .filter((e) => e.workspace_id === scope.workspaceId && e.project_id === scope.projectId && e.workflow_id === Number(workflowId))
          .sort((a, b) => b.id - a.id)
          .slice(0, limit);
      },

      async getExecution(scope, execId) {
        const ex = executions.get(Number(execId));
        if (!ex || ex.workspace_id !== scope.workspaceId || ex.project_id !== scope.projectId) return null;
        return ex;
      },

      async createApproval(scope, data) {
        const id = apSeq++;
        const rec = {
          id,
          workspace_id: scope.workspaceId,
          project_id: scope.projectId,
          workflow_id: Number(data.workflow_id),
          execution_id: Number(data.execution_id),
          node_id: String(data.node_id),
          node_name: String(data.node_name),
          action_kind: String(data.action_kind || 'owner_approval'),
          title: String(data.title || 'Pending Approval').slice(0, 220),
          summary: data.summary ? String(data.summary).slice(0, 500) : null,
          draft_payload_json: JSON.stringify(data.draft_payload ?? {}),
          status: 'pending',
          approved_by_user_id: null,
          decision_note: null,
          decided_at: null,
          created_at: new Date().toISOString(),
        };
        approvals.set(id, rec);
        return rec;
      },

      async listPendingApprovals(scope) {
        return Array.from(approvals.values())
          .filter((a) => a.workspace_id === scope.workspaceId && a.project_id === scope.projectId && a.status === 'pending')
          .sort((a, b) => a.id - b.id);
      },

      async decideApproval(scope, approvalId, decision, note = null) {
        const ap = approvals.get(Number(approvalId));
        if (!ap || ap.workspace_id !== scope.workspaceId || ap.project_id !== scope.projectId) return null;
        if (ap.status !== 'pending') return ap;
        ap.status = decision === 'approve' ? 'approved' : 'rejected';
        ap.approved_by_user_id = scope.userId ?? null;
        ap.decision_note = note ? String(note).slice(0, 500) : null;
        ap.decided_at = new Date().toISOString();
        return ap;
      },
    };
  }

  // Real MariaDB pool implementation
  return {
    isInMemory: false,

    async listWorkflows(scope) {
      const [rows] = await pool.query(
        `SELECT id, workspace_id, project_id, name, slug, description, status, trigger_kind,
                trigger_event_key, schedule_cron, webhook_token_hint, external_live_enabled,
                version_num, graph_json, settings_json, pin_data_json, created_at, updated_at
         FROM va_flow_workflows
         WHERE workspace_id = ? AND project_id = ? AND status <> 'archived'
         ORDER BY id DESC`,
        [scope.workspaceId, scope.projectId]
      );
      return rows;
    },

    async getWorkflow(scope, id) {
      const [rows] = await pool.query(
        `SELECT id, workspace_id, project_id, name, slug, description, status, trigger_kind,
                trigger_event_key, schedule_cron, webhook_token_hint, external_live_enabled,
                version_num, graph_json, settings_json, pin_data_json, created_at, updated_at
         FROM va_flow_workflows
         WHERE id = ? AND workspace_id = ? AND project_id = ?
         LIMIT 1`,
        [Number(id), scope.workspaceId, scope.projectId]
      );
      return rows[0] || null;
    },

    async findWorkflowByWebhookToken(token) {
      const hint = computeTokenHint6(token);
      if (!hint) return null;
      const hash = hashWebhookToken(token);
      const [rows] = await pool.query(
        `SELECT id, workspace_id, project_id, name, slug, status, trigger_kind,
                external_live_enabled, version_num, graph_json, settings_json, pin_data_json
         FROM va_flow_workflows
         WHERE webhook_token_hint = ? AND webhook_token_hash = ? AND status = 'active'
         LIMIT 1`,
        [hint, hash]
      );
      return rows[0] || null;
    },

    async createWorkflow(scope, data) {
      const wh = data.trigger_kind === 'webhook' ? generateWebhookToken() : null;
      const slug = data.slug || makeSlug(data.name);
      const graphJson = typeof data.graph === 'string' ? data.graph : JSON.stringify(data.graph || { nodes: [], connections: {} });
      const settingsJson = data.settings ? JSON.stringify(data.settings) : null;
      const pinDataJson = data.pin_data ? JSON.stringify(data.pin_data) : null;

      const [res] = await pool.query(
        `INSERT INTO va_flow_workflows
          (workspace_id, project_id, name, slug, description, status, trigger_kind,
           trigger_event_key, schedule_cron, webhook_token_hash, webhook_token_hint,
           external_live_enabled, version_num, graph_json, settings_json, pin_data_json,
           created_by_user_id, updated_by_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?, ?)`,
        [
          scope.workspaceId,
          scope.projectId,
          String(data.name || 'Untitled Flow').slice(0, 180),
          slug,
          data.description || null,
          data.status || 'draft',
          data.trigger_kind || 'manual',
          data.trigger_event_key || null,
          data.schedule_cron || null,
          wh ? wh.hash : null,
          wh ? wh.hint : null,
          graphJson,
          settingsJson,
          pinDataJson,
          scope.userId ?? null,
          scope.userId ?? null,
        ]
      );
      const workflow = await this.getWorkflow(scope, res.insertId);
      return { workflow, webhook_token_once: wh ? wh.token : null };
    },

    async updateWorkflow(scope, id, patch) {
      const existing = await this.getWorkflow(scope, id);
      if (!existing) return null;
      const sets = [];
      const params = [];

      if (patch.name !== undefined) {
        sets.push('name = ?');
        params.push(String(patch.name).slice(0, 180));
      }
      if (patch.description !== undefined) {
        sets.push('description = ?');
        params.push(patch.description);
      }
      if (patch.status !== undefined) {
        sets.push('status = ?');
        params.push(patch.status);
      }
      if (patch.trigger_kind !== undefined) {
        sets.push('trigger_kind = ?');
        params.push(patch.trigger_kind);
      }
      if (patch.trigger_event_key !== undefined) {
        sets.push('trigger_event_key = ?');
        params.push(patch.trigger_event_key);
      }
      if (patch.schedule_cron !== undefined) {
        sets.push('schedule_cron = ?');
        params.push(patch.schedule_cron);
      }
      if (patch.graph !== undefined) {
        sets.push('graph_json = ?', 'version_num = version_num + 1');
        params.push(typeof patch.graph === 'string' ? patch.graph : JSON.stringify(patch.graph));
      }
      if (patch.pin_data !== undefined) {
        sets.push('pin_data_json = ?');
        params.push(patch.pin_data ? JSON.stringify(patch.pin_data) : null);
      }
      if (sets.length === 0) return existing;

      sets.push('updated_by_user_id = ?');
      params.push(scope.userId ?? null);
      params.push(Number(id), scope.workspaceId, scope.projectId);

      await pool.query(
        `UPDATE va_flow_workflows SET ${sets.join(', ')} WHERE id = ? AND workspace_id = ? AND project_id = ?`,
        params
      );
      return this.getWorkflow(scope, id);
    },

    async archiveWorkflow(scope, id) {
      const [res] = await pool.query(
        `UPDATE va_flow_workflows SET status = 'archived', updated_by_user_id = ?
         WHERE id = ? AND workspace_id = ? AND project_id = ?`,
        [scope.userId ?? null, Number(id), scope.workspaceId, scope.projectId]
      );
      return (res.affectedRows || 0) > 0;
    },

    async recordExecution(scope, data) {
      const [res] = await pool.query(
        `INSERT INTO va_flow_executions
          (workspace_id, project_id, workflow_id, workflow_version, trigger_source, status, mode,
           triggered_by_user_id, input_json, run_data_json, summary_json, error_node_id, error_message,
           started_at, finished_at, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW(), ?)`,
        [
          scope.workspaceId,
          scope.projectId,
          Number(data.workflow_id),
          Number(data.workflow_version || 1),
          data.trigger_source || 'manual',
          data.status || 'succeeded',
          data.mode || 'dry_run',
          scope.userId ?? null,
          JSON.stringify(data.input ?? {}),
          JSON.stringify(data.run_data ?? {}),
          JSON.stringify(data.summary ?? {}),
          data.error_node_id || null,
          data.error_message || null,
          Number.isInteger(data.duration_ms) ? data.duration_ms : 0,
        ]
      );
      // Phase A activation funnel: the workspace's first recorded run
      // (first occurrence stands; best-effort, never throws).
      await stampActivationEvent(scope.workspaceId, 'first_run');
      return this.getExecution(scope, res.insertId);
    },

    async listExecutions(scope, workflowId, limit = 25) {
      const [rows] = await pool.query(
        `SELECT id, workspace_id, project_id, workflow_id, workflow_version, trigger_source, status, mode,
                error_node_id, error_message, duration_ms, created_at
         FROM va_flow_executions
         WHERE workspace_id = ? AND project_id = ? AND workflow_id = ?
         ORDER BY id DESC
         LIMIT ?`,
        [scope.workspaceId, scope.projectId, Number(workflowId), Number(limit)]
      );
      return rows;
    },

    async getExecution(scope, execId) {
      const [rows] = await pool.query(
        `SELECT * FROM va_flow_executions
         WHERE id = ? AND workspace_id = ? AND project_id = ?
         LIMIT 1`,
        [Number(execId), scope.workspaceId, scope.projectId]
      );
      return rows[0] || null;
    },

    async createApproval(scope, data) {
      const [res] = await pool.query(
        `INSERT INTO va_flow_approvals
          (workspace_id, project_id, workflow_id, execution_id, node_id, node_name, action_kind,
           title, summary, draft_payload_json, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
        [
          scope.workspaceId,
          scope.projectId,
          Number(data.workflow_id),
          Number(data.execution_id),
          String(data.node_id),
          String(data.node_name),
          String(data.action_kind || 'owner_approval'),
          String(data.title || 'Pending Approval').slice(0, 220),
          data.summary ? String(data.summary).slice(0, 500) : null,
          JSON.stringify(data.draft_payload ?? {}),
        ]
      );
      const [rows] = await pool.query(
        `SELECT * FROM va_flow_approvals WHERE id = ? AND workspace_id = ? AND project_id = ? LIMIT 1`,
        [res.insertId, scope.workspaceId, scope.projectId]
      );
      return rows[0];
    },

    async listPendingApprovals(scope) {
      const [rows] = await pool.query(
        `SELECT * FROM va_flow_approvals
         WHERE workspace_id = ? AND project_id = ? AND status = 'pending'
         ORDER BY id ASC`,
        [scope.workspaceId, scope.projectId]
      );
      return rows;
    },

    async decideApproval(scope, approvalId, decision, note = null) {
      const nextStatus = decision === 'approve' ? 'approved' : 'rejected';
      await pool.query(
        `UPDATE va_flow_approvals
         SET status = ?, approved_by_user_id = ?, decision_note = ?, decided_at = NOW()
         WHERE id = ? AND workspace_id = ? AND project_id = ? AND status = 'pending'`,
        [nextStatus, scope.userId ?? null, note ? String(note).slice(0, 500) : null, Number(approvalId), scope.workspaceId, scope.projectId]
      );
      const [rows] = await pool.query(
        `SELECT * FROM va_flow_approvals WHERE id = ? AND workspace_id = ? AND project_id = ? LIMIT 1`,
        [Number(approvalId), scope.workspaceId, scope.projectId]
      );
      return rows[0] || null;
    },
  };
}
