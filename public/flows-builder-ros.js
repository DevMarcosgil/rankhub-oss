// public/flows-builder-ros.js — ROS (mobile) builder for RankHub Flows
// (2026-12-15). Same stored graph, same PATCH save, same publish/test-run
// endpoints as the Classic canvas — a flow built here opens identically on
// desktop and vice versa. Canvas supports pan/zoom and drag-to-move; taps
// select a step and open the settings sheet below the canvas, where the
// step's fields (registry `params` schema + Advanced JSON for anything the
// schema does not cover) and its connections (one checkbox list per output)
// are edited. Saving never changes the flow's status.
(function initRosFlowsBuilder() {
  const dataEl = document.getElementById('fbr-data');
  const G = window.FlowsGraph;
  if (!dataEl || !G) return;
  let model;
  try { model = JSON.parse(dataEl.textContent || '{}'); } catch { return; }

  const wf = model.workflow || {};
  const catalog = model.catalog || [];
  const byType = new Map(catalog.map((n) => [n.type, n]));
  const projectQ = model.projectId ? `?project=${encodeURIComponent(model.projectId)}` : '';
  const $ = (id) => document.getElementById(id);
  const canvas = $('fbr-canvas');
  const world = $('fbr-world');
  const wires = $('fbr-wires');
  const nodesEl = $('fbr-nodes');
  const statusLine = $('fbr-status-line');
  const nameInput = $('fbr-flow-name');
  const statusPill = $('fbr-flow-status');
  const publishBtn = $('fbr-btn-publish');
  if (!canvas || !world || !wires || !nodesEl) return;

  let graph = G.normalizeGraph(wf.graph || { nodes: [], connections: {} });
  let savedJson = JSON.stringify(graph);
  let flowName = wf.name || 'Untitled Flow';
  let flowStatus = wf.status || 'draft';
  let selectedId = null;
  let view = { x: 10, y: 10, k: 0.85 };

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

  // ---------- add-step picker ----------
  const addSelect = $('fbr-add-select');
  for (const group of G.paletteGroups(catalog)) {
    const og = document.createElement('optgroup');
    og.label = group.label;
    for (const n of group.nodes) {
      const o = document.createElement('option');
      o.value = n.type;
      o.textContent = n.label;
      og.appendChild(o);
    }
    addSelect.appendChild(og);
  }
  $('fbr-btn-add').addEventListener('click', () => {
    const def = byType.get(addSelect.value);
    if (!def) return;
    graph = G.addNode(graph, { type: def.type, label: def.label });
    selectedId = graph.nodes[graph.nodes.length - 1].id;
    render(true);
    say(`Added ${def.label}. Set its connections below, then Save.`);
  });

  // ---------- canvas ----------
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
  function render(forceSheet = false) {
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
    nodesEl.innerHTML = '';
    wires.innerHTML = '';
    let maxX = 0; let maxY = 0;
    for (const node of graph.nodes) {
      maxX = Math.max(maxX, node.position[0] + G.NODE_W + 80);
      maxY = Math.max(maxY, node.position[1] + G.NODE_H + 80);
      const def = byType.get(node.type) || { label: node.type };
      const card = document.createElement('article');
      card.className = 'fb-node' + (node.disabled ? ' is-disabled' : '') + (selectedId === node.id ? ' is-selected' : '');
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
      path.setAttribute('class', 'fb-wire');
      wires.appendChild(path);
    }
    if (publishBtn) publishBtn.textContent = flowStatus === 'active' ? 'Unpublish' : 'Publish';
    if (statusPill) { statusPill.textContent = flowStatus; statusPill.className = `rh-flows-pill rh-flows-pill-${flowStatus}`; }
    renderSheet(forceSheet);
  }
  function fitView() {
    if (!graph.nodes.length) { view = { x: 10, y: 10, k: 0.85 }; render(); return; }
    const rect = canvas.getBoundingClientRect();
    let maxX = 0; let maxY = 0; let minX = Infinity; let minY = Infinity;
    for (const n of graph.nodes) {
      minX = Math.min(minX, n.position[0]); minY = Math.min(minY, n.position[1]);
      maxX = Math.max(maxX, n.position[0] + G.NODE_W); maxY = Math.max(maxY, n.position[1] + G.NODE_H);
    }
    const k = Math.min(1, (rect.width - 24) / Math.max(1, maxX - minX), (rect.height - 24) / Math.max(1, maxY - minY));
    view = { k: Math.max(0.25, k), x: 12 - minX * k, y: 12 - minY * k };
    render();
  }
  $('fbr-btn-fit').addEventListener('click', fitView);
  $('fbr-btn-zoom-in').addEventListener('click', () => { view.k = Math.min(2, view.k * 1.2); render(); });
  $('fbr-btn-zoom-out').addEventListener('click', () => { view.k = Math.max(0.25, view.k / 1.2); render(); });

  function toWorld(ev) {
    const rect = canvas.getBoundingClientRect();
    return { x: (ev.clientX - rect.left - view.x) / view.k, y: (ev.clientY - rect.top - view.y) / view.k };
  }
  let drag = null;
  canvas.addEventListener('pointerdown', (ev) => {
    const card = ev.target.closest('.fb-node');
    if (card) {
      const node = graph.nodes.find((n) => n.id === card.dataset.nodeId);
      if (!node) return;
      const w = toWorld(ev);
      drag = { kind: 'move', id: node.id, dx: w.x - node.position[0], dy: w.y - node.position[1], moved: false };
      canvas.setPointerCapture(ev.pointerId);
    } else {
      drag = { kind: 'pan', startX: ev.clientX, startY: ev.clientY, vx: view.x, vy: view.y };
      canvas.setPointerCapture(ev.pointerId);
    }
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (!drag) return;
    if (drag.kind === 'pan') {
      view.x = drag.vx + (ev.clientX - drag.startX);
      view.y = drag.vy + (ev.clientY - drag.startY);
      render();
    } else {
      const w = toWorld(ev);
      drag.moved = true;
      graph = G.moveNode(graph, drag.id, w.x - drag.dx, w.y - drag.dy);
      render();
    }
  });
  canvas.addEventListener('pointerup', () => {
    if (drag && drag.kind === 'move' && !drag.moved) {
      selectedId = drag.id;
      render(true);
      document.getElementById('fbr-sheet').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    drag = null;
  });

  // ---------- settings sheet ----------
  const sheetBody = $('fbr-sheet-body');
  const sheetEmpty = $('fbr-sheet-empty');
  const fieldsEl = $('fbr-node-fields');
  const connectsEl = $('fbr-connects');
  let formNodeId = null;
  function fieldInput(def, value) {
    let el;
    if (def.kind === 'select') {
      el = document.createElement('select');
      el.className = 'rh-flows-input';
      const blank = document.createElement('option');
      blank.value = ''; blank.textContent = '—';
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
  function renderSheet(force = false) {
    const node = selectedId ? graph.nodes.find((n) => n.id === selectedId) : null;
    if (!node) {
      sheetBody.hidden = true;
      sheetEmpty.hidden = false;
      formNodeId = null;
      return;
    }
    if (formNodeId === node.id && !force) return;
    formNodeId = node.id;
    sheetBody.hidden = false;
    sheetEmpty.hidden = true;
    $('fbr-node-name').value = node.name;
    const def = byType.get(node.type) || { label: node.type, params: [], outputs: ['main'] };
    $('fbr-node-type').textContent = `${def.label || node.type} · ${node.type}`;
    $('fbr-node-disabled').checked = Boolean(node.disabled);
    fieldsEl.innerHTML = '';
    const schemaKeys = new Set();
    for (const p of def.params || []) {
      schemaKeys.add(p.key);
      const label = document.createElement('label');
      label.className = 'rh-flows-label';
      label.textContent = p.label;
      fieldsEl.append(label, fieldInput(p, node.parameters ? node.parameters[p.key] : undefined));
    }
    if (!(def.params || []).length) {
      const note = document.createElement('p');
      note.className = 'rh-flows-item-meta';
      note.textContent = 'This step has no settings — it works as-is.';
      fieldsEl.appendChild(note);
    }
    const extra = {};
    for (const [k, v] of Object.entries(node.parameters || {})) if (!schemaKeys.has(k)) extra[k] = v;
    $('fbr-node-extra').value = Object.keys(extra).length ? JSON.stringify(extra, null, 2) : '';
    // connections: one checkbox list per output
    connectsEl.innerHTML = '';
    const outs = (def.outputs && def.outputs.length) ? def.outputs : ['main'];
    const current = G.edges(graph).filter((e) => e.from === node.name);
    outs.forEach((outName, outputIndex) => {
      const h = document.createElement('h4');
      h.className = 'fb-connect-head';
      h.textContent = outs.length > 1 ? `Output: ${outName}` : 'Sends output to';
      connectsEl.appendChild(h);
      for (const other of graph.nodes) {
        if (other.id === node.id) continue;
        const row = document.createElement('label');
        row.className = 'rh-flows-check-row';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = current.some((e) => e.to === other.name && e.outputIndex === outputIndex);
        cb.addEventListener('change', () => {
          graph = cb.checked
            ? G.connect(graph, node.name, other.name, outputIndex)
            : G.disconnect(graph, node.name, other.name, outputIndex);
          render();
          say(cb.checked ? `Connected ${node.name} → ${other.name}.` : `Disconnected ${node.name} → ${other.name}.`);
        });
        const span = document.createElement('span');
        span.textContent = other.name;
        row.append(cb, span);
        connectsEl.appendChild(row);
      }
    });
  }
  $('fbr-btn-delete-node').addEventListener('click', () => {
    if (!formNodeId) return;
    graph = G.removeNode(graph, formNodeId);
    selectedId = null;
    formNodeId = null;
    render(true);
    say('Step deleted. Press Save to keep the change.');
  });
  $('fbr-btn-apply-node').addEventListener('click', () => {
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
    const extraRaw = $('fbr-node-extra').value.trim();
    if (extraRaw) {
      try { extra = JSON.parse(extraRaw); } catch { say('Advanced parameters are not valid JSON.'); return; }
      if (!extra || typeof extra !== 'object' || Array.isArray(extra)) { say('Advanced parameters must be a JSON object.'); return; }
    }
    const schemaKeys = new Set((def.params || []).map((p) => p.key));
    for (const k of Object.keys(params)) if (!schemaKeys.has(k) && !(k in extra)) delete params[k];
    Object.assign(params, extra);
    graph = G.setNodeParameters(graph, node.id, params);
    graph = G.setNodeDisabled(graph, node.id, $('fbr-node-disabled').checked);
    const newName = $('fbr-node-name').value.trim();
    if (newName && newName !== node.name) graph = G.renameNode(graph, node.id, newName);
    formNodeId = null;
    render(true);
    say('Step updated. Press Save to keep the changes.');
  });

  // ---------- toolbar ----------
  $('fbr-btn-save').addEventListener('click', async () => {
    try {
      say('Saving…');
      const data = await apiJson(`/api/flows/${encodeURIComponent(wf.id)}${projectQ}`, {
        method: 'PATCH',
        body: JSON.stringify({ graph, name: nameInput.value.trim() || flowName, change_summary: 'Visual builder update (ROS)' }),
      });
      flowName = data.workflow.name;
      flowStatus = data.workflow.status;
      savedJson = JSON.stringify(graph);
      render();
      say(`Saved (version ${data.workflow.version_num}). Status unchanged: ${flowStatus}.`);
    } catch (err) {
      say(`Save failed: ${err.message}`);
    }
  });
  $('fbr-btn-test').addEventListener('click', async () => {
    try {
      if (isDirty()) { say('Save first — Test Run runs the saved version.'); return; }
      say('Running a dry test…');
      const data = await apiJson(`/api/flows/${encodeURIComponent(wf.id)}/test-run${projectQ}`, {
        method: 'POST',
        body: JSON.stringify({ input: { sample: true } }),
      });
      say(`Test run finished: ${data.execution?.status || data.result?.status || 'done'}. Nothing was sent.`);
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
      say(flowStatus === 'active' ? 'Flow is now ON.' : 'Flow unpublished.');
    } catch (err) {
      say(`Publish change failed: ${err.message}`);
    }
  });
  window.addEventListener('beforeunload', (ev) => {
    if (isDirty()) { ev.preventDefault(); ev.returnValue = ''; }
  });

  render();
  fitView();
})();
