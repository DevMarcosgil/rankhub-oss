import { createBinaryEnvelope, decodeBinaryToUtf8, rowsToCsvString, parseCsvString, rowsToMarkdownTable, verifyBinaryEnvelope } from './binary-data.js';
import crypto from 'node:crypto';
import { summarizeTextDeterministic, extractStructuredDeterministic, scoreTextMatch } from './ai-tools.js';
// RankHub Flows Node Registry (n8n 3.x Parity + Wave 2 AI/CRM/Vault/Confidence-Gate Nodes)
// Law 2 & 3: RankHub spine nodes extend crm_contacts, field_jobs, field_estimates, field_workspace_kv, src/crm/workflows.js, src/vault.js.
// Law 5 (Ship Dark): External & AI live nodes ALWAYS draft/dry-run unless explicitly enabled.
// Law 6 (Data + Action): human_approval & confidence_gate pause execution and queue 1-tap approvals for Today -> Needs Attention.

import { resolveParametersDeep } from './expressions.js';
import { runCodeNode, CODE_NODE_MAX_ITEMS } from './code-node-runner.js';
import { evaluateConfidenceGate } from './crm-bridge.js';
import { runFlowAgent } from './agents.js';
import { evalCondition, evaluateConditionGroup } from './conditions.js';

// Evaluate one already-resolved parameter set as either a full condition
// group (Parity Wave 2.1: params.conditions + params.combinator, the shape
// the n8n importer now preserves) or the legacy single field/operator/value.
function evalParamsCondition(params, defaultOperator) {
  if (Array.isArray(params.conditions) && params.conditions.length > 0) {
    return evaluateConditionGroup(params.conditions, params.combinator, (c) =>
      evalCondition(c.field, c.operator || 'eq', c.value, c.type));
  }
  return evalCondition(params.field, params.operator || defaultOperator, params.value);
}

// ---- Parity Wave 2.2: HTTP vault auth + pagination + binary responses ----
// The flow graph stores only a credential REFERENCE ({ kind, credential_ref })
// — the shape the Wave 1 importer preserves from n8n exports. The secret is
// resolved from the credential vault at run time and injected into the
// adapter-bound request copy only: it never enters the stored graph,
// run_data, or logs. Resolution happens exclusively on the live path; dark
// mode never touches the vault.

function credentialUnresolved(ref) {
  const err = new Error(`credential_unresolved:${ref}`);
  err.code = 'CREDENTIAL_UNRESOLVED';
  return err;
}

function pickCredentialValue(payload, keys) {
  for (const key of keys) {
    if (payload && payload[key] !== undefined && payload[key] !== null && payload[key] !== '') return payload[key];
  }
  return null;
}

async function buildHttpRequest(params, { credentialStore, scope }) {
  const headers = { ...(params.headers && typeof params.headers === 'object' ? params.headers : {}) };
  const query = { ...(params.query && typeof params.query === 'object' ? params.query : {}) };
  const authSpec = params.auth && typeof params.auth === 'object' ? params.auth : null;
  if (authSpec && authSpec.credential_ref) {
    if (!credentialStore || typeof credentialStore.resolveForRuntime !== 'function') {
      throw credentialUnresolved(authSpec.credential_ref);
    }
    const cred = await credentialStore.resolveForRuntime(scope, authSpec.credential_ref);
    if (!cred) throw credentialUnresolved(authSpec.credential_ref);
    const payload = cred.payload || {};
    const kind = String(authSpec.kind || 'header');
    if (kind === 'bearer') {
      const token = pickCredentialValue(payload, ['token', 'access_token', 'api_key', 'apiKey', 'value', 'secret']);
      if (token === null) throw credentialUnresolved(authSpec.credential_ref);
      headers.Authorization = `Bearer ${token}`;
    } else if (kind === 'basic') {
      const username = payload.username ?? payload.user ?? '';
      const password = payload.password ?? null;
      if (password === null) throw credentialUnresolved(authSpec.credential_ref);
      headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
    } else if (kind === 'query') {
      const value = pickCredentialValue(payload, ['value', 'api_key', 'apiKey', 'token', 'access_token', 'secret']);
      if (value === null) throw credentialUnresolved(authSpec.credential_ref);
      query[authSpec.query_param || payload.name || 'api_key'] = value;
    } else {
      const value = pickCredentialValue(payload, ['value', 'api_key', 'apiKey', 'token', 'access_token', 'secret']);
      if (value === null) throw credentialUnresolved(authSpec.credential_ref);
      headers[authSpec.header_name || payload.name || 'X-API-Key'] = value;
    }
  }
  return {
    ...params,
    method: String(params.method || 'GET').toUpperCase(),
    url: params.url || null,
    headers,
    query,
  };
}

async function runHttpWithPagination(request, pagination, adapter) {
  const mode = pagination && typeof pagination === 'object' ? pagination.mode : null;
  if (!mode || mode === 'off') {
    const resp = await adapter(request);
    return { responses: [resp], pages: 1, paginated: false, mode: null };
  }
  const maxPages = Math.min(Math.max(1, Number(pagination.max_pages || 10) || 10), 50);
  const responses = [];
  if (mode === 'page_param') {
    const param = pagination.param || 'page';
    let page = Number(pagination.start || 1) || 1;
    for (let n = 0; n < maxPages; n += 1) {
      const resp = await adapter({ ...request, query: { ...(request.query || {}), [param]: page } });
      responses.push(resp);
      if (!Array.isArray(resp) || resp.length === 0) break;
      if (pagination.page_size && resp.length < Number(pagination.page_size)) break;
      page += 1;
    }
    return { responses, pages: responses.length, paginated: true, mode };
  }
  if (mode === 'next_url') {
    const field = pagination.next_url_field || 'next';
    let url = request.url;
    for (let n = 0; n < maxPages; n += 1) {
      const resp = await adapter({ ...request, url });
      responses.push(resp);
      const next = resp && typeof resp === 'object' && !Array.isArray(resp) ? resp[field] : null;
      if (!next || typeof next !== 'string') break;
      url = next;
    }
    return { responses, pages: responses.length, paginated: true, mode };
  }
  const resp = await adapter(request);
  return { responses: [resp], pages: 1, paginated: false, mode: null };
}

// --- logic.code (sandboxed Code node) item conversion -----------------------
// Engine items carry binary as envelopes ({fileName, mimeType, size, sha256,
// base64}); the sandbox speaks n8n's shape ({key: {data: base64, mimeType,
// fileName}}). Conversion happens host-side in both directions — code inside
// the sandbox never sees an envelope object or any other host-realm value.
function codeNodeItemToSandbox(item) {
  const out = { json: item && typeof item.json === 'object' && item.json !== null ? item.json : {} };
  if (item && item.binary && typeof item.binary === 'object') {
    const binary = {};
    for (const [key, envelope] of Object.entries(item.binary)) {
      if (envelope && typeof envelope.base64 === 'string') {
        binary[key] = {
          data: envelope.base64,
          mimeType: envelope.mimeType || 'application/octet-stream',
          fileName: envelope.fileName || `${key}.bin`,
        };
      }
    }
    if (Object.keys(binary).length) out.binary = binary;
  }
  if (item && item.pairedItem !== undefined) out.pairedItem = item.pairedItem;
  return out;
}

function codeNodeItemFromSandbox(element) {
  if (element === null || element === undefined) return null;
  if (typeof element !== 'object' || Array.isArray(element)) {
    return { json: { value: element } };
  }
  let json;
  let binarySource;
  if (Object.prototype.hasOwnProperty.call(element, 'json')) {
    const rawJson = element.json;
    if (rawJson === null || rawJson === undefined) json = {};
    else if (typeof rawJson === 'object' && !Array.isArray(rawJson)) json = rawJson;
    else json = { value: rawJson };
    binarySource = element.binary;
  } else {
    json = element;
  }
  const item = { json };
  if (binarySource && typeof binarySource === 'object') {
    const binary = {};
    for (const [key, entry] of Object.entries(binarySource)) {
      if (entry && typeof entry.data === 'string') {
        binary[key] = createBinaryEnvelope({
          fileName: entry.fileName || `${key}.bin`,
          mimeType: entry.mimeType || 'application/octet-stream',
          content: Buffer.from(entry.data, 'base64'),
        });
      }
    }
    if (Object.keys(binary).length) item.binary = binary;
  }
  if (element.pairedItem !== undefined) item.pairedItem = element.pairedItem;
  return item;
}

