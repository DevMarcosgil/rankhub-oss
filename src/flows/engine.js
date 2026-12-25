// RankHub Flows DAG Execution Engine (n8n 3.x WorkflowExecute parity + Sub-Workflows + Error Workflows + Data Tables + Variables)
// Supports:
//   - Directed graph execution over nodes + n8n-compatible connections
//   - Uniform item-stream data model: [{ json: {...} }]
//   - Multi-branch routing (IF, Switch), Split Out, Loop Batches, Aggregate, Transform, Sort, Limit, Remove Duplicates, Summarize, Crypto, Date/Time
//   - Sub-Workflow execution (with maxDepth guard) & automatic Error Workflow routing (with infinite-loop guard)
//   - Scoped Project Variables ($vars) auto-injection & Data Tables store integration
//   - Custom Webhook Response capture (logic.respond_to_webhook)
//   - Pinned test data (pinData), Retries (retryOnFail / maxTries) & continueOnFail
//   - Cycle / runaway guard (maxSteps)
//   - RankHub Law 6: Human-in-the-loop pause (waiting_approval) & deterministic resume after 1-tap approval

import { getNodeDefinition } from './node-registry.js';

export function assertRankHubFlowsEnabled(env = process.env) {
  if (String(env?.RANKHUB_FLOWS ?? '0') !== '1') {
    const err = new Error('rankhub_flows_disabled');
    err.code = 'RANKHUB_FLOWS_DISABLED';
    throw err;
  }
}

function normalizeInputItems(input) {
  if (Array.isArray(input)) {
    return input.map((it) => (it && typeof it === 'object' && 'json' in it ? it : { json: it ?? {} }));
  }
  if (input && typeof input === 'object') {
    return [{ json: input }];
  }
  return [{ json: {} }];
}

function findEntryNode(nodes, startNodeName = null) {
  if (startNodeName) {
    return nodes.find((n) => n.name === startNodeName || n.id === startNodeName) || null;
  }
  const trigger = nodes.find((n) => typeof n.type === 'string' && n.type.startsWith('trigger.') && !n.disabled);
  return trigger || nodes.find((n) => !n.disabled) || null;
}

function getDownstreamEdges(connections, sourceNodeName, outputIndex) {
  const mainBranches = connections?.[sourceNodeName]?.main;
  if (!Array.isArray(mainBranches)) return [];
  const edges = mainBranches[outputIndex];
  return Array.isArray(edges) ? edges : [];
}

