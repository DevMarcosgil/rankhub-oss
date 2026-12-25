// Static Workflow Graph Linter & Production Safety Analyzer for RankHub Flows
// Catches missing triggers, duplicate names, dangling edges, orphan nodes, cycles,
// unknown node types, and RankHub hard guardrail violations (e.g. non-null estimate prices) BEFORE publish.

import { getNodeDefinition } from './node-registry.js';

export function lintWorkflowGraph(graph, { customNodeTypes = [] } = {}) {
  const errors = [];
  const warnings = [];
  const parsed = typeof graph === 'string' ? JSON.parse(graph) : (graph || { nodes: [], connections: {} });
  const nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
  const connections = parsed.connections && typeof parsed.connections === 'object' ? parsed.connections : {};
  const customSet = new Set(customNodeTypes);

  if (nodes.length === 0) {
    errors.push({ code: 'empty_workflow', message: 'Workflow has zero nodes.' });
    return { ok: false, errors, warnings, stats: { node_count: 0, edge_count: 0 } };
  }

  const seenNames = new Set();
  const triggers = [];
  for (const node of nodes) {
    const name = String(node.name || '');
    if (!name) errors.push({ code: 'missing_node_name', node_id: node.id, message: 'Node is missing a name.' });
    if (seenNames.has(name)) {
      errors.push({ code: 'duplicate_node_name', node: name, message: `Duplicate node name "${name}".` });
    }
    seenNames.add(name);

    if (typeof node.type === 'string' && node.type.startsWith('trigger.')) {
      triggers.push(name);
    }

    if (!getNodeDefinition(node.type) && !customSet.has(node.type)) {
      errors.push({ code: 'unknown_node_type', node: name, message: `Unknown node type "${node.type}".` });
    }

    // RankHub Hard Guardrail: never allow invented prices in estimate_draft
    if (node.type === 'rankhub.estimate_draft' && node.parameters?.unit_price_cents != null) {
      errors.push({
        code: 'guardrail_invented_price',
        node: name,
        message: 'rankhub.estimate_draft must keep unit_price_cents = null (never invent prices).',
      });
    }

    if (typeof node.type === 'string' && node.type.startsWith('external.')) {
      warnings.push({
        code: 'ship_dark_external_node',
        node: name,
        message: `External step "${name}" runs in Ship Dark dry-run mode until explicitly approved.`,
      });
    }

    // Sandboxed Code node: publish-time visibility. The code runs in an
    // isolated process (items in/out only, no network/filesystem/env, hard
    // limits), but it is still arbitrary author JavaScript — a human should
    // read it before the flow goes live.
    if (node.type === 'logic.code') {
      warnings.push({
        code: 'sandboxed_code_node',
        node: name,
        message: `Code step "${name}" runs JavaScript in the isolated sandbox (items in/out only, no network/filesystem/env, hard limits). Review the code before this flow goes live.`,
      });
    }
  }

  if (triggers.length === 0) {
    warnings.push({ code: 'no_trigger_node', message: 'Workflow has no trigger.* entry node; first node will be used.' });
  }

  // Build adjacency list & check dangling edges
  const adj = new Map();
  let edgeCount = 0;
  for (const [src, cfg] of Object.entries(connections)) {
    if (!seenNames.has(src)) {
      errors.push({ code: 'dangling_source', node: src, message: `Connection source "${src}" does not exist.` });
      continue;
    }
    const branches = Array.isArray(cfg?.main) ? cfg.main : [];
    for (const branch of branches) {
      if (!Array.isArray(branch)) continue;
      for (const edge of branch) {
        edgeCount += 1;
        if (!seenNames.has(edge.node)) {
          errors.push({ code: 'dangling_target', node: src, message: `Edge from "${src}" points to missing node "${edge.node}".` });
        } else {
          if (!adj.has(src)) adj.set(src, []);
          adj.get(src).push(edge.node);
        }
      }
    }
  }

  // Reachability (orphan detection)
  const startNode = triggers[0] || nodes[0]?.name;
  const visited = new Set();
  const stack = startNode ? [startNode] : [];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const nxt of adj.get(cur) || []) stack.push(nxt);
  }
  for (const node of nodes) {
    if (node.name && !visited.has(node.name) && node.type !== 'logic.error_trigger') {
      warnings.push({ code: 'orphan_node', node: node.name, message: `Node "${node.name}" is unreachable from "${startNode}".` });
    }
  }

  // DFS cycle detection
  const color = new Map(); // 0=unvisited, 1=visiting, 2=done
  function dfs(u) {
    color.set(u, 1);
    for (const v of adj.get(u) || []) {
      const c = color.get(v) || 0;
      if (c === 1) {
        warnings.push({ code: 'cycle_detected', node: v, message: `Cycle detected involving "${u}" -> "${v}" (bounded by maxSteps).` });
      } else if (c === 0) {
        dfs(v);
      }
    }
    color.set(u, 2);
  }
  for (const name of seenNames) {
    if (!color.get(name)) dfs(name);
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: { node_count: nodes.length, edge_count: edgeCount, trigger_count: triggers.length },
  };
}
