// Execution Trace Diff Comparator for RankHub Flows
// Compares two execution records side-by-side: status changes, latency delta, and per-node diffs.

function parseRunData(exec) {
  if (!exec) return {};
  if (typeof exec.run_data_json === 'string') {
    try { return JSON.parse(exec.run_data_json); } catch { return {}; }
  }
  return exec.run_data && typeof exec.run_data === 'object' ? exec.run_data : {};
}

export function diffExecutions(execA, execB) {
  if (!execA || !execB) {
    throw new Error('both_executions_required');
  }
  const dataA = parseRunData(execA);
  const dataB = parseRunData(execB);
  const allNodes = [...new Set([...Object.keys(dataA), ...Object.keys(dataB)])];

  const nodeDiffs = [];
  for (const nodeName of allNodes) {
    const lastA = Array.isArray(dataA[nodeName]) ? dataA[nodeName][dataA[nodeName].length - 1] : null;
    const lastB = Array.isArray(dataB[nodeName]) ? dataB[nodeName][dataB[nodeName].length - 1] : null;
    const statusA = lastA?.status ?? 'not_executed';
    const statusB = lastB?.status ?? 'not_executed';
    const outA = JSON.stringify(lastA?.outputs ?? null);
    const outB = JSON.stringify(lastB?.outputs ?? null);
    const changed = statusA !== statusB || outA !== outB;
    nodeDiffs.push({
      node: nodeName,
      changed,
      status_a: statusA,
      status_b: statusB,
      duration_delta_ms: (Number(lastB?.duration_ms || 0) - Number(lastA?.duration_ms || 0)),
    });
  }

  return {
    execution_a_id: execA.id,
    execution_b_id: execB.id,
    status_changed: execA.status !== execB.status,
    status_a: execA.status,
    status_b: execB.status,
    duration_delta_ms: Number(execB.duration_ms || 0) - Number(execA.duration_ms || 0),
    changed_nodes: nodeDiffs.filter((d) => d.changed).map((d) => d.node),
    nodes: nodeDiffs,
  };
}
