// Reusable AI Agents (n8n 2.40–3.3 parity) & Command Bar Assistant (n8n 3.6 parity)
// Ship Dark: Agent runs stay deterministic / dry-run unless FLOWS_AI_LIVE_ENABLED=1 AND an llmAdapter (src/integrations/claude.js) is injected.

import crypto from 'node:crypto';

function makeAgentSlug(name) {
  const base = String(name || 'agent')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `${base || 'agent'}-${crypto.randomBytes(3).toString('hex')}`;
}

export function createAgentStore({ pool = null, inMemory = false } = {}) {
  if (!pool && !inMemory) {
    const err = new Error('agent_store_requires_mysql_pool_or_explicit_in_memory_flag');
    err.code = 'AGENT_STORE_POOL_REQUIRED';
    throw err;
  }

  if (!pool && inMemory) {
    let seq = 1;
    const agents = new Map();

    return {
      isInMemory: true,

      async listAgents(scope, { includeArchived = false } = {}) {
        return Array.from(agents.values())
          .filter(
            (a) =>
              a.workspace_id === scope.workspaceId &&
              a.project_id === scope.projectId &&
              (includeArchived || a.status !== 'archived')
          )
          .sort((a, b) => b.id - a.id);
      },

      async getAgent(scope, agentId) {
        const a = agents.get(Number(agentId));
        if (!a || a.workspace_id !== scope.workspaceId || a.project_id !== scope.projectId) return null;
        return a;
      },

      async createAgent(scope, data) {
        const id = seq++;
        const now = new Date().toISOString();
        const rec = {
          id,
          workspace_id: scope.workspaceId,
          project_id: scope.projectId,
          name: String(data.name || 'Untitled Agent').slice(0, 180),
          slug: data.slug || makeAgentSlug(data.name),
          description: data.description || null,
          status: 'draft',
          model_hint: String(data.model_hint || 'claude-sonnet').slice(0, 80),
          system_prompt: String(data.system_prompt || 'Triage incoming contractor requests clearly and conservatively.'),
          allowed_tools_json: JSON.stringify(Array.isArray(data.allowed_tools) ? data.allowed_tools : []),
          confidence_threshold: Number.isFinite(Number(data.confidence_threshold)) ? Number(data.confidence_threshold) : 0.8,
          version_num: 1,
          archived_at: null,
          created_by_user_id: scope.userId ?? null,
          updated_by_user_id: scope.userId ?? null,
          created_at: now,
          updated_at: now,
        };
        agents.set(id, rec);
        return rec;
      },

      async setStatus(scope, agentId, status) {
        const a = await this.getAgent(scope, agentId);
        if (!a) return null;
        a.status = status;
        a.archived_at = status === 'archived' ? new Date().toISOString() : null;
        a.updated_at = new Date().toISOString();
        a.updated_by_user_id = scope.userId ?? a.updated_by_user_id;
        return a;
      },
    };
  }

  return {
    isInMemory: false,

    async listAgents(scope, { includeArchived = false } = {}) {
      const [rows] = await pool.query(
        `SELECT * FROM va_flow_agents
         WHERE workspace_id = ? AND project_id = ? ${includeArchived ? '' : "AND status <> 'archived'"}
         ORDER BY id DESC`,
        [scope.workspaceId, scope.projectId]
      );
      return rows;
    },

    async getAgent(scope, agentId) {
      const [rows] = await pool.query(
        `SELECT * FROM va_flow_agents WHERE id = ? AND workspace_id = ? AND project_id = ? LIMIT 1`,
        [Number(agentId), scope.workspaceId, scope.projectId]
      );
      return rows[0] || null;
    },

    async createAgent(scope, data) {
      const slug = data.slug || makeAgentSlug(data.name);
      const [res] = await pool.query(
        `INSERT INTO va_flow_agents
           (workspace_id, project_id, name, slug, description, status, model_hint, system_prompt, allowed_tools_json, confidence_threshold, created_by_user_id, updated_by_user_id)
         VALUES (?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)`,
        [
          scope.workspaceId,
          scope.projectId,
          String(data.name || 'Untitled Agent').slice(0, 180),
          slug,
          data.description || null,
          String(data.model_hint || 'claude-sonnet').slice(0, 80),
          String(data.system_prompt || 'Triage incoming contractor requests clearly and conservatively.'),
          JSON.stringify(Array.isArray(data.allowed_tools) ? data.allowed_tools : []),
          Number.isFinite(Number(data.confidence_threshold)) ? Number(data.confidence_threshold) : 0.8,
          scope.userId ?? null,
          scope.userId ?? null,
        ]
      );
      return this.getAgent(scope, res.insertId);
    },

    async setStatus(scope, agentId, status) {
      await pool.query(
        `UPDATE va_flow_agents
         SET status = ?, archived_at = ?, updated_by_user_id = ?
         WHERE id = ? AND workspace_id = ? AND project_id = ?`,
        [status, status === 'archived' ? new Date() : null, scope.userId ?? null, Number(agentId), scope.workspaceId, scope.projectId]
      );
      return this.getAgent(scope, agentId);
    },
  };
}