export const NODE_REGISTRY = Object.freeze({
  // ======================== TRIGGERS ========================
  'trigger.manual': {
    type: 'trigger.manual',
    category: 'trigger',
    label: 'Manual Run',
    description: 'Start this flow on tap or via Test Run.',
    outputs: ['main'],
    async execute({ items }) {
      return { outputs: [items.length ? items : [{ json: {} }]] };
    },
  },
  'trigger.webhook': {
    type: 'trigger.webhook',
    category: 'trigger',
    label: 'Inbound Webhook',
    description: 'Receive JSON POSTs on a signed RankHub webhook URL.',
    outputs: ['main'],
    async execute({ items }) {
      return { outputs: [items.length ? items : [{ json: {} }]] };
    },
  },
  'trigger.schedule': {
    type: 'trigger.schedule',
    category: 'trigger',
    label: 'Schedule (Cron)',
    description: 'Run on a durable recurring schedule driven by va_flow_schedules + src/jobs.js.',
    outputs: ['main'],
    async execute({ items, nowIso }) {
      const base = items.length ? items : [{ json: { scheduled_at: nowIso } }];
      return { outputs: [base] };
    },
  },
  'trigger.rankhub_event': {
    type: 'trigger.rankhub_event',
    category: 'trigger',
    label: 'RankHub Event',
    description: 'Fire when a lead, estimate, proposal, job, invoice, or facility issue changes.',
    outputs: ['main'],
    async execute({ items, node }) {
      const eventKey = node.parameters?.event_key || 'custom';
      const out = (items.length ? items : [{ json: {} }]).map((it) => ({
        ...it,
        json: { event_key: eventKey, ...(it.json || {}) },
      }));
      return { outputs: [out] };
    },
  },

  // ======================== LOGIC / TRANSFORM ========================
  'logic.if': {
    type: 'logic.if',
    category: 'logic',
    label: 'IF Condition',
    description: 'Split items into True (branch 0) or False (branch 1).',
    outputs: ['true', 'false'],
    async execute({ items, node, exprBase }) {
      const trueItems = [];
      const falseItems = [];
      items.forEach((item, idx) => {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: item.json, itemIndex: idx });
        const matched = evalParamsCondition(params, 'eq');
        if (matched) trueItems.push(item);
        else falseItems.push(item);
      });
      return { outputs: [trueItems, falseItems] };
    },
  },
  'logic.switch': {
    type: 'logic.switch',
    category: 'logic',
    label: 'Switch Router',
    description: 'Route items to one of N output branches by matching value.',
    outputs: ['branch_0', 'branch_1', 'branch_2', 'fallback'],
    async execute({ items, node, exprBase }) {
      const rules = Array.isArray(node.parameters?.rules) ? node.parameters.rules : [];
      const branchCount = Math.max(rules.length + 1, 2);
      const buckets = Array.from({ length: branchCount }, () => []);
      items.forEach((item, idx) => {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: item.json, itemIndex: idx });
        let matchedIdx = -1;
        for (let r = 0; r < rules.length; r += 1) {
          const rule = rules[r];
          // Wave 2.1: a rule may carry a full condition group (imported from
          // n8n Switch rules); legacy rules keep {value, operator} matching.
          if (Array.isArray(rule.conditions) && rule.conditions.length > 0) {
            const resolvedRule = resolveParametersDeep(rule, { ...exprBase, json: item.json, itemIndex: idx });
            const hit = evaluateConditionGroup(resolvedRule.conditions, resolvedRule.combinator, (c) =>
              evalCondition(c.field, c.operator || 'eq', c.value, c.type));
            if (hit) {
              matchedIdx = r;
              break;
            }
            continue;
          }
          const ruleVal = resolveParametersDeep(rule.value, { ...exprBase, json: item.json, itemIndex: idx });
          if (evalCondition(params.field, rule.operator || 'eq', ruleVal)) {
            matchedIdx = r;
            break;
          }
        }
        if (matchedIdx >= 0) buckets[matchedIdx].push(item);
        else buckets[branchCount - 1].push(item);
      });
      return { outputs: buckets };
    },
  },
  'logic.filter': {
    type: 'logic.filter',
    category: 'logic',
    label: 'Filter Items',
    description: 'Keep only items matching the condition.',
    outputs: ['main'],
    async execute({ items, node, exprBase }) {
      const kept = [];
      items.forEach((item, idx) => {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: item.json, itemIndex: idx });
        if (evalParamsCondition(params, 'exists')) {
          kept.push(item);
        }
      });
      return { outputs: [kept] };
    },
  },
  'logic.set': {
    type: 'logic.set',
    category: 'logic',
    label: 'Edit Fields (Set)',
    description: 'Map, rename, or compute fields using {{ $json.* }} expressions.',
    outputs: ['main'],
    async execute({ items, node, exprBase }) {
      const keepOnlySet = Boolean(node.parameters?.keep_only_set);
      const out = items.map((item, idx) => {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: item.json, itemIndex: idx });
        const fields = params.fields && typeof params.fields === 'object' ? params.fields : {};
        return {
          ...item,
          json: keepOnlySet ? { ...fields } : { ...(item.json || {}), ...fields },
        };
      });
      return { outputs: [out] };
    },
  },
  'logic.merge': {
    type: 'logic.merge',
    category: 'logic',
    label: 'Merge Streams',
    description: 'Combine items from multiple upstream branches. With 2+ inputs the engine joins them (executes once, when every input arrived); modes: append, merge_by_key, combine_by_index, wait, choose_branch.',
    outputs: ['main'],
    async execute({ items, node, inputSets }) {
      const mode = node.parameters?.mode || 'append';
      // Wave 2.3: inputSets carries one item array per incoming edge (engine
      // join barrier), ordered by the connection's input index. Single-input
      // merges fall back to the plain items array — behavior unchanged.
      const sets = Array.isArray(inputSets) && inputSets.length > 0 ? inputSets : [items];
      if (mode === 'combine_by_index') {
        const maxLen = Math.max(0, ...sets.map((s) => s.length));
        const out = [];
        for (let i = 0; i < maxLen; i += 1) {
          let merged = null;
          for (const set of sets) {
            const it = set[i];
            if (!it) continue;
            if (!merged) {
              merged = { ...it, json: { ...(it.json || {}) } };
            } else {
              merged = {
                ...merged,
                json: { ...merged.json, ...(it.json || {}) },
                ...(it.binary ? { binary: { ...(merged.binary || {}), ...it.binary } } : {}),
              };
            }
          }
          if (merged) out.push(merged);
        }
        return { outputs: [out] };
      }
      if (mode === 'wait') {
        // n8n "Wait for all inputs, pass the first input through".
        return { outputs: [sets[0] || []] };
      }
      if (mode === 'choose_branch') {
        const idx = Number.isInteger(node.parameters?.output_input_index) ? node.parameters.output_input_index : 0;
        return { outputs: [sets[idx] || []] };
      }
      const flat = sets.length > 1 ? sets.flat() : items;
      if (mode === 'merge_by_key' && node.parameters?.key) {
        const key = node.parameters.key;
        const byKey = new Map();
        for (const item of flat) {
          const k = item.json?.[key];
          if (k === undefined) continue;
          const prev = byKey.get(k);
          byKey.set(k, prev ? { json: { ...prev.json, ...item.json } } : { json: { ...item.json } });
        }
        return { outputs: [Array.from(byKey.values())] };
      }
      return { outputs: [flat] };
    },
  },
  'logic.wait': {
    type: 'logic.wait',
    category: 'logic',
    label: 'Wait / Delay',
    description: 'Record a scheduled delay timestamp without blocking the worker process.',
    outputs: ['main'],
    async execute({ items, node, nowIso }) {
      // Wave 2.4: an absolute resume_at (n8n Wait "at a specific time" /
      // imported waitForWebhook-style schedules) wins over the relative
      // delay; wait_until mirrors resume_at so downstream schedulers can
      // consume either key. The legacy delay path is byte-identical.
      const resumeAtParam = node.parameters?.resume_at || node.parameters?.resumeAt;
      const parsedResumeAt = resumeAtParam ? Date.parse(resumeAtParam) : NaN;
      if (Number.isFinite(parsedResumeAt)) {
        const resumeAt = new Date(parsedResumeAt).toISOString();
        const delayMinutes = Math.max(0, Math.round((parsedResumeAt - Date.parse(nowIso)) / 60_000));
        const out = items.map((it) => ({
          ...it,
          json: { ...(it.json || {}), wait_delay_minutes: delayMinutes, resume_at: resumeAt, wait_until: resumeAt },
        }));
        return { outputs: [out] };
      }
      const delayMinutes = Number(node.parameters?.delay_minutes || 0);
      const resumeAt = new Date(Date.parse(nowIso) + Math.max(0, delayMinutes) * 60_000).toISOString();
      const out = items.map((it) => ({
        ...it,
        json: { ...(it.json || {}), wait_delay_minutes: delayMinutes, resume_at: resumeAt },
      }));
      return { outputs: [out] };
    },
  },
  'logic.human_approval': {
    type: 'logic.human_approval',
    category: 'logic',
    label: 'Owner 1-Tap Approval',
    description: 'Pause flow and surface a draft in Today -> Needs Attention until approved (RankHub Law 6).',
    outputs: ['approved'],
    async execute({ items, node, exprBase }) {
      const firstJson = items[0]?.json || {};
      const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: firstJson, itemIndex: 0 });
      return {
        pauseForApproval: {
          node_id: node.id,
          node_name: node.name,
          action_kind: params.action_kind || 'owner_approval',
          title: params.title || `Approve ${node.name}`,
          summary: params.summary || 'Pending 1-tap owner approval.',
          draft_payload: {
            parameters: params,
            items: items.map((i) => i.json),
          },
        },
        outputs: [items],
      };
    },
  },
  'logic.confidence_gate': {
    type: 'logic.confidence_gate',
    category: 'logic',
    label: 'Confidence Gate (AutoLoop HITL)',
    description: 'Auto-continues when AI confidence meets threshold and risk is low; pauses for 1-tap owner approval only when uncertain.',
    outputs: ['main'],
    async execute({ items, node, exprBase }) {
      const firstJson = items[0]?.json || {};
      const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: firstJson, itemIndex: 0 });
      const gate = evaluateConfidenceGate({
        item: firstJson,
        minConfidence: params.min_confidence ?? 0.85,
        highRiskKeywords: Array.isArray(params.high_risk_keywords) ? params.high_risk_keywords : undefined,
      });

      const enriched = items.map((it) => ({
        ...it,
        json: { ...(it.json || {}), confidence_gate: gate },
      }));

      if (gate.should_pause_for_approval) {
        return {
          pauseForApproval: {
            node_id: node.id,
            node_name: node.name,
            action_kind: params.action_kind || 'confidence_gate_review',
            title: params.title || `Verify uncertain step: ${node.name}`,
            summary: gate.reason,
            draft_payload: { gate, items: enriched.map((i) => i.json) },
          },
          outputs: [enriched],
        };
      }
      return { outputs: [enriched] };
    },
  },
  'logic.split_out': {
    type: 'logic.split_out',
    category: 'logic',
    label: 'Split Out Array',
    description: 'Explode an array field into individual workflow items (n8n Split Out parity).',
    outputs: ['main'],
    async execute({ items, node }) {
      const field = node.parameters?.field || 'items';
      const out = [];
      for (const item of items) {
        const arr = item.json?.[field];
        if (Array.isArray(arr)) {
          arr.forEach((el, idx) => {
            out.push({
              json: el && typeof el === 'object' ? { ...el, _split_index: idx } : { value: el, _split_index: idx },
            });
          });
        } else {
          out.push(item);
        }
      }
      return { outputs: [out] };
    },
  },
  'logic.aggregate': {
    type: 'logic.aggregate',
    category: 'logic',
    label: 'Aggregate Items',
    description: 'Combine multiple items into a single summary item with optional numeric sum/count.',
    outputs: ['main'],
    async execute({ items, node }) {
      const destField = node.parameters?.destination_field || 'items';
      const sumField = node.parameters?.sum_field || null;
      const summary = {
        [destField]: items.map((i) => i.json),
        count: items.length,
      };
      if (sumField) {
        summary[`${sumField}_sum`] = items.reduce((acc, i) => acc + (Number(i.json?.[sumField]) || 0), 0);
      }
      return { outputs: [[{ json: summary }]] };
    },
  },
  'logic.transform': {
    type: 'logic.transform',
    category: 'logic',
    label: 'Transform / Sort / Limit',
    description: 'Sort items by a field and optionally slice to a max limit (safe zero-eval transform).',
    outputs: ['main'],
    async execute({ items, node }) {
      let out = [...items];
      const sortBy = node.parameters?.sort_by || null;
      const order = String(node.parameters?.order || 'asc').toLowerCase();
      if (sortBy) {
        out.sort((a, b) => {
          const av = a.json?.[sortBy];
          const bv = b.json?.[sortBy];
          if (av === bv) return 0;
          const cmp = av > bv ? 1 : -1;
          return order === 'desc' ? -cmp : cmp;
        });
      }
      const limit = Number(node.parameters?.limit || 0);
      if (Number.isInteger(limit) && limit > 0) {
        out = out.slice(0, limit);
      }
      return { outputs: [out] };
    },
  },
  'logic.code': {
    type: 'logic.code',
    category: 'logic',
    label: 'Code (Sandboxed)',
    description: 'Run JavaScript (n8n Code node) in an isolated sandbox process: incoming items in, items out, hard time/memory/output limits. No filesystem, network, env, or cross-node access — HTTP stays with the gated HTTP node.',
    outputs: ['main'],
    async execute({ items, node, nowIso }) {
      // jsCode is read RAW from parameters on purpose: code is literal text,
      // never expression-resolved (a {{ }} inside code is the author's text,
      // exactly as in n8n). Only mode/timeout are plain values.
      const mode = node.parameters?.mode === 'runOnceForEachItem' ? 'runOnceForEachItem' : 'runOnceForAllItems';
      const jsCode = typeof node.parameters?.jsCode === 'string' ? node.parameters.jsCode : '';
      const timeoutMs = Number(node.parameters?.timeout_ms) || undefined;
      const run = await runCodeNode({
        code: jsCode,
        mode,
        items: (items || []).map(codeNodeItemToSandbox),
        nowIso,
        timeoutMs,
      });
      if (!run.ok) {
        const error = new Error(`code_node_${run.code}: ${run.error}`);
        error.codeNodeLogs = run.logs;
        throw error;
      }
      if (run.items.length > CODE_NODE_MAX_ITEMS) {
        throw new Error(`code_node_output_too_large: The code returned more than ${CODE_NODE_MAX_ITEMS} items.`);
      }
      const out = [];
      for (const element of run.items) {
        let normalized;
        try {
          normalized = codeNodeItemFromSandbox(element);
        } catch (conversionError) {
          throw new Error(`code_node_binary_invalid: ${conversionError.message}`);
        }
        if (normalized) out.push(normalized);
      }
      return { outputs: [out] };
    },
  },
  'logic.execute_workflow': {
    type: 'logic.execute_workflow',
    category: 'logic',
    label: 'Execute Sub-Workflow',
    description: 'Invoke another saved RankHub Flow with recursion depth protection (n8n Execute Workflow parity).',
    outputs: ['main'],
    async execute({ items, node, exprBase, executeSubWorkflow }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const childId = params.workflow_id;
        const subRes = typeof executeSubWorkflow === 'function'
          ? await executeSubWorkflow(childId, items[i].json)
          : { subworkflow_status: 'resolver_not_wired', workflow_id: childId };
        out.push({
          json: {
            ...(items[i].json || {}),
            subworkflow_id: childId,
            subworkflow_status: subRes.status || subRes.subworkflow_status || 'unknown',
            subworkflow_result: subRes,
          },
        });
      }
      return { outputs: [out] };
    },
  },
  'logic.error_trigger': {
    type: 'logic.error_trigger',
    category: 'logic',
    label: 'Error Trigger',
    description: 'Handle failed nodes and format an owner-readable alert draft.',
    outputs: ['main'],
    async execute({ items }) {
      return { outputs: [items] };
    },
  },

  // ======================== AI / STRUCTURED DECISION (n8n 2.40–3.6) ========================
  'ai.structured_classifier': {
    type: 'ai.structured_classifier',
    category: 'ai',
    label: 'AI Structured Classifier (Dark)',
    description: 'Deterministic schema-bound classifier (n8n TypeSafe Jev pattern). Zero paid LLM calls while dark.',
    outputs: ['main'],
    async execute({ items, node, exprBase }) {
      const out = items.map((item, idx) => {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: item.json, itemIndex: idx });
        const categories = Array.isArray(params.categories) && params.categories.length ? params.categories : ['urgent', 'estimate', 'routine'];
        const rawText = String(params.text ?? JSON.stringify(item.json || {})).toLowerCase();
        let selected = categories[categories.length - 1];
        let confidence = 0.72;
        if (/safety|emergency|leak|storm|hail|exposed|hazard/.test(rawText) && categories.includes('urgent')) {
          selected = 'urgent';
          confidence = 0.92;
        } else if (/quote|bid|estimate|price|roof|replace|gutter/.test(rawText) && categories.includes('estimate')) {
          selected = 'estimate';
          confidence = 0.88;
        }
        return {
          json: {
            ...(item.json || {}),
            classification: selected,
            confidence,
            classifier_mode: 'dark_deterministic',
          },
        };
      });
      return { outputs: [out] };
    },
  },
  'ai.agent_run': {
    type: 'ai.agent_run',
    category: 'ai',
    label: 'Run Reusable AI Agent',
    description: 'Invoke a saved va_flow_agents agent (n8n 2.40+ Agents parity). Ships dark unless FLOWS_AI_LIVE_ENABLED=1.',
    outputs: ['main'],
    async execute({ items, node, exprBase, spineAdapters, scope }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const agent = spineAdapters?.getAgent && params.agent_id
          ? await spineAdapters.getAgent(scope, params.agent_id)
          : {
              id: params.agent_id || null,
              name: params.agent_name || 'Inline Flow Agent',
              model_hint: params.model_hint || 'claude-sonnet',
              system_prompt: params.system_prompt || 'Classify and summarize conservatively.',
              confidence_threshold: params.confidence_threshold ?? 0.8,
            };
        const res = await runFlowAgent({
          agent: agent || { id: null, name: 'Fallback Agent', confidence_threshold: 0.8 },
          input: items[i].json,
          scope,
          llmAdapter: spineAdapters?.llmAdapter || null,
        });
        out.push({
          json: {
            ...(items[i].json || {}),
            agent_result: res,
            confidence: res.confidence,
            decision: res.decision,
          },
        });
      }
      return { outputs: [out] };
    },
  },

  // ======================== RANKHUB NATIVE SPINES ========================
  'rankhub.contact_upsert': {
    type: 'rankhub.contact_upsert',
    category: 'rankhub',
    label: 'Upsert Contact (CRM)',
    description: 'Create or update a contact on the shipped crm_contacts spine.',
    outputs: ['main'],
    async execute({ items, node, exprBase, spineAdapters, scope }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const result = spineAdapters?.upsertContact
          ? await spineAdapters.upsertContact(scope, params)
          : {
              spine: 'crm_contacts',
              mode: 'draft_simulated',
              contact_id: null,
              full_name: params.full_name || null,
              phone: params.phone || null,
              email: params.email || null,
              source: params.source || 'flow',
            };
        out.push({ json: { ...(items[i].json || {}), ...result } });
      }
      return { outputs: [out] };
    },
  },
  'rankhub.job_create_or_move': {
    type: 'rankhub.job_create_or_move',
    category: 'rankhub',
    label: 'Create / Move Job',
    description: 'Create a job or move its stage on the shipped field_jobs spine.',
    outputs: ['main'],
    async execute({ items, node, exprBase, spineAdapters, scope }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const result = spineAdapters?.upsertJob
          ? await spineAdapters.upsertJob(scope, params)
          : {
              spine: 'field_jobs',
              mode: 'draft_simulated',
              job_id: params.job_id || null,
              title: params.title || 'Untitled Job',
              stage: params.stage || 'lead',
            };
        out.push({ json: { ...(items[i].json || {}), ...result } });
      }
      return { outputs: [out] };
    },
  },
  'rankhub.estimate_draft': {
    type: 'rankhub.estimate_draft',
    category: 'rankhub',
    label: 'Create Estimate Draft',
    description: 'Create a blank-price estimate draft on field_estimates (never invents unit prices).',
    outputs: ['main'],
    async execute({ items, node, exprBase, spineAdapters, scope }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const safePrice = Number.isInteger(params.unit_price_cents) ? params.unit_price_cents : null;
        const payload = {
          title: params.title || 'Draft Estimate',
          contact_id: params.contact_id ?? null,
          job_id: params.job_id ?? null,
          unit_price_cents: safePrice,
          status: 'draft',
        };
        const result = spineAdapters?.createEstimateDraft
          ? await spineAdapters.createEstimateDraft(scope, payload)
          : { spine: 'field_estimates', mode: 'draft_simulated', ...payload };
        out.push({ json: { ...(items[i].json || {}), ...result } });
      }
      return { outputs: [out] };
    },
  },
  'rankhub.facility_needs_bid_job': {
    type: 'rankhub.facility_needs_bid_job',
    category: 'rankhub',
    label: 'Facility Needs-Bid Job',
    description: 'Enforces the card-only rule: logs extra facility findings as needs_bid for coordinator review.',
    outputs: ['main'],
    async execute({ items, node, exprBase, spineAdapters, scope }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const payload = {
          title: params.title || 'Facility Finding',
          location_note: params.location_note || '',
          stage: 'needs_bid',
          card_only_enforced: true,
        };
        const result = spineAdapters?.createNeedsBidJob
          ? await spineAdapters.createNeedsBidJob(scope, payload)
          : { spine: 'field_jobs', mode: 'draft_simulated', ...payload };
        out.push({ json: { ...(items[i].json || {}), ...result } });
      }
      return { outputs: [out] };
    },
  },
  'rankhub.kv_get_set': {
    type: 'rankhub.kv_get_set',
    category: 'rankhub',
    label: 'Workspace KV Read/Write',
    description: 'Read or write a scoped key on field_workspace_kv.',
    outputs: ['main'],
    async execute({ items, node, exprBase, spineAdapters, scope }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const result = spineAdapters?.kvOp
          ? await spineAdapters.kvOp(scope, params)
          : { spine: 'field_workspace_kv', op: params.op || 'get', key: params.key || null, value: params.value ?? null };
        out.push({ json: { ...(items[i].json || {}), kv_result: result } });
      }
      return { outputs: [out] };
    },
  },
  'rankhub.spine_append': {
    type: 'rankhub.spine_append',
    category: 'rankhub',
    label: 'Spine — Append Event (G-09)',
    description: 'Append one event to the shared event spine (harness_spine_events): the one context voice intake, jobs, dispatch, estimates and invoices all read. Payload may carry a `state` patch that folds into the stream context.',
    outputs: ['main'],
    async execute({ items, node, exprBase, spineAdapters, scope }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const payload = params.payload && typeof params.payload === 'object' ? params.payload : { note: params.note || null };
        const result = spineAdapters?.appendSpineEvent
          ? await spineAdapters.appendSpineEvent(scope, { ...params, payload })
          : { spine: 'harness_spine_events', mode: 'draft_simulated', spine_enabled: false, appended: null };
        out.push({ json: { ...(items[i].json || {}), spine_append: result } });
      }
      return { outputs: [out] };
    },
  },
  'rankhub.spine_context': {
    type: 'rankhub.spine_context',
    category: 'rankhub',
    label: 'Spine — Read Job Context (G-09)',
    description: 'Read the assembled one-context for a job stream from the event spine: folded current state, actors, per-type counts, chain anchor and the events in order — the same context every agent in the pack sees.',
    outputs: ['main'],
    async execute({ items, node, exprBase, spineAdapters, scope }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const result = spineAdapters?.readSpineContext
          ? await spineAdapters.readSpineContext(scope, params)
          : { spine: 'harness_spine_events', mode: 'draft_simulated', spine_enabled: false, context: null };
        out.push({ json: { ...(items[i].json || {}), spine_context: result.context || null, spine_read: result } });
      }
      return { outputs: [out] };
    },
  },
  'rankhub.crm_trigger_workflow': {
    type: 'rankhub.crm_trigger_workflow',
    category: 'rankhub',
    label: 'Trigger CRM Workflow (Bridge)',
    description: 'Bridges into existing RankHub src/crm/workflows.js sequences (workflow-w41..w45).',
    outputs: ['main'],
    async execute({ items, node, exprBase, spineAdapters, scope }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const result = spineAdapters?.triggerCrmWorkflow
          ? await spineAdapters.triggerCrmWorkflow(scope, params)
          : { bridge: 'src/crm/workflows.js', mode: 'draft_simulated', crm_workflow_key: params.crm_workflow_key || 'unspecified', queued: true };
        out.push({ json: { ...(items[i].json || {}), crm_bridge_result: result } });
      }
      return { outputs: [out] };
    },
  },
  'rankhub.vault_credential_resolve': {
    type: 'rankhub.vault_credential_resolve',
    category: 'rankhub',
    label: 'Resolve Sealed Credential (Vault)',
    description: 'Checks sealed credential availability via src/vault.js and returns masked preview only.',
    outputs: ['main'],
    async execute({ items, node, exprBase, spineAdapters, scope }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const result = spineAdapters?.resolveSealedCredential
          ? await spineAdapters.resolveSealedCredential(scope, params)
          : { resolved: false, masked_preview: null, source: 'vault_adapter_not_wired' };
        out.push({ json: { ...(items[i].json || {}), vault_check: result } });
      }
      return { outputs: [out] };
    },
  },

  // ======================== EXTERNAL / SHIP-DARK SEAMS ========================
  'external.http_request': {
    type: 'external.http_request',
    category: 'external',
    label: 'HTTP Request (Dark)',
    description: 'Calls an external REST API via the production adapter (src/flows/external-http.js). Ships dark (dry-run draft only) unless FLOWS_EXTERNAL_LIVE_ENABLED=1 AND this workflow has external_live_enabled on; live-but-unconfigured reports needs_config.',
    outputs: ['main'],
    async execute({ items, node, exprBase, scope, externalLiveEnabled, externalHttpAdapter, credentialStore }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const authSpec = params.auth && typeof params.auth === 'object' ? params.auth : null;
        if (externalLiveEnabled && !externalHttpAdapter) {
          // G-21: live was requested (global flag + this workflow) but no
          // adapter is wired in this process — a clear needs_config state,
          // never a crash and never a silent fake success.
          out.push({
            json: {
              ...(items[i].json || {}),
              external_status: 'needs_config',
              live_call_made: false,
              needs_config_reason: 'external_http_adapter_not_wired: no production adapter in this process (owner step: FLOWS_EXTERNAL_LIVE_ENABLED wiring, see G-21 gate pack)',
              request_preview: {
                method: String(params.method || 'GET').toUpperCase(),
                url: params.url || null,
                ...(authSpec ? { auth: { kind: String(authSpec.kind || 'header'), credential_ref: authSpec.credential_ref || null, injected: false } } : {}),
              },
            },
          });
          continue;
        }
        if (!externalLiveEnabled || !externalHttpAdapter) {
          out.push({
            json: {
              ...(items[i].json || {}),
              external_status: 'dark_dry_run_blocked',
              live_call_made: false,
              request_preview: {
                method: String(params.method || 'GET').toUpperCase(),
                url: params.url || null,
                body: params.body ?? null,
                // Dark mode never resolves the vault; the preview shows the
                // credential REFERENCE only (name, never a value).
                ...(authSpec
                  ? { auth: { kind: String(authSpec.kind || 'header'), credential_ref: authSpec.credential_ref || null, injected: false } }
                  : {}),
              },
            },
          });
          continue;
        }
        let request;
        try {
          request = await buildHttpRequest(params, { credentialStore, scope });
        } catch (err) {
          if (err?.code === 'CREDENTIAL_UNRESOLVED') {
            // G-21: an unconfigured credential is a needs_config state naming
            // the credential REFERENCE only — never a crash, never a call.
            out.push({
              json: {
                ...(items[i].json || {}),
                external_status: 'needs_config',
                live_call_made: false,
                needs_config_reason: `credential_unresolved:${authSpec?.credential_ref || 'unknown'} (owner step: create the sealed credential under this name in Flows → Credentials)`,
                request_preview: { method: String(params.method || 'GET').toUpperCase(), url: params.url || null },
              },
            });
            continue;
          }
          throw err;
        }
        const { responses, pages, paginated, mode } = await runHttpWithPagination(request, params.pagination, externalHttpAdapter);
        const itemJson = { ...(items[i].json || {}), external_status: 'live_executed', live_call_made: true };
        if (params.response_format === 'file') {
          const resp = responses[responses.length - 1];
          const rawBody = resp && typeof resp === 'object' && 'body_base64' in resp
            ? Buffer.from(String(resp.body_base64), 'base64').toString('utf8')
            : resp && typeof resp === 'object' && 'body' in resp
              ? (typeof resp.body === 'string' ? resp.body : JSON.stringify(resp.body))
              : (typeof resp === 'string' ? resp : JSON.stringify(resp ?? ''));
          const envelope = createBinaryEnvelope({
            fileName: params.file_name || 'response.bin',
            mimeType: params.mime_type || 'application/octet-stream',
            content: rawBody,
          });
          itemJson.response_binary = {
            fileName: envelope.fileName,
            mimeType: envelope.mimeType,
            size: envelope.size,
            sha256: envelope.sha256,
          };
          if (paginated) itemJson.pagination = { mode, pages };
          out.push({ json: itemJson, binary: { [params.binary_property || 'data']: envelope } });
          continue;
        }
        if (paginated) {
          itemJson.response = responses.every((r) => Array.isArray(r)) ? responses.flat() : responses;
          itemJson.pagination = { mode, pages };
        } else {
          itemJson.response = responses[0];
        }
        out.push({ json: itemJson });
      }
      return { outputs: [out] };
    },
  },
  'external.email_draft': {
    type: 'external.email_draft',
    category: 'external',
    label: 'Email Draft (Dark)',
    description: 'Builds an email draft for 1-tap owner approval. Never auto-sends while dark.',
    outputs: ['main'],
    async execute({ items, node, exprBase }) {
      const firstJson = items[0]?.json || {};
      const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: firstJson, itemIndex: 0 });
      return {
        pauseForApproval: {
          node_id: node.id,
          node_name: node.name,
          action_kind: 'email_draft',
          title: `Approve email: ${params.subject || '(No subject)'}`,
          summary: `To: ${params.to || 'unspecified'} — ships dark, never auto-sent.`,
          draft_payload: {
            to: params.to || null,
            subject: params.subject || '',
            body: params.body || '',
            live_send_attempted: false,
          },
        },
        outputs: [
          items.map((it) => ({
            ...it,
            json: { ...(it.json || {}), email_draft_status: 'draft_pending_approval', live_send_attempted: false },
          })),
        ],
      };
    },
  },
  'external.sms_draft': {
    type: 'external.sms_draft',
    category: 'external',
    label: 'SMS Draft (Dark)',
    description: 'Builds an SMS draft for 1-tap owner approval. Never auto-sends while dark.',
    outputs: ['main'],
    async execute({ items, node, exprBase }) {
      const firstJson = items[0]?.json || {};
      const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: firstJson, itemIndex: 0 });
      return {
        pauseForApproval: {
          node_id: node.id,
          node_name: node.name,
          action_kind: 'sms_draft',
          title: `Approve SMS to ${params.to || 'contact'}`,
          summary: 'Draft SMS awaiting 1-tap approval — ships dark, never auto-sent.',
          draft_payload: {
            to: params.to || null,
            message: params.message || '',
            live_send_attempted: false,
          },
        },
        outputs: [
          items.map((it) => ({
            ...it,
            json: { ...(it.json || {}), sms_draft_status: 'draft_pending_approval', live_send_attempted: false },
          })),
        ],
      };
    },
  },
  'external.webhook_out': {
    type: 'external.webhook_out',
    category: 'external',
    label: 'Outbound Webhook (Dark)',
    description: 'POSTs payload to an external webhook. Ships dark (dry-run preview only) by default.',
    outputs: ['main'],
    async execute({ items, node, exprBase, externalLiveEnabled, externalHttpAdapter }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        if (externalLiveEnabled && !externalHttpAdapter) {
          // G-21: live requested but no adapter wired — needs_config, no call.
          out.push({
            json: {
              ...(items[i].json || {}),
              webhook_out_status: 'needs_config',
              live_call_made: false,
              needs_config_reason: 'external_http_adapter_not_wired: no production adapter in this process (owner step: FLOWS_EXTERNAL_LIVE_ENABLED wiring, see G-21 gate pack)',
              target_url: params.url || null,
            },
          });
        } else if (!externalLiveEnabled || !externalHttpAdapter) {
          out.push({
            json: {
              ...(items[i].json || {}),
              webhook_out_status: 'dark_dry_run_blocked',
              live_call_made: false,
              target_url: params.url || null,
              payload: params.payload ?? items[i].json,
            },
          });
        } else {
          const resp = await externalHttpAdapter({ method: 'POST', url: params.url, body: params.payload ?? items[i].json });
          out.push({ json: { ...(items[i].json || {}), webhook_out_status: 'live_executed', live_call_made: true, response: resp } });
        }
      }
      return { outputs: [out] };
    },
  },
  'google.sheets': {
    type: 'google.sheets',
    category: 'external',
    label: 'Google Sheets',
    description: 'Read, append, update, or clear rows in a Google Sheet — or create a spreadsheet/sheet. Rides the workspace Google connection (no per-flow secrets; the graph stores only a credential reference). Ships dark: live calls only when external-live is enabled.',
    outputs: ['main'],
    async execute({ items, node, exprBase, scope, externalLiveEnabled, googleSheetsAdapter }) {
      const rawParams = node.parameters || {};
      const firstJson = items[0]?.json || {};
      const baseParams = resolveParametersDeep(rawParams, { ...exprBase, json: firstJson, itemIndex: 0 });
      const operation = String(baseParams.operation || 'read');
      const spreadsheetId = baseParams.spreadsheet_id ? String(baseParams.spreadsheet_id) : null;
      const sheetName = baseParams.sheet_name ? String(baseParams.sheet_name) : 'Sheet1';
      const credentialRef = baseParams.credential_ref ? String(baseParams.credential_ref) : null;
      const valueInputOption = baseParams.value_input_option === 'RAW' ? 'RAW' : 'USER_ENTERED';

      if (!externalLiveEnabled) {
        return {
          outputs: [items.map((it) => ({
            ...it,
            json: {
              ...(it.json || {}),
              google_sheets_status: 'dark_dry_run_blocked',
              live_call_made: false,
              google_sheets_preview: {
                operation,
                spreadsheet_id: spreadsheetId,
                sheet_name: sheetName,
                range: baseParams.range || null,
                credential_ref: credentialRef,
              },
            },
          }))],
        };
      }

      const SUPPORTED = ['read', 'append', 'update', 'append_or_update', 'clear', 'create_spreadsheet', 'create_sheet'];
      if (!SUPPORTED.includes(operation)) {
        throw new Error(`google_sheets_unsupported_operation:${operation}`);
      }
      if (operation !== 'create_spreadsheet' && !spreadsheetId) {
        throw new Error('google_sheets_spreadsheet_id_required');
      }
      if (!googleSheetsAdapter || typeof googleSheetsAdapter.forScope !== 'function') {
        // G-21: unconfigured external dependency = needs_config, not a crash.
        return {
          outputs: [items.map((it) => ({
            ...it,
            json: {
              ...(it.json || {}),
              google_sheets_status: 'needs_config',
              live_call_made: false,
              needs_config_reason: 'google_sheets_adapter_not_wired: the workspace Google connection adapter is not wired in this process',
              google_sheets_preview: { operation, spreadsheet_id: spreadsheetId, sheet_name: sheetName, credential_ref: credentialRef },
            },
          }))],
        };
      }
      const ops = await googleSheetsAdapter.forScope(scope, credentialRef);
      const meta = (extra) => ({
        operation,
        spreadsheet_id: spreadsheetId,
        sheet_name: sheetName,
        credential_ref: credentialRef,
        connection: ops.connection || 'workspace_google',
        ...extra,
      });

      if (operation === 'read') {
        const res = await ops.read({ spreadsheetId, sheetName, range: baseParams.range || null });
        return { outputs: [res.items.map((json) => ({ json }))] };
      }

      if (operation === 'create_spreadsheet') {
        const res = await ops.createSpreadsheet({ title: baseParams.spreadsheet_title || 'Untitled Spreadsheet' });
        return { outputs: [[{ json: { ...firstJson, google_sheets: meta({ spreadsheet_id: res.spreadsheet_id, title: res.title, url: res.url }) } }]] };
      }

      if (operation === 'create_sheet') {
        const res = await ops.createSheet({ spreadsheetId, sheetName });
        return { outputs: [items.map((it) => ({ ...it, json: { ...(it.json || {}), google_sheets: meta({ sheet_id: res.sheet_id, created: true }) } }))] };
      }

      if (operation === 'clear') {
        const res = await ops.clear({
          spreadsheetId,
          sheetName,
          range: baseParams.range || null,
          keepHeader: Boolean(baseParams.keep_header),
        });
        return { outputs: [items.map((it) => ({ ...it, json: { ...(it.json || {}), google_sheets: meta({ cleared_range: res.cleared_range }) } }))] };
      }

      // append / update / append_or_update: per-item payloads (column_map resolved per item),
      // grouped by target sheet so each group is one adapter call set, order preserved.
      const writePayload = (it, idx) => {
        const p = resolveParametersDeep(rawParams, { ...exprBase, json: it.json || {}, itemIndex: idx });
        const map = p.column_map && typeof p.column_map === 'object' && !Array.isArray(p.column_map) ? p.column_map : null;
        if (!map) return { ...(it.json || {}) };
        const mapped = {};
        for (const [header, val] of Object.entries(map)) mapped[header] = val;
        return mapped;
      };
      const groups = new Map();
      items.forEach((it, idx) => {
        const payload = writePayload(it, idx);
        if (!payload || Object.keys(payload).length === 0) return;
        const key = `${spreadsheetId}::${sheetName}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(payload);
      });

      if (operation === 'append') {
        let appended = 0;
        let headers = [];
        for (const payloads of groups.values()) {
          const res = await ops.append({ spreadsheetId, sheetName, items: payloads, valueInputOption });
          appended += res.appended_rows;
          headers = res.headers;
        }
        return { outputs: [items.map((it) => ({ ...it, json: { ...(it.json || {}), google_sheets: meta({ appended_rows: appended, headers }) } }))] };
      }

      const keyColumn = baseParams.key_column ? String(baseParams.key_column) : null;
      if (!keyColumn) throw new Error('google_sheets_key_column_required');
      let updated = 0;
      let appended = 0;
      const unmatchedKeys = [];
      for (const payloads of groups.values()) {
        const res = await ops.update({
          spreadsheetId,
          sheetName,
          keyColumn,
          items: payloads,
          valueInputOption,
          upsert: operation === 'append_or_update',
        });
        updated += res.updated_rows;
        appended += res.appended_rows;
        unmatchedKeys.push(...res.unmatched_keys);
      }
      return {
        outputs: [items.map((it) => ({
          ...it,
          json: {
            ...(it.json || {}),
            google_sheets: meta({ key_column: keyColumn, updated_rows: updated, appended_rows: appended, unmatched_keys: unmatchedKeys }),
          },
        }))],
      };
    },
  },
  'trigger.form': {
    type: 'trigger.form',
    category: 'trigger',
    label: 'Form Trigger',
    description: 'Receives validated submissions from a hosted strict-CSP intake form.',
    outputs: ['main'],
    async execute({ items }) {
      return { outputs: [items] };
    },
  },
  'logic.loop_batches': {
    type: 'logic.loop_batches',
    category: 'logic',
    label: 'Loop Over Items (Batches)',
    description: 'Splits an item stream into numbered batches of batchSize (n8n SplitInBatches parity).',
    outputs: ['main'],
    async execute({ items, node }) {
      const size = Math.max(1, Number(node.parameters?.batchSize || 10));
      const out = [];
      let batchIndex = 0;
      for (let i = 0; i < items.length; i += size) {
        const slice = items.slice(i, i + size).map((it) => it.json);
        out.push({
          json: {
            batch_index: batchIndex,
            batch_size: slice.length,
            total_items: items.length,
            items: slice,
          },
        });
        batchIndex += 1;
      }
      return { outputs: [out] };
    },
  },
  'logic.remove_duplicates': {
    type: 'logic.remove_duplicates',
    category: 'logic',
    label: 'Remove Duplicates',
    description: 'Drops duplicate items by a specified field or full JSON payload.',
    outputs: ['main'],
    async execute({ items, node }) {
      const field = node.parameters?.field || null;
      const seen = new Set();
      const kept = [];
      for (const it of items) {
        const key = field ? JSON.stringify(it.json?.[field] ?? null) : JSON.stringify(it.json ?? {});
        if (!seen.has(key)) {
          seen.add(key);
          kept.push(it);
        }
      }
      return { outputs: [kept] };
    },
  },
  'logic.sort': {
    type: 'logic.sort',
    category: 'logic',
    label: 'Sort',
    description: 'Sorts items ascending or descending by a JSON field.',
    outputs: ['main'],
    async execute({ items, node }) {
      const field = node.parameters?.field || 'id';
      const dir = String(node.parameters?.direction || 'asc').toLowerCase() === 'desc' ? -1 : 1;
      const sorted = [...items].sort((a, b) => {
        const av = a.json?.[field];
        const bv = b.json?.[field];
        if (av === bv) return 0;
        if (av == null) return 1;
        if (bv == null) return -1;
        if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
        return String(av).localeCompare(String(bv)) * dir;
      });
      return { outputs: [sorted] };
    },
  },
  'logic.limit': {
    type: 'logic.limit',
    category: 'logic',
    label: 'Limit',
    description: 'Restricts the item stream to the first or last maxItems entries.',
    outputs: ['main'],
    async execute({ items, node }) {
      const maxItems = Math.max(0, Number(node.parameters?.maxItems ?? 10));
      const keep = String(node.parameters?.keep || 'first').toLowerCase();
      const sliced = keep === 'last' ? items.slice(-maxItems) : items.slice(0, maxItems);
      return { outputs: [sliced] };
    },
  },
  'logic.date_time': {
    type: 'logic.date_time',
    category: 'logic',
    label: 'Date & Time',
    description: 'Adds/subtracts time intervals or formats ISO timestamps deterministically.',
    outputs: ['main'],
    async execute({ items, node, exprBase, nowIso }) {
      const out = items.map((it, idx) => {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: it.json, itemIndex: idx });
        const base = new Date(params.date || nowIso);
        const addDays = Number(params.addDays || 0);
        const addHours = Number(params.addHours || 0);
        const ms = base.getTime() + addDays * 86400000 + addHours * 3600000;
        const resultDate = Number.isFinite(ms) ? new Date(ms) : new Date(nowIso);
        const outField = params.outputField || 'formatted_date';
        return {
          json: {
            ...(it.json || {}),
            [outField]: resultDate.toISOString(),
            epoch_ms: resultDate.getTime(),
          },
        };
      });
      return { outputs: [out] };
    },
  },
  'logic.summarize': {
    type: 'logic.summarize',
    category: 'logic',
    label: 'Summarize',
    description: 'Aggregates numeric fields across items (count, sum, avg, min, max) optionally grouped by a key.',
    outputs: ['main'],
    async execute({ items, node }) {
      const groupBy = node.parameters?.groupBy || null;
      const valueField = node.parameters?.field || null;
      const groups = new Map();
      for (const it of items) {
        const gKey = groupBy ? String(it.json?.[groupBy] ?? 'other') : '__all__';
        if (!groups.has(gKey)) groups.set(gKey, []);
        groups.get(gKey).push(it.json || {});
      }
      const out = [];
      for (const [gKey, rows] of groups.entries()) {
        const nums = valueField
          ? rows.map((r) => Number(r[valueField])).filter((n) => Number.isFinite(n))
          : [];
        const sum = nums.reduce((a, b) => a + b, 0);
        out.push({
          json: {
            ...(groupBy ? { [groupBy]: gKey } : {}),
            count: rows.length,
            ...(valueField ? {
              sum,
              avg: nums.length ? Number((sum / nums.length).toFixed(4)) : 0,
              min: nums.length ? Math.min(...nums) : null,
              max: nums.length ? Math.max(...nums) : null,
            } : {}),
          },
        });
      }
      return { outputs: [out] };
    },
  },
  'logic.crypto': {
    type: 'logic.crypto',
    category: 'logic',
    label: 'Crypto',
    description: 'Computes SHA-256/SHA-512 hashes, HMAC-SHA256 signatures, Base64 encode/decode, or UUID v4.',
    outputs: ['main'],
    async execute({ items, node, exprBase }) {
      const out = items.map((it, idx) => {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: it.json, itemIndex: idx });
        const action = String(params.action || 'sha256').toLowerCase();
        const value = String(params.value ?? '');
        const outField = params.outputField || 'crypto_result';
        let result;
        if (action === 'uuid') result = crypto.randomUUID();
        else if (action === 'sha512') result = crypto.createHash('sha512').update(value).digest('hex');
        else if (action === 'hmac_sha256') result = crypto.createHmac('sha256', String(params.secret || '')).update(value).digest('hex');
        else if (action === 'base64_encode') result = Buffer.from(value, 'utf8').toString('base64');
        else if (action === 'base64_decode') result = Buffer.from(value, 'base64').toString('utf8');
        else result = crypto.createHash('sha256').update(value).digest('hex');
        return { json: { ...(it.json || {}), [outField]: result } };
      });
      return { outputs: [out] };
    },
  },
  'logic.respond_to_webhook': {
    type: 'logic.respond_to_webhook',
    category: 'logic',
    label: 'Respond to Webhook',
    description: 'Sets custom HTTP status, headers, and JSON response body returned to the webhook caller.',
    outputs: ['main'],
    async execute({ items, node, exprBase }) {
      const firstJson = items[0]?.json || {};
      const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: firstJson, itemIndex: 0 });
      const status = Number(params.statusCode || 200);
      const body = params.responseBody !== undefined ? params.responseBody : firstJson;
      const headers = params.headers && typeof params.headers === 'object' ? params.headers : {};
      return {
        webhookResponse: { status, headers, body },
        outputs: [items],
      };
    },
  },
  'data.table_upsert': {
    type: 'data.table_upsert',
    category: 'data',
    label: 'Data Table Upsert',
    description: 'Inserts or updates a row in a scoped RankHub Flows Data Table.',
    outputs: ['main'],
    async execute({ items, node, exprBase, scope, dataTablesStore }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const tableKey = params.table_key || 'default_table';
        const rowKey = params.row_key ?? null;
        const rowData = params.data && typeof params.data === 'object' ? params.data : items[i].json;
        if (dataTablesStore && typeof dataTablesStore.upsertRow === 'function') {
          const saved = await dataTablesStore.upsertRow(scope, tableKey, { row_key: rowKey, data: rowData });
          out.push({ json: { ...(items[i].json || {}), table_upsert: saved } });
        } else {
          out.push({ json: { ...(items[i].json || {}), table_upsert_status: 'store_not_wired', table_key: tableKey } });
        }
      }
      return { outputs: [out] };
    },
  },
  'data.table_query': {
    type: 'data.table_query',
    category: 'data',
    label: 'Data Table Query',
    description: 'Queries matching rows from a scoped RankHub Flows Data Table.',
    outputs: ['main'],
    async execute({ items, node, exprBase, scope, dataTablesStore }) {
      const firstJson = items[0]?.json || {};
      const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: firstJson, itemIndex: 0 });
      const tableKey = params.table_key || 'default_table';
      const where = params.where && typeof params.where === 'object' ? params.where : {};
      const limit = Number(params.limit || 100);
      if (dataTablesStore && typeof dataTablesStore.queryRows === 'function') {
        const rows = await dataTablesStore.queryRows(scope, tableKey, { where, limit });
        return { outputs: [rows.map((r) => ({ json: r }))] };
      }
      return { outputs: [[{ json: { table_query_status: 'store_not_wired', table_key: tableKey, rows: [] } }]] };
    },
  },
  'data.table_delete': {
    type: 'data.table_delete',
    category: 'data',
    label: 'Data Table Delete',
    description: 'Deletes a row by id or row_key from a scoped RankHub Flows Data Table.',
    outputs: ['main'],
    async execute({ items, node, exprBase, scope, dataTablesStore }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        if (dataTablesStore && typeof dataTablesStore.deleteRow === 'function') {
          const res = await dataTablesStore.deleteRow(scope, params.table_key || 'default_table', { id: params.id ?? null, row_key: params.row_key ?? null });
          out.push({ json: { ...(items[i].json || {}), ...res } });
        } else {
          out.push({ json: { ...(items[i].json || {}), deleted: 0, status: 'store_not_wired' } });
        }
      }
      return { outputs: [out] };
    },
  },
  'ai.summarize': {
    type: 'ai.summarize',
    category: 'ai',
    label: 'AI Summarize',
    description: 'Summarizes text deterministically in Ship Dark mode (or via Claude when FLOWS_AI_LIVE_ENABLED=1).',
    outputs: ['main'],
    async execute({ items, node, exprBase, aiLiveEnabled, llmAdapter }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const text = String(params.text ?? items[i].json?.text ?? items[i].json?.body ?? '');
        const summary = aiLiveEnabled && typeof llmAdapter?.summarize === 'function'
          ? await llmAdapter.summarize(text, params)
          : summarizeTextDeterministic(text, params.maxSentences || 3);
        out.push({ json: { ...(items[i].json || {}), summary, ai_mode: aiLiveEnabled ? 'live' : 'ship_dark_deterministic' } });
      }
      return { outputs: [out] };
    },
  },
  'ai.extract_json': {
    type: 'ai.extract_json',
    category: 'ai',
    label: 'AI Information Extractor',
    description: 'Extracts structured JSON fields (email, phone, zip, urgency, key:value) from unstructured text.',
    outputs: ['main'],
    async execute({ items, node, exprBase, aiLiveEnabled, llmAdapter }) {
      const out = [];
      for (let i = 0; i < items.length; i += 1) {
        const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: items[i].json, itemIndex: i });
        const text = String(params.text ?? items[i].json?.text ?? items[i].json?.message ?? '');
        const fields = Array.isArray(params.fields) ? params.fields : ['email', 'phone', 'urgency'];
        const extracted = aiLiveEnabled && typeof llmAdapter?.extractJson === 'function'
          ? await llmAdapter.extractJson(text, fields)
          : extractStructuredDeterministic(text, fields);
        out.push({ json: { ...(items[i].json || {}), extracted, ai_mode: aiLiveEnabled ? 'live' : 'ship_dark_deterministic' } });
      }
      return { outputs: [out] };
    },
  },
  'ai.rag_search': {
    type: 'ai.rag_search',
    category: 'ai',
    label: 'AI Knowledge / RAG Search',
    description: 'Ranks matching rows from a Data Table or inline documents by relevance score.',
    outputs: ['main'],
    async execute({ items, node, exprBase, scope, dataTablesStore }) {
      const firstJson = items[0]?.json || {};
      const params = resolveParametersDeep(node.parameters || {}, { ...exprBase, json: firstJson, itemIndex: 0 });
      const query = String(params.query || firstJson.query || '');
      const topK = Math.max(1, Number(params.topK || 3));
      let docs = Array.isArray(params.documents) ? params.documents : [];
      if (params.table_key && dataTablesStore && typeof dataTablesStore.queryRows === 'function') {
        docs = await dataTablesStore.queryRows(scope, params.table_key, { limit: 500 });
      }
      const ranked = docs
        .map((doc) => ({
          doc,
          score: scoreTextMatch(query, typeof doc === 'string' ? doc : JSON.stringify(doc)),
        }))
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, topK);
      return { outputs: [[{ json: { ...firstJson, rag_query: query, rag_matches: ranked } }]] };
    },
  },

  'logic.wait_webhook': {
    type: 'logic.wait_webhook',
    category: 'logic',
    label: 'Wait for Webhook Resume',
    description: 'Pauses workflow mid-run and issues a signed one-time /webhooks/flows/resume/:token callback URL.',
    outputs: ['main'],
    async execute({ items, node }) {
      const ttlSeconds = Number(node.parameters?.ttlSeconds || 86400);
      return {
        pauseForWebhook: {
          node_id: node.id,
          node_name: node.name,
          ttlSeconds,
        },
        outputs: [items],
      };
    },
  },
  'binary.create_file': {
    type: 'binary.create_file',
    category: 'binary',
    label: 'Create Binary File',
    description: 'Creates a base64 binary attachment (CSV, JSON, Markdown, or text) with SHA-256 digest.',
    outputs: ['main'],
    async execute({ items, node }) {
      const format = String(node.parameters?.format || 'json').toLowerCase();
      const fileName = node.parameters?.fileName || ('export.' + (format === 'markdown' ? 'md' : format));
      const rows = items.map((it) => it.json || {});
      let content;
      let mimeType;
      if (format === 'csv') {
        content = rowsToCsvString(rows);
        mimeType = 'text/csv';
      } else if (format === 'markdown') {
        content = rowsToMarkdownTable(rows);
        mimeType = 'text/markdown';
      } else if (format === 'text') {
        content = rows.map((r) => String(r.text ?? JSON.stringify(r))).join('\n');
        mimeType = 'text/plain';
      } else {
        content = JSON.stringify(rows, null, 2);
        mimeType = 'application/json';
      }
      const envelope = createBinaryEnvelope({ fileName, mimeType, content });
      return {
        outputs: [[{ json: { fileName: envelope.fileName, mimeType: envelope.mimeType, size: envelope.size, sha256: envelope.sha256 }, binary: { data: envelope } }]],
      };
    },
  },
  'binary.extract_text': {
    type: 'binary.extract_text',
    category: 'binary',
    label: 'Extract From Binary File',
    description: 'Parses text, CSV rows, or JSON from an item binary attachment into structured JSON items.',
    outputs: ['main'],
    async execute({ items, node }) {
      const prop = node.parameters?.binaryPropertyName || 'data';
      const parseAs = String(node.parameters?.parseAs || 'auto').toLowerCase();
      const out = [];
      for (const it of items) {
        const env = it.binary?.[prop];
        if (!env) continue;
        const text = decodeBinaryToUtf8(env);
        const mode = parseAs === 'auto'
          ? (env.mimeType?.includes('csv') ? 'csv' : env.mimeType?.includes('json') ? 'json' : 'text')
          : parseAs;
        if (mode === 'csv') {
          for (const row of parseCsvString(text)) out.push({ json: row });
        } else if (mode === 'json') {
          const parsed = JSON.parse(text);
          if (Array.isArray(parsed)) parsed.forEach((p) => out.push({ json: p }));
          else out.push({ json: parsed });
        } else {
          out.push({ json: { ...(it.json || {}), extracted_text: text } });
        }
      }
      return { outputs: [out] };
    },
  },
  'binary.convert_format': {
    type: 'binary.convert_format',
    category: 'binary',
    label: 'Convert Binary Format',
    description: 'Converts a CSV/JSON binary attachment into CSV, JSON, or Markdown table binary.',
    outputs: ['main'],
    async execute({ items, node }) {
      const prop = node.parameters?.binaryPropertyName || 'data';
      const target = String(node.parameters?.targetFormat || 'markdown').toLowerCase();
      const out = [];
      for (const it of items) {
        const env = it.binary?.[prop];
        if (!env) continue;
        const raw = decodeBinaryToUtf8(env);
        const rows = env.mimeType?.includes('csv') ? parseCsvString(raw) : JSON.parse(raw);
        const arr = Array.isArray(rows) ? rows : [rows];
        const content = target === 'csv' ? rowsToCsvString(arr) : target === 'json' ? JSON.stringify(arr, null, 2) : rowsToMarkdownTable(arr);
        const mimeType = target === 'csv' ? 'text/csv' : target === 'json' ? 'application/json' : 'text/markdown';
        const ext = target === 'markdown' ? 'md' : target;
        const nextEnv = createBinaryEnvelope({ fileName: 'converted.' + ext, mimeType, content });
        out.push({ json: { converted_format: target, size: nextEnv.size, sha256: nextEnv.sha256 }, binary: { [prop]: nextEnv } });
      }
      return { outputs: [out] };
    },
  },
  'binary.validate_attachment': {
    type: 'binary.validate_attachment',
    category: 'binary',
    label: 'Validate Binary Attachment',
    description: 'Verifies attachment MIME allowlist, size limit, and SHA-256 integrity checksum.',
    outputs: ['main'],
    async execute({ items, node }) {
      const prop = node.parameters?.binaryPropertyName || 'data';
      const allowedMimeTypes = Array.isArray(node.parameters?.allowedMimeTypes) ? node.parameters.allowedMimeTypes : null;
      const maxBytes = node.parameters?.maxBytes ? Number(node.parameters.maxBytes) : undefined;
      const out = items.map((it) => {
        const env = it.binary?.[prop];
        const verdict = verifyBinaryEnvelope(env, { allowedMimeTypes, maxBytes });
        return { json: { ...(it.json || {}), attachment_validation: verdict }, binary: it.binary };
      });
      return { outputs: [out] };
    },
  },

});

// Visual-builder parameter schemas (2026-12-15): the config-panel field
// definitions for each node type, derived from the keys execute() actually
// reads. kind: text | number | boolean | select | textarea | json. Text and
// textarea values are expression-capable — the engine resolves {{ ... }}
// over parameters at run time (resolveParametersDeep). Parameters a node
// carries that are NOT listed here are never dropped: the builder keeps
// them editable in its Advanced (JSON) section and saves them verbatim.
const OPERATOR_FIELD = {
  key: 'operator', label: 'Operator', kind: 'select',
  options: ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'not_contains', 'starts_with', 'ends_with', 'is_empty', 'is_not_empty', 'is_true', 'is_false', 'after', 'before', 'after_or_eq', 'before_or_eq', 'exists', 'not_exists', 'regex'],
};
export const PARAM_SCHEMAS = Object.freeze({
  'trigger.manual': [],
  'trigger.webhook': [],
  'trigger.schedule': [],
  'trigger.rankhub_event': [
    { key: 'event_key', label: 'Event Key', kind: 'text', placeholder: 'e.g. bid.submitted, job.completed, invoice.paid' },
  ],
  'trigger.form': [],
  'logic.if': [
    { key: 'field', label: 'Field (from item JSON)', kind: 'text', placeholder: 'e.g. amount' },
    OPERATOR_FIELD,
    { key: 'value', label: 'Compare Value', kind: 'text' },
    { key: 'conditions', label: 'Condition Group (JSON array of {field, operator, value, type} — overrides the single condition above)', kind: 'json' },
    { key: 'combinator', label: 'Group Combinator', kind: 'select', options: ['and', 'or'] },
  ],
  'logic.switch': [
    { key: 'field', label: 'Field (from item JSON)', kind: 'text' },
    { key: 'rules', label: 'Rules (JSON array of {value, operator} or {conditions, combinator, output_name})', kind: 'json' },
  ],
  'logic.filter': [
    { key: 'field', label: 'Field (from item JSON)', kind: 'text' },
    OPERATOR_FIELD,
    { key: 'value', label: 'Compare Value', kind: 'text' },
    { key: 'conditions', label: 'Condition Group (JSON array of {field, operator, value, type} — overrides the single condition above)', kind: 'json' },
    { key: 'combinator', label: 'Group Combinator', kind: 'select', options: ['and', 'or'] },
  ],
  'logic.set': [
    { key: 'fields', label: 'Fields to Set (JSON object)', kind: 'json' },
    { key: 'keep_only_set', label: 'Keep Only the Set Fields', kind: 'boolean' },
  ],
  'logic.merge': [
    { key: 'mode', label: 'Mode', kind: 'select', options: ['append', 'merge_by_key', 'combine_by_index', 'wait', 'choose_branch'] },
    { key: 'key', label: 'Merge Key (for merge_by_key)', kind: 'text' },
    { key: 'output_input_index', label: 'Input to Pass Through (choose_branch, 0-based)', kind: 'number' },
  ],
  'logic.wait': [
    { key: 'delay_minutes', label: 'Delay (minutes)', kind: 'number' },
    { key: 'resume_at', label: 'Resume At (ISO date/time — overrides the delay)', kind: 'text', placeholder: '2027-02-01T00:00:00.000Z' },
  ],
  'logic.human_approval': [
    { key: 'title', label: 'Approval Title', kind: 'text' },
    { key: 'summary', label: 'Summary Shown to the Approver', kind: 'textarea' },
    { key: 'action_kind', label: 'Action Kind', kind: 'text', placeholder: 'e.g. send_email_draft' },
  ],
  'logic.confidence_gate': [
    { key: 'min_confidence', label: 'Minimum Confidence (0–1)', kind: 'number', placeholder: '0.85' },
    { key: 'title', label: 'Gate Title', kind: 'text' },
    { key: 'action_kind', label: 'Action Kind', kind: 'text' },
    { key: 'high_risk_keywords', label: 'High-Risk Keywords (JSON array)', kind: 'json' },
  ],
  'logic.split_out': [
    { key: 'field', label: 'Field to Split On', kind: 'text' },
  ],
  'logic.aggregate': [
    { key: 'destination_field', label: 'Destination Field', kind: 'text', placeholder: 'items' },
    { key: 'sum_field', label: 'Field to Sum (optional)', kind: 'text' },
  ],
  'logic.transform': [
    { key: 'sort_by', label: 'Sort By Field', kind: 'text' },
    { key: 'order', label: 'Order', kind: 'select', options: ['asc', 'desc'] },
    { key: 'limit', label: 'Limit (0 = no limit)', kind: 'number' },
  ],
  'logic.code': [
    { key: 'mode', label: 'Mode', kind: 'select', options: ['runOnceForAllItems', 'runOnceForEachItem'] },
    { key: 'jsCode', label: 'JavaScript (sandboxed: items in/out only, no network/filesystem/env)', kind: 'textarea' },
    { key: 'timeout_ms', label: 'Timeout (ms, max 10000)', kind: 'number' },
  ],
  'logic.execute_workflow': [
    { key: 'workflow_id', label: 'Workflow ID to Run', kind: 'text' },
  ],
  'logic.error_trigger': [],
  'logic.loop_batches': [
    { key: 'batchSize', label: 'Batch Size', kind: 'number' },
  ],
  'logic.remove_duplicates': [
    { key: 'field', label: 'Field That Must Be Unique', kind: 'text' },
  ],
  'logic.sort': [
    { key: 'field', label: 'Sort Field', kind: 'text' },
    { key: 'direction', label: 'Direction', kind: 'select', options: ['asc', 'desc'] },
  ],
  'logic.limit': [
    { key: 'maxItems', label: 'Max Items', kind: 'number' },
    { key: 'keep', label: 'Keep', kind: 'select', options: ['first', 'last'] },
  ],
  'logic.date_time': [
    { key: 'date', label: 'Base Date (blank = now)', kind: 'text' },
    { key: 'addDays', label: 'Add Days', kind: 'number' },
    { key: 'addHours', label: 'Add Hours', kind: 'number' },
    { key: 'outputField', label: 'Output Field', kind: 'text', placeholder: 'formatted_date' },
  ],
  'logic.summarize': [
    { key: 'groupBy', label: 'Group By Field', kind: 'text' },
    { key: 'field', label: 'Value Field', kind: 'text' },
  ],
  'logic.crypto': [
    { key: 'action', label: 'Action', kind: 'select', options: ['sha256', 'hmac_sha256', 'md5'] },
    { key: 'value', label: 'Value', kind: 'textarea' },
    { key: 'secret', label: 'Secret (for HMAC)', kind: 'text' },
    { key: 'outputField', label: 'Output Field', kind: 'text', placeholder: 'crypto_result' },
  ],
  'logic.respond_to_webhook': [
    { key: 'statusCode', label: 'HTTP Status Code', kind: 'number', placeholder: '200' },
    { key: 'responseBody', label: 'Response Body', kind: 'textarea' },
    { key: 'headers', label: 'Headers (JSON object)', kind: 'json' },
  ],
  'logic.wait_webhook': [
    { key: 'ttlSeconds', label: 'Wait Timeout (seconds)', kind: 'number', placeholder: '86400' },
  ],
  'ai.structured_classifier': [
    { key: 'text', label: 'Text to Classify (blank = item JSON)', kind: 'textarea' },
    { key: 'categories', label: 'Categories (JSON array)', kind: 'json', placeholder: '["urgent","estimate","routine"]' },
  ],
  'ai.agent_run': [
    { key: 'agent_id', label: 'Agent ID', kind: 'text' },
    { key: 'agent_name', label: 'Agent Name', kind: 'text' },
    { key: 'system_prompt', label: 'System Prompt', kind: 'textarea' },
    { key: 'model_hint', label: 'Model Hint', kind: 'text' },
    { key: 'confidence_threshold', label: 'Confidence Threshold (0–1)', kind: 'number' },
  ],
  'ai.summarize': [
    { key: 'text', label: 'Text to Summarize', kind: 'textarea' },
    { key: 'maxSentences', label: 'Max Sentences', kind: 'number' },
  ],
  'ai.extract_json': [
    { key: 'text', label: 'Text to Extract From', kind: 'textarea' },
    { key: 'fields', label: 'Fields to Extract (JSON array)', kind: 'json' },
  ],
  'ai.rag_search': [
    { key: 'query', label: 'Query', kind: 'text' },
    { key: 'topK', label: 'Top K Results', kind: 'number' },
    { key: 'table_key', label: 'Data Table Key', kind: 'text' },
    { key: 'documents', label: 'Documents (JSON array)', kind: 'json' },
  ],
  'rankhub.contact_upsert': [
    { key: 'full_name', label: 'Full Name', kind: 'text' },
    { key: 'phone', label: 'Phone', kind: 'text' },
    { key: 'email', label: 'Email', kind: 'text' },
    { key: 'source', label: 'Lead Source', kind: 'text' },
  ],
  'rankhub.job_create_or_move': [
    { key: 'title', label: 'Job Title', kind: 'text' },
    { key: 'stage', label: 'Stage', kind: 'text', placeholder: 'e.g. needs_bid, invoiced' },
    { key: 'job_id', label: 'Existing Job ID (to move it)', kind: 'text' },
  ],
  'rankhub.estimate_draft': [
    { key: 'title', label: 'Estimate Title', kind: 'text' },
    { key: 'unit_price_cents', label: 'Unit Price (cents)', kind: 'number' },
    { key: 'contact_id', label: 'Contact ID', kind: 'text' },
    { key: 'job_id', label: 'Job ID', kind: 'text' },
  ],
  'rankhub.facility_needs_bid_job': [
    { key: 'title', label: 'Job Title', kind: 'text' },
    { key: 'location_note', label: 'Location Note', kind: 'textarea' },
  ],
  'rankhub.kv_get_set': [
    { key: 'op', label: 'Operation', kind: 'select', options: ['get', 'set'] },
    { key: 'key', label: 'Key', kind: 'text' },
    { key: 'value', label: 'Value (for set)', kind: 'text' },
  ],
  'rankhub.spine_append': [
    { key: 'job_id', label: 'Job ID (stream job:<id>)', kind: 'text' },
    { key: 'stream_key', label: 'Stream Key (overrides Job ID)', kind: 'text' },
    { key: 'event_type', label: 'Event Type', kind: 'text', placeholder: 'e.g. job.moved, estimate.created, flow.appended' },
    { key: 'note', label: 'Note', kind: 'textarea' },
    { key: 'correlation_id', label: 'Correlation ID', kind: 'text' },
    { key: 'causation_id', label: 'Causation Event ID', kind: 'text' },
  ],
  'rankhub.spine_context': [
    { key: 'job_id', label: 'Job ID (stream job:<id>)', kind: 'text' },
    { key: 'stream_key', label: 'Stream Key (overrides Job ID)', kind: 'text' },
  ],
  'rankhub.crm_trigger_workflow': [
    { key: 'crm_workflow_key', label: 'CRM Workflow Key', kind: 'text' },
  ],
  'rankhub.vault_credential_resolve': [],
  'external.http_request': [
    { key: 'method', label: 'Method', kind: 'select', options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
    { key: 'url', label: 'URL', kind: 'text' },
    { key: 'body', label: 'Body (JSON)', kind: 'json' },
    { key: 'headers', label: 'Headers (JSON object)', kind: 'json' },
    { key: 'query', label: 'Query Params (JSON object)', kind: 'json' },
    { key: 'auth', label: 'Auth (JSON {kind: header|bearer|basic|query, credential_ref, header_name?, query_param?} — reference only, the secret stays in the vault)', kind: 'json' },
    { key: 'pagination', label: 'Pagination (JSON {mode: page_param|next_url, param?, start?, page_size?, next_url_field?, max_pages?})', kind: 'json' },
    { key: 'response_format', label: 'Response Format', kind: 'select', options: ['json', 'file'] },
    { key: 'file_name', label: 'File Name (for file responses)', kind: 'text' },
    { key: 'mime_type', label: 'MIME Type (for file responses)', kind: 'text' },
    { key: 'binary_property', label: 'Binary Property (for file responses)', kind: 'text', placeholder: 'data' },
  ],
  'external.email_draft': [
    { key: 'to', label: 'To', kind: 'text' },
    { key: 'subject', label: 'Subject', kind: 'text' },
    { key: 'body', label: 'Body', kind: 'textarea' },
  ],
  'external.sms_draft': [
    { key: 'to', label: 'To (phone)', kind: 'text' },
    { key: 'message', label: 'Message', kind: 'textarea' },
  ],
  'external.webhook_out': [
    { key: 'url', label: 'URL', kind: 'text' },
    { key: 'payload', label: 'Payload (JSON)', kind: 'json' },
  ],
  'google.sheets': [
    { key: 'operation', label: 'Operation', kind: 'select', options: ['read', 'append', 'update', 'append_or_update', 'clear', 'create_spreadsheet', 'create_sheet'] },
    { key: 'spreadsheet_id', label: 'Spreadsheet ID (from its URL)', kind: 'text' },
    { key: 'spreadsheet_title', label: 'New Spreadsheet Title (create_spreadsheet)', kind: 'text' },
    { key: 'sheet_name', label: 'Sheet (tab) Name', kind: 'text', placeholder: 'Sheet1' },
    { key: 'range', label: 'Range (optional, A1 e.g. A2:F or A1:D50)', kind: 'text' },
    { key: 'key_column', label: 'Key Column (update: header matched against items)', kind: 'text' },
    { key: 'column_map', label: 'Column Map (JSON: header -> expression; blank = item fields)', kind: 'json' },
    { key: 'value_input_option', label: 'Value Input', kind: 'select', options: ['USER_ENTERED', 'RAW'] },
    { key: 'keep_header', label: 'Clear: Keep Header Row', kind: 'boolean' },
    { key: 'credential_ref', label: 'Credential Reference (name only; resolves to the workspace Google connection)', kind: 'text' },
  ],
  'data.table_upsert': [
    { key: 'table_key', label: 'Table Key', kind: 'text' },
    { key: 'row_key', label: 'Row Key', kind: 'text' },
    { key: 'data', label: 'Row Data (JSON object)', kind: 'json' },
  ],
  'data.table_query': [
    { key: 'table_key', label: 'Table Key', kind: 'text' },
    { key: 'where', label: 'Where (JSON object)', kind: 'json' },
    { key: 'limit', label: 'Limit', kind: 'number' },
  ],
  'data.table_delete': [
    { key: 'table_key', label: 'Table Key', kind: 'text' },
    { key: 'row_key', label: 'Row Key', kind: 'text' },
    { key: 'id', label: 'Row ID', kind: 'text' },
  ],
  'binary.create_file': [
    { key: 'format', label: 'Format', kind: 'text', placeholder: 'e.g. csv, json, txt' },
    { key: 'fileName', label: 'File Name', kind: 'text' },
  ],
  'binary.extract_text': [
    { key: 'binaryPropertyName', label: 'Binary Property', kind: 'text', placeholder: 'data' },
    { key: 'parseAs', label: 'Parse As', kind: 'text' },
  ],
  'binary.convert_format': [
    { key: 'binaryPropertyName', label: 'Binary Property', kind: 'text', placeholder: 'data' },
    { key: 'targetFormat', label: 'Target Format', kind: 'text' },
  ],
  'binary.validate_attachment': [
    { key: 'binaryPropertyName', label: 'Binary Property', kind: 'text', placeholder: 'data' },
    { key: 'allowedMimeTypes', label: 'Allowed MIME Types (JSON array)', kind: 'json' },
    { key: 'maxBytes', label: 'Max Bytes', kind: 'number' },
  ],
});

export function listNodeCatalog() {
  return Object.values(NODE_REGISTRY).map((n) => ({
    type: n.type,
    category: n.category,
    label: n.label,
    description: n.description,
    outputs: n.outputs,
    params: PARAM_SCHEMAS[n.type] || [],
  }));
}

export function getNodeDefinition(type) {
  return NODE_REGISTRY[type] || null;
}
