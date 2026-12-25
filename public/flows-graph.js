// public/flows-graph.js — pure graph operations for the RankHub Flows visual
// builder (2026-12-15). No DOM, no fetch: both builder clients (Classic
// canvas + ROS) and test/flows-visual-builder.pure.test.js load this file.
//
// The ONE definition format is the engine's n8n-compatible graph:
//   { nodes: [{ id, name, type, position: [x, y], parameters: {...}, ... }],
//     connections: { [sourceName]: { main: [ [ { node, type, index } ], ... ] } },
//     ...anything else the graph already carries (sticky notes, import
//     metadata) — every function here deep-clones and preserves unknown
//     fields, at graph level and node level, verbatim. }
// Connections are keyed by node NAME and branch outputs are the array index
// under `main` (engine.js getDownstreamEdges), so renameNode must rewrite
// both the connection keys and every edge target.
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.FlowsGraph = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  const clone = (v) => JSON.parse(JSON.stringify(v === undefined ? null : v));
  const NODE_W = 240;
  const NODE_H = 92;
  const COL_GAP = 280;
  const ROW_GAP = 130;

  function isPos(p) {
    return Array.isArray(p) && p.length === 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1]));
  }

  // Depth of each node = longest path from any root (a node with no inbound
  // edges). Cycles (loop-backs) stop at the visited guard.
  function depths(graph) {
    const inbound = new Map(graph.nodes.map((n) => [n.name, 0]));
    for (const e of edges(graph)) if (inbound.has(e.to)) inbound.set(e.to, inbound.get(e.to) + 1);
    const depth = new Map(graph.nodes.map((n) => [n.name, 0]));
    const byName = new Map(graph.nodes.map((n) => [n.name, n]));
    const downstream = new Map();
    for (const e of edges(graph)) {
      if (!downstream.has(e.from)) downstream.set(e.from, []);
      downstream.get(e.from).push(e.to);
    }
    const queue = graph.nodes.filter((n) => inbound.get(n.name) === 0).map((n) => n.name);
    const seen = new Set();
    while (queue.length) {
      const name = queue.shift();
      if (seen.has(name)) continue;
      seen.add(name);
      for (const next of downstream.get(name) || []) {
        if (depth.get(next) < depth.get(name) + 1) depth.set(next, depth.get(name) + 1);
        queue.push(next);
      }
    }
    void byName;
    return depth;
  }

  // Left-to-right layout by graph depth; nodes in the same column stack in
  // graph order. Deterministic for a given graph.
  function autoLayout(input) {
    const graph = clone(input || {});
    graph.nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
    graph.connections = graph.connections && typeof graph.connections === 'object' ? graph.connections : {};
    const depth = depths(graph);
    const rowsInCol = new Map();
    for (const node of graph.nodes) {
      const d = depth.get(node.name) || 0;
      const row = rowsInCol.get(d) || 0;
      rowsInCol.set(d, row + 1);
      node.position = [80 + d * COL_GAP, 80 + row * ROW_GAP];
    }
    return graph;
  }

  // Fill missing positions (auto-layout ONLY the position-less nodes against
  // the laid-out graph) and missing parameters objects. Existing positions
  // and every unknown field are preserved.
  function normalizeGraph(input) {
    const graph = clone(input || {});
    if (!Array.isArray(graph.nodes)) graph.nodes = [];
    if (!graph.connections || typeof graph.connections !== 'object') graph.connections = {};
    let laid = null;
    for (const node of graph.nodes) {
      if (!node.parameters || typeof node.parameters !== 'object') node.parameters = {};
      if (!isPos(node.position)) {
        if (!laid) laid = autoLayout(graph);
        const laidNode = laid.nodes.find((n) => n.id === node.id);
        node.position = laidNode ? laidNode.position : [80, 80];
      } else {
        node.position = [Number(node.position[0]), Number(node.position[1])];
      }
    }
    return graph;
  }

  function edges(graph) {
    const out = [];
    const conns = (graph && graph.connections) || {};
    for (const [from, byType] of Object.entries(conns)) {
      const main = byType && Array.isArray(byType.main) ? byType.main : [];
      main.forEach((targets, outputIndex) => {
        for (const t of targets || []) {
          if (t && t.node) out.push({ from, to: t.node, outputIndex });
        }
      });
    }
    return out;
  }

  function nodeById(graph, id) {
    return (graph.nodes || []).find((n) => n.id === id) || null;
  }
  function nodeByName(graph, name) {
    return (graph.nodes || []).find((n) => n.name === name) || null;
  }

  function uniqueName(graph, base) {
    const names = new Set((graph.nodes || []).map((n) => n.name));
    if (!names.has(base)) return base;
    let i = 2;
    while (names.has(`${base} ${i}`)) i += 1;
    return `${base} ${i}`;
  }

  function addNode(input, { type, label } = {}) {
    const graph = normalizeGraph(input);
    const name = uniqueName(graph, String(label || type || 'Step').slice(0, 120));
    let maxX = 40;
    let maxY = 40;
    for (const n of graph.nodes) { maxX = Math.max(maxX, n.position[0]); maxY = Math.max(maxY, n.position[1]); }
    const node = {
      id: `n_${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`,
      name,
      type: String(type || ''),
      position: graph.nodes.length ? [maxX + 40, maxY + ROW_GAP] : [80, 80],
      parameters: {},
    };
    graph.nodes.push(node);
    return graph;
  }

  function removeNode(input, id) {
    const graph = clone(input || {});
    const victim = nodeById(graph, id);
    if (!victim) return graph;
    graph.nodes = graph.nodes.filter((n) => n.id !== id);
    const conns = {};
    for (const [from, byType] of Object.entries(graph.connections || {})) {
      if (from === victim.name) continue;
      const next = { ...(byType || {}) };
      if (Array.isArray(next.main)) {
        next.main = next.main.map((targets) => (targets || []).filter((t) => t.node !== victim.name));
      }
      conns[from] = next;
    }
    graph.connections = conns;
    return graph;
  }

  function connect(input, fromName, toName, outputIndex = 0) {
    const graph = clone(input || {});
    if (!fromName || !toName || fromName === toName) return graph;
    if (!nodeByName(graph, fromName) || !nodeByName(graph, toName)) return graph;
    if (!graph.connections || typeof graph.connections !== 'object') graph.connections = {};
    if (!graph.connections[fromName]) graph.connections[fromName] = { main: [] };
    const entry = graph.connections[fromName];
    if (!entry.main || !Array.isArray(entry.main)) entry.main = [];
    while (entry.main.length <= outputIndex) entry.main.push([]);
    const bucket = entry.main[outputIndex];
    if (!bucket.some((t) => t.node === toName)) bucket.push({ node: toName, type: 'main', index: 0 });
    return graph;
  }

  function disconnect(input, fromName, toName, outputIndex = 0) {
    const graph = clone(input || {});
    const entry = graph.connections && graph.connections[fromName];
    if (entry && Array.isArray(entry.main) && Array.isArray(entry.main[outputIndex])) {
      entry.main[outputIndex] = entry.main[outputIndex].filter((t) => t.node !== toName);
    }
    return graph;
  }

  function moveNode(input, id, x, y) {
    const graph = clone(input || {});
    const node = nodeById(graph, id);
    if (node) node.position = [Math.round(Number(x) || 0), Math.round(Number(y) || 0)];
    return graph;
  }

  function renameNode(input, id, newName) {
    const graph = clone(input || {});
    const node = nodeById(graph, id);
    const name = String(newName || '').trim().slice(0, 120);
    if (!node || !name || name === node.name) return graph;
    if (nodeByName(graph, name)) return graph; // names are connection keys — must stay unique
    const old = node.name;
    node.name = name;
    const conns = {};
    for (const [from, byType] of Object.entries(graph.connections || {})) {
      const entry = clone(byType || {});
      if (Array.isArray(entry.main)) {
        entry.main = entry.main.map((targets) => (targets || []).map((t) => (t.node === old ? { ...t, node: name } : t)));
      }
      conns[from === old ? name : from] = entry;
    }
    graph.connections = conns;
    return graph;
  }

  function setNodeParameters(input, id, parameters) {
    const graph = clone(input || {});
    const node = nodeById(graph, id);
    if (node) node.parameters = parameters && typeof parameters === 'object' ? parameters : {};
    return graph;
  }

  function setNodeDisabled(input, id, disabled) {
    const graph = clone(input || {});
    const node = nodeById(graph, id);
    if (node) {
      if (disabled) node.disabled = true;
      else delete node.disabled;
    }
    return graph;
  }

  // Palette grouping for the builder's node picker: registry categories in
  // display order with friendly labels; every catalog type lands in exactly
  // one group.
  const GROUP_ORDER = [
    ['trigger', 'Triggers'],
    ['rankhub', 'RankHub Actions'],
    ['logic', 'Logic & Flow'],
    ['external', 'Communication & External'],
    ['ai', 'AI'],
    ['data', 'Data Tables'],
    ['binary', 'Files & Binary'],
  ];
  function paletteGroups(catalog) {
    const groups = GROUP_ORDER.map(([id, label]) => ({ id, label, nodes: [] }));
    const byId = new Map(groups.map((g) => [g.id, g]));
    const extra = { id: 'other', label: 'Other', nodes: [] };
    for (const node of catalog || []) {
      (byId.get(node.category) || extra).nodes.push(node);
    }
    const out = groups.filter((g) => g.nodes.length);
    if (extra.nodes.length) out.push(extra);
    return out;
  }

  return {
    normalizeGraph, autoLayout, edges, nodeById, nodeByName, uniqueName,
    addNode, removeNode, connect, disconnect, moveNode, renameNode,
    setNodeParameters, setNodeDisabled, paletteGroups,
    NODE_W, NODE_H,
  };
});