export async function executeWorkflow({
  workflow,
  input = {},
  scope = {},
  vars = {},
  pinData = null,
  spineAdapters = null,
  externalHttpAdapter = null,
  credentialStore = null,
  googleSheetsAdapter = null,
  subWorkflowResolver = null,
  dataTablesStore = null,
  variablesStore = null,
  customNodesStore = null,
  llmAdapter = null,
  env = process.env,
  nowIso = new Date().toISOString(),
  maxSteps = 200,
  depth = 0,
  maxDepth = 5,
  isErrorWorkflowRun = false,
  resumeFromNodeName = null,
  priorRunData = null,
  approvedResume = false,
} = {}) {
  const startedMs = Date.now();
  if (depth > maxDepth) {
    return {
      status: 'failed',
      mode: 'dry_run',
      run_data: {},
      pending_approvals: [],
      error_node_id: null,
      error_message: `subworkflow_max_depth_exceeded_${maxDepth}`,
      duration_ms: Date.now() - startedMs,
      steps_executed: 0,
    };
  }

  // Merge stored project variables into $vars (caller vars override stored defaults)
  let mergedVars = { ...(vars || {}) };
  if (variablesStore && typeof variablesStore.getVariablesMap === 'function' && scope?.workspaceId != null) {
    const storedVars = await variablesStore.getVariablesMap(scope);
    mergedVars = { ...storedVars, ...mergedVars };
  }

  const graph = typeof workflow?.graph_json === 'string'
    ? JSON.parse(workflow.graph_json)
    : (workflow?.graph || { nodes: [], connections: {} });

  const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
  const connections = graph.connections && typeof graph.connections === 'object' ? graph.connections : {};
  const nodesByName = new Map(nodes.map((n) => [n.name, n]));

  const resolvedPinData = pinData ?? (
    typeof workflow?.pin_data_json === 'string' && workflow.pin_data_json
      ? JSON.parse(workflow.pin_data_json)
      : (workflow?.pin_data || {})
  );

  // Ship Dark: live external & AI calls require explicit env flags
  const externalLiveEnabled =
    String(env?.FLOWS_EXTERNAL_LIVE_ENABLED ?? '0') === '1' &&
    Boolean(workflow?.external_live_enabled);
  const aiLiveEnabled = String(env?.FLOWS_AI_LIVE_ENABLED ?? '0') === '1';

  const runData = priorRunData ? structuredClone(priorRunData) : {};
  const nodeOutputsByName = {};
  for (const [k, entries] of Object.entries(runData)) {
    const last = Array.isArray(entries) ? entries[entries.length - 1] : null;
    if (last?.outputs?.[0]) nodeOutputsByName[k] = last.outputs[0];
  }

  const pendingApprovals = [];
  let webhookResponse = null;
  const entry = findEntryNode(nodes, resumeFromNodeName);

  if (!entry) {
    return {
      status: 'failed',
      mode: externalLiveEnabled ? 'live' : 'dry_run',
      run_data: runData,
      pending_approvals: [],
      error_node_id: null,
      error_message: 'no_executable_entry_node',
      duration_ms: Date.now() - startedMs,
      steps_executed: 0,
    };
  }

  async function executeSubWorkflow(childWorkflowId, childInput) {
    if (typeof subWorkflowResolver !== 'function') {
      return { subworkflow_status: 'resolver_not_wired', workflow_id: childWorkflowId };
    }
    const childWf = await subWorkflowResolver(scope, childWorkflowId);
    if (!childWf) {
      throw new Error(`subworkflow_not_found:${childWorkflowId}`);
    }
    return executeWorkflow({
      workflow: childWf,
      input: childInput,
      scope,
      vars: mergedVars,
      spineAdapters,
      externalHttpAdapter,
      credentialStore,
      googleSheetsAdapter,
      subWorkflowResolver,
      dataTablesStore,
      variablesStore,
      customNodesStore,
      llmAdapter,
      env,
      nowIso,
      maxSteps,
      depth: depth + 1,
      maxDepth,
    });
  }

  async function maybeTriggerErrorWorkflow(failedNode, errorMessage) {
    const errorWfId = workflow?.error_workflow_id || graph?.settings?.errorWorkflow || null;
    if (!errorWfId || isErrorWorkflowRun || typeof subWorkflowResolver !== 'function') return null;
    try {
      const errWf = await subWorkflowResolver(scope, errorWfId);
      if (!errWf) return null;
      return await executeWorkflow({
        workflow: errWf,
        input: {
          failed_workflow_id: workflow?.id ?? null,
          failed_workflow_name: workflow?.name ?? null,
          failed_node_id: failedNode?.id ?? null,
          failed_node_name: failedNode?.name ?? null,
          error_message: errorMessage,
          timestamp: nowIso,
        },
        scope,
        vars: mergedVars,
        spineAdapters,
        externalHttpAdapter,
        credentialStore,
        googleSheetsAdapter,
        subWorkflowResolver,
        dataTablesStore,
        variablesStore,
        llmAdapter,
        env,
        nowIso,
        maxSteps,
        depth: depth + 1,
        maxDepth,
        isErrorWorkflowRun: true,
      });
    } catch (err) {
      return { status: 'failed', error_message: err.message || 'error_workflow_failed' };
    }
  }

  const queue = [{ nodeName: entry.name, items: normalizeInputItems(input), skipApprovalOnce: approvedResume }];
  let steps = 0;

  // Parity Wave 2.3 — join barrier for logic.merge. A merge node with two or
  // more DISTINCT incoming edges no longer executes once per arriving branch;
  // arrivals are buffered per (source, branch) and the merge executes exactly
  // once, with inputSets ordered by the connections' input index. If the
  // queue drains with a join still incomplete (an upstream branch produced no
  // items), the join is flushed with the missing inputs as empty sets.
  const incomingEdges = new Map();
  for (const [sourceName, byType] of Object.entries(connections)) {
    const branches = byType?.main;
    if (!Array.isArray(branches)) continue;
    branches.forEach((edges, branchIdx) => {
      if (!Array.isArray(edges)) return;
      for (const edge of edges) {
        if (!edge?.node) continue;
        if (!incomingEdges.has(edge.node)) incomingEdges.set(edge.node, []);
        incomingEdges.get(edge.node).push({
          sourceName,
          branchIdx,
          inputIndex: Number.isInteger(edge.index) ? edge.index : 0,
        });
      }
    });
  }
  const pendingJoins = new Map();
  const joinKey = (e) => `${e.sourceName}#${e.branchIdx}`;
  function orderedJoinSets(join) {
    return [...join.expected.entries()]
      .sort((a, b) => (a[1].inputIndex - b[1].inputIndex) || a[0].localeCompare(b[0]))
      .map(([key]) => join.arrivals.get(key) || []);
  }
  function enqueueDownstream(sourceName, branchIdx, items) {
    for (const edge of getDownstreamEdges(connections, sourceName, branchIdx)) {
      const target = nodesByName.get(edge.node);
      const incoming = incomingEdges.get(edge.node) || [];
      const distinctInputs = new Set(incoming.map(joinKey));
      if (target?.type === 'logic.merge' && distinctInputs.size >= 2) {
        let join = pendingJoins.get(edge.node);
        if (!join) {
          join = { expected: new Map(incoming.map((e) => [joinKey(e), e])), arrivals: new Map() };
          pendingJoins.set(edge.node, join);
        }
        join.arrivals.set(`${sourceName}#${branchIdx}`, items);
        if (join.arrivals.size >= join.expected.size) {
          pendingJoins.delete(edge.node);
          const sets = orderedJoinSets(join);
          queue.push({ nodeName: edge.node, items: sets.flat(), inputSets: sets, skipApprovalOnce: false });
        }
      } else {
        queue.push({ nodeName: edge.node, items, skipApprovalOnce: false });
      }
    }
  }

  while (queue.length > 0 || pendingJoins.size > 0) {
    if (queue.length === 0) {
      const [joinNodeName, join] = pendingJoins.entries().next().value;
      pendingJoins.delete(joinNodeName);
      const sets = orderedJoinSets(join);
      queue.push({ nodeName: joinNodeName, items: sets.flat(), inputSets: sets, skipApprovalOnce: false });
      continue;
    }
    steps += 1;
    if (steps > maxSteps) {
      return {
        status: 'failed',
        mode: externalLiveEnabled ? 'live' : 'dry_run',
        run_data: runData,
        pending_approvals: pendingApprovals,
        error_node_id: queue[0]?.nodeName || null,
        error_message: `max_steps_exceeded_${maxSteps}`,
        duration_ms: Date.now() - startedMs,
        steps_executed: steps - 1,
      };
    }

    const current = queue.shift();
    const node = nodesByName.get(current.nodeName);
    if (!node) continue;

    if (node.disabled) {
      runData[node.name] = runData[node.name] || [];
      runData[node.name].push({
        node_id: node.id,
        node_type: node.type,
        status: 'skipped_disabled',
        outputs: [current.items],
        duration_ms: 0,
      });
      enqueueDownstream(node.name, 0, current.items);
      continue;
    }

    let def = getNodeDefinition(node.type);
    if (!def && typeof node.type === 'string' && node.type.startsWith('custom.') && customNodesStore) {
      const manifest = await customNodesStore.getCustomNode(scope, node.type);
      if (manifest) {
        def = {
          type: manifest.node_type,
          execute: async ({ items, exprBase }) => customNodesStore.executeDeclarativeCustomNode(manifest, { items, exprBase }),
        };
      }
    }
    if (!def) {
      return {
        status: 'failed',
        mode: externalLiveEnabled ? 'live' : 'dry_run',
        run_data: runData,
        pending_approvals: pendingApprovals,
        error_node_id: node.id,
        error_message: `unknown_node_type:${node.type}`,
        duration_ms: Date.now() - startedMs,
        steps_executed: steps,
      };
    }

    const nodeStartMs = Date.now();

    if (resolvedPinData && Array.isArray(resolvedPinData[node.name])) {
      const pinnedItems = normalizeInputItems(resolvedPinData[node.name]);
      nodeOutputsByName[node.name] = pinnedItems;
      runData[node.name] = runData[node.name] || [];
      runData[node.name].push({
        node_id: node.id,
        node_type: node.type,
        status: 'pinned',
        outputs: [pinnedItems],
        duration_ms: Date.now() - nodeStartMs,
      });
      enqueueDownstream(node.name, 0, pinnedItems);
      continue;
    }

    const maxTries = node.retryOnFail && Number.isInteger(node.maxTries) && node.maxTries > 1 ? Math.min(node.maxTries, 5) : 1;
    let execResult = null;
    let lastError = null;

    for (let attempt = 1; attempt <= maxTries; attempt += 1) {
      try {
        execResult = await def.execute({
          items: current.items,
          inputSets: current.inputSets || null,
          node,
          exprBase: { vars: mergedVars, nodes: nodeOutputsByName, nowIso },
          scope,
          spineAdapters,
          externalLiveEnabled,
          aiLiveEnabled,
          externalHttpAdapter,
          credentialStore,
          googleSheetsAdapter,
          executeSubWorkflow,
          dataTablesStore,
          llmAdapter,
          nowIso,
        });
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
      }
    }

    if (lastError) {
      const errMsg = lastError.message || 'node_execution_failed';
      runData[node.name] = runData[node.name] || [];
      runData[node.name].push({
        node_id: node.id,
        node_type: node.type,
        status: 'failed',
        error: errMsg,
        outputs: [[]],
        duration_ms: Date.now() - nodeStartMs,
      });
      if (node.continueOnFail) {
        const errItems = [{ json: { error: errMsg, failed_node: node.name } }];
        nodeOutputsByName[node.name] = errItems;
        enqueueDownstream(node.name, 0, errItems);
        continue;
      }
      const errorWorkflowResult = await maybeTriggerErrorWorkflow(node, errMsg);
      return {
        status: 'failed',
        mode: externalLiveEnabled ? 'live' : 'dry_run',
        run_data: runData,
        pending_approvals: pendingApprovals,
        error_node_id: node.id,
        error_message: errMsg,
        error_workflow_result: errorWorkflowResult,
        duration_ms: Date.now() - startedMs,
        steps_executed: steps,
      };
    }

    if (execResult?.webhookResponse) {
      webhookResponse = execResult.webhookResponse;
    }

    const outputs = Array.isArray(execResult?.outputs) ? execResult.outputs : [[]];
    nodeOutputsByName[node.name] = outputs[0] || [];

    if (execResult?.pauseForWebhook && !current.skipApprovalOnce) {
      runData[node.name] = runData[node.name] || [];
      runData[node.name].push({
        node_id: node.id,
        node_type: node.type,
        status: 'waiting_webhook',
        wait_config: execResult.pauseForWebhook,
        outputs,
        duration_ms: Date.now() - nodeStartMs,
      });
      return {
        status: 'waiting_webhook',
        mode: externalLiveEnabled ? 'live' : 'dry_run',
        run_data: runData,
        pending_approvals: pendingApprovals,
        paused_at_node_name: node.name,
        wait_webhook_config: execResult.pauseForWebhook,
        webhook_response: webhookResponse,
        error_node_id: null,
        error_message: null,
        duration_ms: Date.now() - startedMs,
        steps_executed: steps,
      };
    }

    if (execResult?.pauseForApproval && !current.skipApprovalOnce) {
      pendingApprovals.push(execResult.pauseForApproval);
      runData[node.name] = runData[node.name] || [];
      runData[node.name].push({
        node_id: node.id,
        node_type: node.type,
        status: 'waiting_approval',
        approval_preview: execResult.pauseForApproval,
        outputs,
        duration_ms: Date.now() - nodeStartMs,
      });
      return {
        status: 'waiting_approval',
        mode: externalLiveEnabled ? 'live' : 'dry_run',
        run_data: runData,
        pending_approvals: pendingApprovals,
        paused_at_node_name: node.name,
        webhook_response: webhookResponse,
        error_node_id: null,
        error_message: null,
        duration_ms: Date.now() - startedMs,
        steps_executed: steps,
      };
    }

    runData[node.name] = runData[node.name] || [];
    runData[node.name].push({
      node_id: node.id,
      node_type: node.type,
      status: 'succeeded',
      outputs,
      duration_ms: Date.now() - nodeStartMs,
    });

    for (let branchIdx = 0; branchIdx < outputs.length; branchIdx += 1) {
      const branchItems = outputs[branchIdx];
      if (!Array.isArray(branchItems) || branchItems.length === 0) continue;
      enqueueDownstream(node.name, branchIdx, branchItems);
    }
  }

  return {
    status: 'succeeded',
    mode: externalLiveEnabled ? 'live' : 'dry_run',
    run_data: runData,
    pending_approvals: pendingApprovals,
    webhook_response: webhookResponse,
    error_node_id: null,
    error_message: null,
    duration_ms: Date.now() - startedMs,
    steps_executed: steps,
  };
}
