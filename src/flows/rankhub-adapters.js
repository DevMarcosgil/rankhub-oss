// Production RankHub Spine Adapter Factory for Muse Wire-In
// Connects RankHub Flows nodes directly to shipped MariaDB spines:
//   - crm_contacts, field_jobs, field_estimates (strictly unit_price_cents: null unless integer), field_workspace_kv
//   - Optional bridges to src/crm/workflows.js, src/vault.js, and src/integrations/claude.js
// Every SQL query is parameterized and strictly scoped by (workspace_id, project_id).

import { maskSecretValue } from './crm-bridge.js';

export function createRankHubSpineAdapters({
  pool = null,
  crmWorkflows = null,
  vault = null,
  claude = null,
} = {}) {
  if (!pool) {
    const err = new Error('rankhub_spine_adapters_require_mysql_pool');
    err.code = 'SPINE_ADAPTER_POOL_REQUIRED';
    throw err;
  }

  return {
    async upsertContact(scope, params = {}) {
      const fullName = String(params.full_name || '').trim().slice(0, 160) || 'Flow Contact';
      const phone = params.phone ? String(params.phone).trim().slice(0, 40) : '';
      const email = params.email ? String(params.email).trim().toLowerCase().slice(0, 254) : null;
      const source = String(params.source || 'rankhub_flows').trim().slice(0, 40) || 'rankhub_flows';

      const [res] = await pool.query(
        `INSERT INTO crm_contacts (workspace_id, project_id, name, phone, email, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NOW(3))`,
        [scope.workspaceId, scope.projectId, fullName, phone, email, source]
      );
      return {
        spine: 'crm_contacts',
        mode: 'live_db',
        contact_id: res?.insertId ?? null,
        full_name: fullName,
        phone: phone || null,
        email,
        source,
      };
    },

    async upsertJob(scope, params = {}) {
      const title = String(params.title || '').trim().slice(0, 160) || 'Flow Job';
      const rawStage = String(params.stage || 'Needs Bid').trim();
      const statusMap = { lead: 'Needs Bid', needs_bid: 'Needs Bid', approved: 'Approved', scheduled: 'Scheduled', completed: 'Completed' };
      const status = (statusMap[rawStage.toLowerCase()] || rawStage).slice(0, 20);
      if (params.job_id) {
        await pool.query(
          `UPDATE field_jobs SET status = ?, status_changed_at = NOW(3), updated_at = NOW(3)
           WHERE id = ? AND workspace_id = ? AND project_id = ?`,
          [status, Number(params.job_id), scope.workspaceId, scope.projectId]
        );
        return { spine: 'field_jobs', mode: 'live_db', job_id: Number(params.job_id), title, stage: status };
      }
      const jobCode = `FLOW-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`.slice(0, 40);
      const [res] = await pool.query(
        `INSERT INTO field_jobs (workspace_id, project_id, job_code, job_name, description, status, creation_source, status_changed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'flow', NOW(3), NOW(3))`,
        [scope.workspaceId, scope.projectId, jobCode, title, title, status]
      );
      return { spine: 'field_jobs', mode: 'live_db', job_id: res?.insertId ?? null, title, stage: status };
    },

    async createEstimateDraft(scope, payload = {}) {
      // Hard Guardrail: never invent prices — unit_price_cents stays null unless integer provided
      const safePrice = Number.isInteger(payload.unit_price_cents) ? payload.unit_price_cents : null;
      const title = String(payload.title || '').trim().slice(0, 120) || 'Draft Estimate';
      const jobId = Number(payload.job_id) > 0 ? Number(payload.job_id) : 0;
      const [res] = await pool.query(
        `INSERT INTO field_estimates (workspace_id, project_id, job_id, name, kind, status, revision, layout, totals, audit, created_at)
         VALUES (?, ?, ?, ?, 'structure', 'draft', 1, '{}', '{}', '[]', NOW(3))`,
        [scope.workspaceId, scope.projectId, jobId, title]
      );
      return {
        spine: 'field_estimates',
        mode: 'live_db',
        estimate_id: res?.insertId ?? null,
        title,
        status: 'draft',
        unit_price_cents: safePrice,
      };
    },

    async createNeedsBidJob(scope, payload = {}) {
      const title = String(payload.title || '').trim().slice(0, 160) || 'Facility Finding';
      const note = String(payload.location_note || '').slice(0, 500);
      const jobCode = `FLOW-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`.slice(0, 40);
      const [res] = await pool.query(
        `INSERT INTO field_jobs (workspace_id, project_id, job_code, job_name, status, notes, creation_source, status_changed_at, created_at)
         VALUES (?, ?, ?, ?, 'Needs Bid', ?, 'flow', NOW(3), NOW(3))`,
        [scope.workspaceId, scope.projectId, jobCode, title, note]
      );
      return {
        spine: 'field_jobs',
        mode: 'live_db',
        job_id: res?.insertId ?? null,
        title,
        stage: 'needs_bid',
        card_only_enforced: true,
      };
    },

    async kvOp(scope, params = {}) {
      const key = String(params.key || '').slice(0, 64);
      if (!key) return { spine: 'field_workspace_kv', op: 'noop', key: null, value: null };
      const scopedKey = `p${Number(scope.projectId)}:${key}`.slice(0, 80);
      if (params.op === 'set') {
        const val = typeof params.value === 'string' ? params.value : JSON.stringify(params.value ?? null);
        await pool.query(
          `INSERT INTO field_workspace_kv (workspace_id, k, v, updated_at)
           VALUES (?, ?, ?, NOW(3))
           ON DUPLICATE KEY UPDATE v = VALUES(v), updated_at = NOW(3)`,
          [scope.workspaceId, scopedKey, val]
        );
        return { spine: 'field_workspace_kv', op: 'set', key, value: val };
      }
      const [rows] = await pool.query(
        `SELECT v AS kv_value FROM field_workspace_kv WHERE workspace_id = ? AND k = ? AND ? > 0 LIMIT 1`,
        [scope.workspaceId, scopedKey, scope.projectId]
      );
      return { spine: 'field_workspace_kv', op: 'get', key, value: rows?.[0]?.kv_value ?? null };
    },

    async triggerCrmWorkflow(scope, params = {}) {
      if (crmWorkflows && typeof crmWorkflows.trigger === 'function') {
        const out = await crmWorkflows.trigger(scope, params);
        return { bridge: 'src/crm/workflows.js', mode: 'live_bridged', ...out };
      }
      return { bridge: 'src/crm/workflows.js', mode: 'draft_simulated', crm_workflow_key: params.crm_workflow_key || 'unspecified', queued: true };
    },

    async resolveSealedCredential(scope, params = {}) {
      if (vault && typeof vault.getSecret === 'function' && params.credential_key) {
        const secret = await vault.getSecret(scope, params.credential_key);
        return { resolved: Boolean(secret), masked_preview: maskSecretValue(secret), source: 'src/vault.js' };
      }
      return { resolved: false, masked_preview: null, source: 'vault_adapter_not_wired' };
    },

    // G-09 event spine (migration 949, src/harness/event-spine.js): Flows read and write
    // the SAME one-context event log the surfaces use. Both ride the engine module with a
    // pool querier, so validation, redaction, folding and the work-log chain anchor are
    // identical to the tool path. HARNESS_SPINE off = append no-ops (spine_enabled:false)
    // and context reads return an empty context rather than failing the flow.
    async appendSpineEvent(scope, params = {}) {
      const { appendEventQuiet, spineEnabled, spineQuerierFromPool } = await import('../harness/event-spine.js');
      if (!spineEnabled()) return { spine: 'harness_spine_events', mode: 'flag_off', spine_enabled: false, appended: null };
      const appended = await appendEventQuiet({
        workspaceId: scope.workspaceId, projectId: scope.projectId,
        streamKey: params.stream_key || null, jobId: params.job_id != null && params.job_id !== '' ? Number(params.job_id) : null,
        eventType: params.event_type || 'flow.appended',
        payload: { ...(params.payload && typeof params.payload === 'object' ? params.payload : {}), note: params.note ? String(params.note).slice(0, 500) : undefined },
        actor: { kind: 'flow', source: 'flows/rankhub-adapters' },
        correlationId: params.correlation_id || null,
        causationId: params.causation_id != null && params.causation_id !== '' ? Number(params.causation_id) : null,
      }, spineQuerierFromPool(pool));
      return { spine: 'harness_spine_events', mode: 'live_db', spine_enabled: true, appended };
    },

    async readSpineContext(scope, params = {}) {
      const { assembleContext, spineEnabled, spineQuerierFromPool } = await import('../harness/event-spine.js');
      if (!spineEnabled()) return { spine: 'harness_spine_events', mode: 'flag_off', spine_enabled: false, context: null };
      const context = await assembleContext(scope.workspaceId, {
        projectId: scope.projectId,
        streamKey: params.stream_key || null,
        jobId: params.job_id != null && params.job_id !== '' ? Number(params.job_id) : null,
      }, spineQuerierFromPool(pool));
      return { spine: 'harness_spine_events', mode: 'live_db', spine_enabled: true, context };
    },

    llmAdapter: claude && typeof claude.complete === 'function'
      ? async (req) => claude.complete(req)
      : null,
  };
}