export async function runFlowAgent({ agent, input = {}, scope = {}, llmAdapter = null, env = process.env } = {}) {
  const aiLiveEnabled = String(env?.FLOWS_AI_LIVE_ENABLED ?? '0') === '1' && typeof llmAdapter === 'function';
  if (aiLiveEnabled) {
    const resp = await llmAdapter({
      model: agent.model_hint,
      system: agent.system_prompt,
      input,
      scope,
    });
    return {
      mode: 'live_ai',
      agent_id: agent.id,
      agent_name: agent.name,
      decision: resp?.decision || 'review',
      confidence: Number.isFinite(Number(resp?.confidence)) ? Number(resp.confidence) : 0.75,
      summary: resp?.summary || 'Live AI response received.',
      raw: resp,
    };
  }

  // Ship Dark deterministic fallback (zero external API cost)
  const text = JSON.stringify(input || {}).toLowerCase();
  const isUrgent = /leak|emergency|safety|storm|hail|exposed|hazard/.test(text);
  const confidence = isUrgent ? 0.91 : 0.74;
  return {
    mode: 'dark_deterministic',
    agent_id: agent.id,
    agent_name: agent.name,
    decision: isUrgent ? 'escalate_urgent' : 'standard_queue',
    confidence,
    needs_owner_approval: confidence < Number(agent.confidence_threshold || 0.8) || isUrgent,
    summary: isUrgent
      ? `Urgent signal detected by ${agent.name} (dark mode).`
      : `Routine request queued by ${agent.name} (dark mode).`,
  };
}

// n8n 3.6 Command Bar Assistant: maps owner prompt to starter template, matching flows, or a draft flow graph
export function handleAssistantCommand({ prompt = '', workflows = [], templates = [], nodeCatalog = [] } = {}) {
  const q = String(prompt || '').trim();
  const lower = q.toLowerCase();
  if (!q) {
    return { intent: 'empty', message: 'Describe what you want to automate (e.g. "route storm leads to draft estimate").', suggestions: [] };
  }

  const matchedTemplates = templates.filter(
    (t) =>
      lower.includes(t.template_key.replace(/-/g, ' ')) ||
      t.name.toLowerCase().split(/\s+/).some((w) => w.length > 3 && lower.includes(w)) ||
      (lower.includes('roof') && t.template_key.includes('roofing')) ||
      (lower.includes('facility') && t.template_key.includes('facility')) ||
      (lower.includes('invoice') && t.template_key.includes('invoice')) ||
      (lower.includes('webhook') && t.template_key.includes('webhook'))
  );

  const matchedWorkflows = workflows.filter((w) => String(w.name || '').toLowerCase().includes(lower));
  const matchedNodes = nodeCatalog.filter(
    (n) => n.label.toLowerCase().includes(lower) || n.type.toLowerCase().includes(lower)
  );

  const draftGraph = {
    nodes: [
      { id: 't1', name: 'Webhook Trigger', type: lower.includes('daily') || lower.includes('schedule') ? 'trigger.schedule' : 'trigger.webhook', position: [80, 140], parameters: {} },
      { id: 'c1', name: 'Classify Request', type: 'ai.structured_classifier', position: [300, 140], parameters: { categories: ['urgent', 'estimate', 'routine'] } },
      { id: 'g1', name: 'Confidence Gate', type: 'logic.confidence_gate', position: [520, 140], parameters: { min_confidence: 0.85, title: `Approve action for: ${q.slice(0, 60)}` } },
      { id: 'a1', name: 'Upsert Contact', type: 'rankhub.contact_upsert', position: [740, 140], parameters: { full_name: '{{ $json.name }}', phone: '{{ $json.phone }}' } },
    ],
    connections: {
      'Webhook Trigger': { main: [[{ node: 'Classify Request', type: 'main', index: 0 }]] },
      'Classify Request': { main: [[{ node: 'Confidence Gate', type: 'main', index: 0 }]] },
      'Confidence Gate': { main: [[{ node: 'Upsert Contact', type: 'main', index: 0 }]] },
    },
  };

  return {
    intent: matchedTemplates.length ? 'recommend_template' : 'draft_flow',
    message: matchedTemplates.length
      ? `Found ${matchedTemplates.length} matching blueprint(s) and generated a Ship-Dark draft flow.`
      : 'Generated a Ship-Dark draft flow ready to save and test-run.',
    matched_templates: matchedTemplates.map((t) => ({ template_key: t.template_key, name: t.name })),
    matched_workflows: matchedWorkflows.map((w) => ({ id: w.id, name: w.name, status: w.status })),
    matched_nodes: matchedNodes.slice(0, 6),
    draft_workflow: {
      name: q.slice(0, 80),
      trigger_kind: lower.includes('daily') || lower.includes('schedule') ? 'schedule' : 'webhook',
      graph: draftGraph,
    },
  };
}
