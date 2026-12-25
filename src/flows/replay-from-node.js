// RankHub Flows Wave 14: Execution Replay-from-Node (Time-Travel Partial Re-Run)
// Allows re-executing a workflow starting from any target node while preserving
// upstream node outputs ($node["..."].json) from a prior execution without re-running upstream side effects.

import { executeWorkflow } from './engine.js';

function parseGraph(workflow) {
  if (typeof workflow?.graph_json === 'string') return JSON.parse(workflow.graph_json);
  return workflow?.graph || { nodes: [], connections: {} };
}

function parseRunData(priorExecution) {
  if (!priorExecution) return {};
  const raw = priorExecution.run_data ?? priorExecution.run_data_json ?? {};
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return {}; }
  }
  return raw && typeof raw === 'object' ? raw : {};
}

function collectDownstreamNodeNames(connections, startName) {
  const visited = new Set([startName]);
  const queue = [startName];
  while (queue.length > 0) {
    const current = queue.shift();
    const mainBranches = connections?.[current]?.main;
    if (!Array.isArray(mainBranches)) continue;
    for (const branch of mainBranches) {
      if (!Array.isArray(branch)) continue;
      for (const edge of branch) {
        if (edge?.node && !visited.has(edge.node)) {
          visited.add(edge.node);
          queue.push(edge.node);
        }
      }
    }
  }
  return visited;
}

function findUpstreamInputForNode(connections, priorRunData, targetNodeName) {
  for (const [sourceName, spec] of Object.entries(connections || {})) {
    const mainBranches = spec?.main;
    if (!Array.isArray(mainBranches)) continue;
    for (let branchIdx = 0; branchIdx < mainBranches.length; branchIdx++) {
      const edges = mainBranches[branchIdx];
      if (!Array.isArray(edges)) continue;
      if (edges.some((e) => e?.node === targetNodeName)) {
        const entries = priorRunData[sourceName];
        const last = Array.isArray(entries) ? entries[entries.length - 1] : null;
        if (last?.outputs?.[branchIdx]) {
          return last.outputs[branchIdx];
        }
        if (last?.outputs?.[0]) {
          return last.outputs[0];
        }
      }
    }
  }
  return null;
}

export async function replayExecutionFromNode({
  workflow,
  priorExecution,
  targetNodeName,
  overrideInput = null,
  scope = {},
  vars = {},
  spineAdapters = null,
  externalHttpAdapter = null,
  googleSheetsAdapter = null,
  subWorkflowResolver = null,
  dataTablesStore = null,
  variablesStore = null,
  customNodesStore = null,
  llmAdapter = null,
  env = process.env,
} = {}) {
  const graph = parseGraph(workflow);
  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  const connections = graph.connections && typeof graph.connections === 'object' ? graph.connections : {};

  const targetNode = nodes.find((n) => n.name === targetNodeName || n.id === targetNodeName);
  if (!targetNode) {
    const err = new Error(`replay_target_node_not_found:${targetNodeName}`);
    err.code = 'REPLAY_NODE_NOT_FOUND';
    throw err;
  }

  const fullPriorRunData = parseRunData(priorExecution);
  const downstreamSet = collectDownstreamNodeNames(connections, targetNode.name);

  // Preserve only upstream nodes (not targetNode and not anything downstream of it)
  const preservedRunData = {};
  const upstreamPreserved = [];
  for (const [nodeName, entries] of Object.entries(fullPriorRunData)) {
    if (!downstreamSet.has(nodeName)) {
      preservedRunData[nodeName] = structuredClone(entries);
      upstreamPreserved.push(nodeName);
    }
  }

  // Determine input items for targetNode: explicit override > captured upstream output > prior trigger payload
  let resolvedInput = overrideInput;
  if (resolvedInput == null) {
    const captured = findUpstreamInputForNode(connections, fullPriorRunData, targetNode.name);
    if (captured) {
      resolvedInput = captured;
    } else if (priorExecution?.trigger_payload_json) {
      try {
        resolvedInput = typeof priorExecution.trigger_payload_json === 'string'
          ? JSON.parse(priorExecution.trigger_payload_json)
          : priorExecution.trigger_payload_json;
      } catch {
        resolvedInput = {};
      }
    } else {
      resolvedInput = {};
    }
  }

  const result = await executeWorkflow({
    workflow,
    input: resolvedInput,
    scope,
    vars,
    spineAdapters,
    externalHttpAdapter,
    googleSheetsAdapter,
    subWorkflowResolver,
    dataTablesStore,
    variablesStore,
    customNodesStore,
    llmAdapter,
    env,
    resumeFromNodeName: targetNode.name,
    priorRunData: preservedRunData,
    approvedResume: true,
  });

  return {
    replayed_from: targetNode.name,
    prior_execution_id: priorExecution?.id ?? null,
    upstream_preserved: upstreamPreserved,
    downstream_reexecuted: Array.from(downstreamSet),
    result,
  };
}
