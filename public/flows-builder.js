// public/flows-builder.js — Classic visual builder for RankHub Flows
// (2026-12-15). n8n-style canvas over the SAME stored graph + API as the
// /flows editor: palette (registry catalog, grouped by FlowsGraph), free
// drag-to-move, port-to-port drag connections, zoom/pan/fit, schema-driven
// config panel (registry `params`, with an Advanced JSON section for any
// parameter the schema does not cover — nothing is dropped on save).
// Save = PATCH /api/flows/:id {graph, name}; Test Run and Publish use the
// existing endpoints. Saving never changes the flow's status.
(function initFlowsBuilder() {
  const dataEl = document.getElementById('fb-data');
  const G = window.FlowsGraph;
  if (!dataEl || !G) return;
  let model;
  try { model = JSON.parse(dataEl.textContent || '{}'); } catch { return; }

  const wf = model.workflow || {};
  const catalog = model.catalog || [];
  const byType = new Map(catalog.map((n) => [n.type, n]));
  const projectQ = model.projectId ? `?project=${encodeURIComponent(model.projectId)}` : '';

  const $ = (id) => document.getElementById(id);
  const canvas = $('fb-canvas');
  const world = $('fb-world');
  const wires = $('fb-wires');
  const nodesEl = $('fb-nodes');
  const statusLine = $('fb-status-line');
  const nameInput = $('fb-flow-name');
  const statusPill = $('fb-flow-status');
  const publishBtn = $('fb-btn-publish');
  if (!canvas || !world || !wires || !nodesEl) return;

  let graph = G.normalizeGraph(wf.graph || { nodes: [], connections: {} });
  let savedJson = JSON.stringify(graph);
  let flowName = wf.name || 'Untitled Flow';
  let flowStatus = wf.status || 'draft';
  let selected = null; // {kind:'node', id} | {kind:'edge', from, to, outputIndex}
  let view = { x: 20, y: 20, k: 1 };
  let wireDraft = null; // {fromName, outputIndex, x, y}

  const say = (t) => { if (statusLine) statusLine.textContent = t || ''; };
  const isDirty = () => JSON.stringify(graph) !== savedJson || nameInput.value.trim() !== flowName;

  function csrf() {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.content : '';
  }
  async function apiJson(url, opts = {}) {
    const method = String(opts.method || 'GET').toUpperCase();
    const headers = { ...(opts.headers || {}) };
    if (method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      const token = csrf();
      if (token) headers['X-CSRF-Token'] = token;
    }
    const res = await fetch(url, { ...opts, method, headers, credentials: 'same-origin' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false) throw new Error(data.error || `request_failed_${res.status}`);
    return data;
  }

  // ---------- palette ----------
  const paletteGroupsEl = $('fb-palette-groups');
  function renderPalette(filter = '') {
    paletteGroupsEl.innerHTML = '';
    const q = filter.trim().toLowerCase();
    for (const group of G.paletteGroups(catalog)) {
      const nodes = group.nodes.filter((n) => !q || n.label.toLowerCase().includes(q) || n.type.toLowerCase().includes(q));
      if (!nodes.length) continue;
      const h = document.createElement('h3');
      h.className = 'fb-palette-group';
      h.textContent = group.label;
      paletteGroupsEl.appendChild(h);
      for (const n of nodes) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'fb-palette-item';
        item.draggable = true;
        item.dataset.nodeType = n.type;
        item.innerHTML = '';
        const label = document.createElement('strong');
        label.textContent = n.label;
        const desc = document.createElement('span');
        desc.textContent = n.description || n.type;
        item.append(label, desc);
        item.addEventListener('click', () => addNodeAtCenter(n));
        item.addEventListener('dragstart', (ev) => {
          ev.dataTransfer.setData('text/plain', n.type);
          ev.dataTransfer.effectAllowed = 'copy';
        });
        paletteGroupsEl.appendChild(item);
      }
    }
  }
  $('fb-palette-search').addEventListener('input', (ev) => renderPalette(ev.target.value));

  function addNodeAtCenter(catalogNode, worldPos = null) {
    const rect = canvas.getBoundingClientRect();
    const pos = worldPos || {
      x: (rect.width / 2 - view.x) / view.k - G.NODE_W / 2,
      y: (rect.height / 2 - view.y) / view.k - G.NODE_H / 2,
    };
    const before = graph;
    graph = G.addNode(graph, { type: catalogNode.type, label: catalogNode.label });
    const added = graph.nodes[graph.nodes.length - 1];
    graph = G.moveNode(graph, added.id, pos.x, pos.y);
    void before;
    selected = { kind: 'node', id: added.id };
    render();
    say(`Added ${catalogNode.label}. Connect it and press Save.`);
  }
  canvas.addEventListener('dragover', (ev) => { ev.preventDefault(); ev.dataTransfer.dropEffect = 'copy'; });
  canvas.addEventListener('drop', (ev) => {
    ev.preventDefault();
    const type = ev.dataTransfer.getData('text/plain');
    const catalogNode = byType.get(type);
    if (!catalogNode) return;
    const rect = canvas.getBoundingClientRect();
    addNodeAtCenter(catalogNode, {
      x: (ev.clientX - rect.left - view.x) / view.k - G.NODE_W / 2,
      y: (ev.clientY - rect.top - view.y) / view.k - G.NODE_H / 2,
    });
  });

  // ---------- canvas rendering ----------
  function portPos(node, kind, outputIndex = 0) {
    const def = byType.get(node.type);
    const outs = (def && def.outputs && def.outputs.length) ? def.outputs : ['main'];
    if (kind === 'in') return { x: node.position[0], y: node.position[1] + G.NODE_H / 2 };
    return { x: node.position[0] + G.NODE_W, y: node.position[1] + ((outputIndex + 1) * G.NODE_H) / (outs.length + 1) };
  }
  function wirePath(a, b) {
    const bend = Math.max(40, Math.abs(b.x - a.x) / 2);
    return `M ${a.x} ${a.y} C ${a.x + bend} ${a.y}, ${b.x - bend} ${b.y}, ${b.x} ${b.y}`;
  }
  function render() {
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
    nodesEl.innerHTML = '';
    wires.innerHTML = '';
    let maxX = 0; let maxY = 0;
    for (const node of graph.nodes) {
      maxX = Math.max(maxX, node.position[0] + G.NODE_W + 80);
      maxY = Math.max(maxY, node.position[1] + G.NODE_H + 80);
      const def = byType.get(node.type) || { label: node.type, outputs: ['main'] };
      const card = document.createElement('article');
      card.className = 'fb-node' + (node.disabled ? ' is-disabled' : '') + (selected && selected.kind === 'node' && selected.id === node.id ? ' is-selected' : '');
      card.dataset.nodeId = node.id;
      card.style.left = `${node.position[0]}px`;
      card.style.top = `${node.position[1]}px`;
      card.style.width = `${G.NODE_W}px`;
      card.style.height = `${G.NODE_H}px`;
      const title = document.createElement('strong');
      title.className = 'fb-node-title';
      title.textContent = node.name;
      const sub = document.createElement('span');
      sub.className = 'fb-node-type';
      sub.textContent = def.label || node.type;
      card.append(title, sub);
      const inPort = document.createElement('span');
      inPort.className = 'fb-port fb-port-in';
      inPort.dataset.port = 'in';
      inPort.title = 'Input — drop a wire here';
      card.appendChild(inPort);
      const outs = (def.outputs && def.outputs.length) ? def.outputs : ['main'];
      outs.forEach((outName, idx) => {
        const p = document.createElement('span');
        p.className = 'fb-port fb-port-out';
        p.dataset.port = 'out';
        p.dataset.outputIndex = String(idx);
        p.title = outs.length > 1 ? `Output: ${outName} — drag to connect` : 'Drag to connect';
        const pos = portPos(node, 'out', idx);
        p.style.top = `${pos.y - node.position[1] - 7}px`;
        if (outs.length > 1) {
          const lbl = document.createElement('em');
          lbl.className = 'fb-port-label';
          lbl.textContent = outName;
          p.appendChild(lbl);
        }
        card.appendChild(p);
      });
      nodesEl.appendChild(card);
    }
    wires.setAttribute('width', String(Math.max(maxX, 4000)));
    wires.setAttribute('height', String(Math.max(maxY, 3000)));
    const byName = new Map(graph.nodes.map((n) => [n.name, n]));
    for (const e of G.edges(graph)) {
      const from = byName.get(e.from);
      const to = byName.get(e.to);
      if (!from || !to) continue;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', wirePath(portPos(from, 'out', e.outputIndex), portPos(to, 'in')));
      path.setAttribute('class', 'fb-wire' + (selected && selected.kind === 'edge' && selected.from === e.from && selected.to === e.to && selected.outputIndex === e.outputIndex ? ' is-selected' : ''));
      path.dataset.from = e.from;
      path.dataset.to = e.to;
      path.dataset.outputIndex = String(e.outputIndex);
      wires.appendChild(path);
      const hit = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      hit.setAttribute('d', path.getAttribute('d'));
      hit.setAttribute('class', 'fb-wire-hit');
      hit.addEventListener('pointerdown', (ev) => {
        ev.stopPropagation();
        selected = { kind: 'edge', from: e.from, to: e.to, outputIndex: e.outputIndex };
        render();
        say(`Wire ${e.from} → ${e.to} selected. Press Delete to remove it.`);
      });
      wires.appendChild(hit);
    }
    if (wireDraft) {
      const from = byName.get(wireDraft.fromName);
      if (from) {
        const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
        path.setAttribute('d', wirePath(portPos(from, 'out', wireDraft.outputIndex), { x: wireDraft.x, y: wireDraft.y }));
        path.setAttribute('class', 'fb-wire fb-wire-draft');
        wires.appendChild(path);
      }
    }
    renderInspector();
    if (publishBtn) publishBtn.textContent = flowStatus === 'active' ? 'Unpublish' : 'Publish';
    if (statusPill) { statusPill.textContent = flowStatus; statusPill.className = `rh-flows-pill rh-flows-pill-${flowStatus}`; }
  }

  function fitView() {
    if (!graph.nodes.length) { view = { x: 20, y: 20, k: 1 }; render(); return; }
    const rect = canvas.getBoundingClientRect();
    let maxX = 0; let maxY = 0; let minX = Infinity; let minY = Infinity;
    for (const n of graph.nodes) {
      minX = Math.min(minX, n.position[0]); minY = Math.min(minY, n.position[1]);
      maxX = Math.max(maxX, n.position[0] + G.NODE_W); maxY = Math.max(maxY, n.position[1] + G.NODE_H);
    }
    const k = Math.min(1, (rect.width - 40) / Math.max(1, maxX - minX), (rect.height - 40) / Math.max(1, maxY - minY));
    view = { k: Math.max(0.2, k), x: 20 - minX * k, y: 20 - minY * k };
    render();
  }
  $('fb-btn-fit').addEventListener('click', fitView);
  $('fb-btn-zoom-in').addEventListener('click', () => { view.k = Math.min(2, view.k * 1.2); render(); });
  $('fb-btn-zoom-out').addEventListener('click', () => { view.k = Math.max(0.2, view.k / 1.2); render(); });
  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const factor = ev.deltaY < 0 ? 1.1 : 1 / 1.1;
    view.k = Math.min(2, Math.max(0.2, view.k * factor));
    render();
  }, { passive: false });

  // ---------- pointer interactions: pan, move, wire ----------
  function toWorld(ev) {
    const rect = canvas.getBoundingClientRect();
    return { x: (ev.clientX - rect.left - view.x) / view.k, y: (ev.clientY - rect.top - view.y) / view.k };
  }
  let drag = null;
  canvas.addEventListener('pointerdown', (ev) => {
    const port = ev.target.closest('.fb-port');
    const card = ev.target.closest('.fb-node');
    if (port && port.dataset.port === 'out' && card) {
      const node = graph.nodes.find((n) => n.id === card.dataset.nodeId);
      if (!node) return;
      const w = toWorld(ev);
      wireDraft = { fromName: node.name, outputIndex: Number(port.dataset.outputIndex || 0), x: w.x, y: w.y };
      drag = { kind: 'wire' };
      canvas.setPointerCapture(ev.pointerId);
      render();
      return;
    }
    if (card) {
      const node = graph.nodes.find((n) => n.id === card.dataset.nodeId);
      if (!node) return;
      selected = { kind: 'node', id: node.id };
      const w = toWorld(ev);
      drag = { kind: 'move', id: node.id, dx: w.x - node.position[0], dy: w.y - node.position[1], moved: false };
      canvas.setPointerCapture(ev.pointerId);
      render();
      return;
    }
    selected = null;
    drag = { kind: 'pan', startX: ev.clientX, startY: ev.clientY, vx: view.x, vy: view.y };
    canvas.setPointerCapture(ev.pointerId);
    render();
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    if (drag.kind === 'pan') {
      view.x = drag.vx + (ev.clientX - drag.startX);
      view.y = drag.vy + (ev.clientY - drag.startY);
      render();
    } else if (drag.kind === 'move') {
      const w = toWorld(ev);
      drag.moved = true;
      graph = G.moveNode(graph, drag.id, w.x - drag.dx, w.y - drag.dy);
      render();
    } else if (drag.kind === 'wire' && wireDraft) {
      const w = toWorld(ev);
      wireDraft.x = w.x; wireDraft.y = w.y;
      render();
    }
  });
  canvas.addEventListener('pointerup', (ev) => {
    if (drag && drag.kind === 'wire' && wireDraft) {
      const card = ev.target.closest('.fb-node');
      const port = ev.target.closest('.fb-port');
      if (card && (!port || port.dataset.port === 'in')) {
        const target = graph.nodes.find((n) => n.id === card.dataset.nodeId);
        if (target) {
          const before = G.edges(graph).length;
          graph = G.connect(graph, wireDraft.fromName, target.name, wireDraft.outputIndex);
          say(G.edges(graph).length > before ? `Connected ${wireDraft.fromName} → ${target.name}.` : 'That connection already exists (or is not allowed).');
        }
      }
      wireDraft = null;
      render();
    }
    drag = null;
  });
  document.addEventListener('keydown', (ev) => {
    if ((ev.key === 'Delete' || ev.key === 'Backspace') && selected && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '')) {
      ev.preventDefault();
      if (selected.kind === 'node') deleteNode(selected.id);
      else if (selected.kind === 'edge') {
        graph = G.disconnect(graph, selected.from, selected.to, selected.outputIndex);
        selected = null;
        render();
        say('Wire removed. Press Save to keep the change.');
      }
    }
  });

  // ---------- inspector ----------
  const inspectorBody = $('fb-inspector-body');
  const inspectorEmpty = $('fb-inspector-empty');
  const fieldsEl = $('fb-node-fields');
  let formNodeId = null;
  function fieldInput(def, value) {
    let el;
    if (def.kind === 'select') {
      el = document.createElement('select');
      el.className = 'rh-flows-input';
      const blank = document.createElement('option');
      blank.value = '';
      blank.textContent = '—';
      el.appendChild(blank);
      for (const opt of def.options || []) {
        const o = document.createElement('option');
        o.value = opt; o.textContent = opt;
        if (String(value ?? '') === opt) o.selected = true;
        el.appendChild(o);
      }
    } else if (def.kind === 'boolean') {
      el = document.createElement('input');
      el.type = 'checkbox';
      el.checked = Boolean(value);
    } else if (def.kind === 'textarea' || def.kind === 'json') {
      el = document.createElement('textarea');
      el.className = 'rh-flows-textarea';
      el.rows = def.kind === 'json' ? 4 : 3;
      el.spellcheck = false;
      el.value = def.kind === 'json' ? (value === undefined ? '' : JSON.stringify(value, null, 2)) : String(value ?? '');
    } else {
      el = document.createElement('input');
      el.type = def.kind === 'number' ? 'number' : 'text';
      el.className = 'rh-flows-input';
      el.value = value === undefined || value === null ? '' : String(value);
      if (def.placeholder) el.placeholder = def.placeholder;
    }
    el.dataset.paramKey = def.key;
    el.dataset.paramKind = def.kind;
    return el;
  }
  function renderInspector() {
    const node = selected && selected.kind === 'node' ? graph.nodes.find((n) => n.id === selected.id) : null;
    if (!node) {
      inspectorBody.hidden = true;
      inspectorEmpty.hidden = false;
      formNodeId = null;
      return;
    }
    if (formNodeId === node.id && document.activeElement && inspectorBody.contains(document.activeElement)) return;
    formNodeId = node.id;
    inspectorBody.hidden = false;
    inspectorEmpty.hidden = true;
    $('fb-inspector-heading').textContent = 'Node Settings';
    $('fb-node-name').value = node.name;
    const def = byType.get(node.type) || { label: node.type, params: [] };
    $('fb-node-type').textContent = `${def.label || node.type} · ${node.type}`;
    $('fb-node-disabled').checked = Boolean(node.disabled);
    fieldsEl.innerHTML = '';
    const schemaKeys = new Set();
    for (const p of def.params || []) {
      schemaKeys.add(p.key);
      const label = document.createElement('label');
      label.className = 'rh-flows-label';
      label.textContent = p.label + (p.kind === 'text' || p.kind === 'textarea' ? '  ({{ }} expressions OK)' : '');
      fieldsEl.append(label, fieldInput(p, node.parameters ? node.parameters[p.key] : undefined));
    }
    if (!(def.params || []).length) {
      const note = document.createElement('p');
      note.className = 'rh-flows-item-meta';
      note.textContent = 'This node has no settings — it works as-is.';
      fieldsEl.appendChild(note);
    }
    const extra = {};
    for (const [k, v] of Object.entries(node.parameters || {})) if (!schemaKeys.has(k)) extra[k] = v;
    $('fb-node-extra').value = Object.keys(extra).length ? JSON.stringify(extra, null, 2) : '';
    $('fb-node-extra').dataset.schemaKeys = JSON.stringify([...schemaKeys]);
  }
  function deleteNode(id) {
    graph = G.removeNode(graph, id);
    selected = null;
    formNodeId = null;
    render();
    say('Step deleted. Press Save to keep the change.');
  }
  $('fb-btn-delete-node').addEventListener('click', () => { if (formNodeId) deleteNode(formNodeId); });
  $('fb-btn-apply-node').addEventListener('click', () => {
    const node = graph.nodes.find((n) => n.id === formNodeId);
    if (!node) return;
    const def = byType.get(node.type) || { params: [] };
    const params = { ...(node.parameters || {}) };
    for (const input of fieldsEl.querySelectorAll('[data-param-key]')) {
      const key = input.dataset.paramKey;
      const kind = input.dataset.paramKind;
      try {
        if (kind === 'boolean') params[key] = input.checked;
        else if (kind === 'json') {
          const raw = input.value.trim();
          if (!raw) delete params[key]; else params[key] = JSON.parse(raw);
        } else if (kind === 'number') {
          const raw = input.value.trim();
          if (!raw) delete params[key]; else params[key] = Number(raw);
        } else if (!input.value) delete params[key];
        else params[key] = input.value;
      } catch {
        say(`"${key}" is not valid JSON — fix it and apply again.`);
        return;
      }
    }
    let extra = {};
    const extraRaw = $('fb-node-extra').value.trim();
    if (extraRaw) {
      try { extra = JSON.parse(extraRaw); } catch { say('Advanced parameters are not valid JSON — fix them and apply again.'); return; }
      if (!extra || typeof extra !== 'object' || Array.isArray(extra)) { say('Advanced parameters must be a JSON object.'); return; }
    }
    const schemaKeys = new Set((def.params || []).map((p) => p.key));
    for (const k of Object.keys(params)) if (!schemaKeys.has(k) && !(k in extra)) delete params[k];
    Object.assign(params, extra);
    graph = G.setNodeParameters(graph, node.id, params);
    graph = G.setNodeDisabled(graph, node.id, $('fb-node-disabled').checked);
    const newName = $('fb-node-name').value.trim();
    if (newName && newName !== node.name) {
      const renamed = G.renameNode(graph, node.id, newName);
      if (renamed.nodes.find((n) => n.id === node.id).name === node.name && newName !== node.name) {
        say(`Name "${newName}" is already used by another step — names must be unique. Settings saved under the old name.`);
      }
      graph = renamed;
    }
    formNodeId = null;
    render();
    say('Step updated. Press Save to keep the changes.');
  });

  // ---------- toolbar actions ----------
  $('fb-btn-save').addEventListener('click', async () => {
    try {
      say('Saving…');
      const data = await apiJson(`/api/flows/${encodeURIComponent(wf.id)}${projectQ}`, {
        method: 'PATCH',
        body: JSON.stringify({ graph, name: nameInput.value.trim() || flowName, change_summary: 'Visual builder update' }),
      });
      flowName = data.workflow.name;
      flowStatus = data.workflow.status;
      savedJson = JSON.stringify(graph);
      say(`Saved (version ${data.workflow.version_num}). Status unchanged: ${flowStatus}.`);
      render();
    } catch (err) {
      say(`Save failed: ${err.message}`);
    }
  });
  $('fb-btn-test').addEventListener('click', async () => {
    try {
      if (isDirty()) { say('Save first — Test Run runs the saved version.'); return; }
      say('Running a dry test…');
      const data = await apiJson(`/api/flows/${encodeURIComponent(wf.id)}/test-run${projectQ}`, {
        method: 'POST',
        body: JSON.stringify({ input: { sample: true } }),
      });
      const status = data.execution?.status || data.result?.status || 'done';
      say(`Test run finished: ${status}. Email/text steps pause as drafts — nothing was sent.`);
    } catch (err) {
      say(`Test run failed: ${err.message}`);
    }
  });
  publishBtn.addEventListener('click', async () => {
    try {
      const action = flowStatus === 'active' ? 'unpublish' : 'publish';
      const data = await apiJson(`/api/flows/${encodeURIComponent(wf.id)}/${action}${projectQ}`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      flowStatus = data.workflow.status;
      render();
      say(flowStatus === 'active' ? 'Flow is now ON — it fires on its trigger.' : 'Flow unpublished — it will not fire.');
    } catch (err) {
      say(`Publish change failed: ${err.message}`);
    }
  });
  window.addEventListener('beforeunload', (ev) => {
    if (isDirty()) { ev.preventDefault(); ev.returnValue = ''; }
  });

  renderPalette();
  render();
  fitView();
})();
