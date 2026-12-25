// Strict-CSP Interactive Visual Editor Controller for RankHub Flows (/static/rankhub-flows.js)
// Zero inline handlers; sends X-CSRF-Token + credentials: 'same-origin' on every mutating call (matches live commit 1cf09cfc).
// Features: SVG Bezier wires, Node Inspector (edit/disable/connect/delete), + Add Step palette,
// Save Flow (PATCH -> auto version snapshot), One-Click Save Assistant Draft, Publish/Unpublish, and Version History.

(function initRankHubFlowsUi() {
  const shell = document.querySelector('.rh-flows-shell');
  if (!shell) return;
  // i18n-es-complete: translations dict carried via data-flow-i18n on views/flows/index.ejs (strict CSP, zero inline script); English key is the fallback.
  let flowI18n = window.RH_FLOW_I18N || {};
  if (shell.dataset && shell.dataset.flowI18n) {
    try { flowI18n = JSON.parse(shell.dataset.flowI18n); window.RH_FLOW_I18N = flowI18n; } catch { /* fallback to English keys */ }
  }
  const t = (s) => (flowI18n && flowI18n[s]) || s;

  const activeNameEl = document.getElementById('active-flow-name');
  const activeStatusEl = document.getElementById('active-flow-status');
  const canvasWrap = document.getElementById('flows-canvas-wrap');
  const wiresSvg = document.getElementById('flows-wires');
  const nodesContainer = document.getElementById('flows-nodes');
  const tracePanel = document.getElementById('flows-trace-panel');
  const traceOutput = document.getElementById('flows-trace-output');
  const btnTestRun = document.getElementById('btn-test-run');
  const btnExportN8n = document.getElementById('btn-export-n8n');
  const btnPublishFlow = document.getElementById('btn-publish-flow');
  const btnVersions = document.getElementById('btn-versions');
  const btnAddStep = document.getElementById('btn-add-step');
  const btnSaveFlow = document.getElementById('btn-save-flow');
  const btnNewFlow = document.getElementById('btn-new-flow');
  const btnOpenImport = document.getElementById('btn-open-import');
  const btnCancelImport = document.getElementById('btn-cancel-import');
  const importDialog = document.getElementById('import-n8n-dialog');
  const importForm = document.getElementById('import-n8n-form');
  const importTextarea = document.getElementById('import-n8n-textarea');
  const assistantForm = document.getElementById('flows-assistant-form');
  const assistantInput = document.getElementById('flows-assistant-input');
  const btnSaveAssistantDraft = document.getElementById('btn-save-assistant-draft');

  const inspectorPanel = document.getElementById('flows-node-inspector');
  const inspectorHeading = document.getElementById('inspector-heading');
  const inspectorName = document.getElementById('inspector-node-name');
  const inspectorNext = document.getElementById('inspector-node-next');
  const inspectorDisabled = document.getElementById('inspector-node-disabled');
  const inspectorParams = document.getElementById('inspector-node-params');
  const btnApplyNode = document.getElementById('btn-apply-node');
  const btnDeleteNode = document.getElementById('btn-delete-node');

  const addStepDialog = document.getElementById('add-step-dialog');
  const addStepForm = document.getElementById('add-step-form');
  const addStepType = document.getElementById('add-step-type');
  const addStepName = document.getElementById('add-step-name');
  const btnCancelAddStep = document.getElementById('btn-cancel-add-step');

  let activeFlow = null;
  let workingGraph = { nodes: [], connections: {} };
  let selectedNodeId = null;
  let lastAssistantDraft = null;
  let lastRunNodeStatuses = new Map();

  function getCsrfToken() {
    const meta = document.querySelector('meta[name="csrf-token"]');
    return meta ? meta.content : '';
  }

  async function apiJson(url, opts = {}) {
    const method = String(opts.method || 'GET').toUpperCase();
    const headers = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      ...(opts.headers || {}),
    };
    if (method !== 'GET' && method !== 'HEAD') {
      const token = getCsrfToken();
      if (token) headers['X-CSRF-Token'] = token;
    }
    const res = await fetch(url, {
      credentials: 'same-origin',
      ...opts,
      method,
      headers,
    });
    return res.json();
  }

  function categoryFromType(type) {
    const prefix = String(type || '').split('.')[0];
    if (prefix === 'trigger' || prefix === 'rankhub' || prefix === 'external' || prefix === 'ai') return prefix;
    return 'logic';
  }

  function drawWires() {
    if (!wiresSvg || !canvasWrap) return;
    wiresSvg.textContent = '';
    const wrapRect = canvasWrap.getBoundingClientRect();
    const cardsByName = new Map();
    nodesContainer.querySelectorAll('.rh-flows-node-card').forEach((el) => {
      cardsByName.set(el.dataset.nodeName, el);
    });

    const svgNS = 'http://www.w3.org/2000/svg';
    for (const [srcName, cfg] of Object.entries(workingGraph.connections || {})) {
      const srcEl = cardsByName.get(srcName);
      if (!srcEl || !Array.isArray(cfg?.main)) continue;
      const srcRect = srcEl.getBoundingClientRect();
      const x1 = srcRect.left - wrapRect.left + srcRect.width / 2;
      const y1 = srcRect.bottom - wrapRect.top;

      cfg.main.forEach((branch) => {
        if (!Array.isArray(branch)) return;
        branch.forEach((edge) => {
          const dstEl = cardsByName.get(edge.node);
          if (!dstEl) return;
          const dstRect = dstEl.getBoundingClientRect();
          const x2 = dstRect.left - wrapRect.left + dstRect.width / 2;
          const y2 = dstRect.top - wrapRect.top;
          const midY = (y1 + y2) / 2;
          const path = document.createElementNS(svgNS, 'path');
          path.setAttribute('class', 'rh-flows-wire-path');
          path.setAttribute('d', `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`);
          wiresSvg.appendChild(path);
        });
      });
    }
  }

  function renderInspector() {
    if (!inspectorPanel) return;
    const node = workingGraph.nodes.find((n) => n.id === selectedNodeId);
    if (!node) {
      inspectorPanel.hidden = true;
      return;
    }
    inspectorPanel.hidden = false;
    inspectorHeading.textContent = `${t('Step Inspector')} · ${node.type}`;
    inspectorName.value = node.name || '';
    inspectorDisabled.checked = Boolean(node.disabled);
    inspectorParams.value = JSON.stringify(node.parameters || {}, null, 2);

    inspectorNext.textContent = '';
    const noneOpt = document.createElement('option');
    noneOpt.value = '';
    noneOpt.textContent = t('— End of branch —');
    inspectorNext.appendChild(noneOpt);

    const currentNext = workingGraph.connections?.[node.name]?.main?.[0]?.[0]?.node || '';
    workingGraph.nodes.forEach((candidate) => {
      if (candidate.id === node.id) return;
      const opt = document.createElement('option');
      opt.value = candidate.name;
      opt.textContent = candidate.name;
      if (candidate.name === currentNext) opt.selected = true;
      inspectorNext.appendChild(opt);
    });
  }

  function renderWorkflowGraph(wf, preserveWorkingGraph = false) {
    activeFlow = wf;
    activeNameEl.textContent = wf.name || t('Untitled Flow');
    activeStatusEl.textContent = wf.status || 'draft';
    activeStatusEl.className = `rh-flows-pill rh-flows-pill-${wf.status || 'draft'}`;
    btnTestRun.disabled = false;
    btnExportN8n.disabled = false;
    const btnOpenBuilder = document.getElementById('btn-open-builder');
    if (btnOpenBuilder) btnOpenBuilder.disabled = false;
    if (btnAddStep) btnAddStep.disabled = false;
    if (btnSaveFlow) btnSaveFlow.disabled = false;
    if (btnPublishFlow) {
      btnPublishFlow.disabled = false;
      btnPublishFlow.textContent = t(wf.status === 'active' ? 'Unpublish' : 'Publish');
    }
    if (btnVersions) btnVersions.disabled = false;

    if (!preserveWorkingGraph) {
      const parsed = typeof wf.graph_json === 'string' ? JSON.parse(wf.graph_json) : (wf.graph || { nodes: [], connections: {} });
      workingGraph = {
        nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
        connections: parsed.connections && typeof parsed.connections === 'object' ? parsed.connections : {},
      };
      selectedNodeId = null;
      lastRunNodeStatuses = new Map();
    }

    nodesContainer.textContent = '';
    if (workingGraph.nodes.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'rh-flows-empty';
      empty.textContent = t('This flow has no steps yet. Tap "+ Add Step" to begin.');
      nodesContainer.appendChild(empty);
      drawWires();
      renderInspector();
      return;
    }

    workingGraph.nodes.forEach((node, idx) => {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'rh-flows-node-card';
      if (node.id === selectedNodeId) card.classList.add('is-selected');
      card.dataset.category = categoryFromType(node.type);
      card.dataset.nodeId = node.id;
      card.dataset.nodeName = node.name || node.id;

      const title = document.createElement('strong');
      title.textContent = `${idx + 1}. ${node.name || node.id}`;

      const meta = document.createElement('span');
      meta.className = 'rh-flows-node-type';
      meta.textContent = node.disabled ? `${node.type} ${t('(disabled)')}` : node.type;

      card.appendChild(title);
      card.appendChild(meta);
      const runSt = lastRunNodeStatuses.get(node.name || node.id);
      if (runSt) {
        const stBadge = document.createElement('span');
        stBadge.className = 'rh-flows-node-badge rh-flows-pill rh-flows-pill-' + (runSt === 'succeeded' ? 'active' : 'draft');
        stBadge.textContent = runSt;
        card.appendChild(stBadge);
      }
      nodesContainer.appendChild(card);
    });

    window.requestAnimationFrame(drawWires);
    renderInspector();
  }

  async function loadFlowById(id) {
    const data = await apiJson(`/api/flows/${encodeURIComponent(id)}`);
    if (data && data.ok && data.workflow) {
      renderWorkflowGraph(data.workflow);
    }
  }

  shell.addEventListener('click', async (ev) => {
    const nodeCard = ev.target.closest('.rh-flows-node-card');
    if (nodeCard && activeFlow) {
      selectedNodeId = nodeCard.dataset.nodeId;
      renderWorkflowGraph(activeFlow, true);
      return;
    }

    const selectBtn = ev.target.closest('.js-select-flow');
    if (selectBtn) {
      await loadFlowById(selectBtn.dataset.flowId);
      return;
    }

    const cloneBtn = ev.target.closest('.js-clone-template');
    if (cloneBtn) {
      const data = await apiJson('/api/flows', {
        method: 'POST',
        body: JSON.stringify({ template_key: cloneBtn.dataset.templateKey }),
      });
      if (data && data.ok && data.workflow) {
        renderWorkflowGraph(data.workflow);
        window.location.reload();
      }
      return;
    }

    const routineBtn = ev.target.closest('.js-install-routine');
    if (routineBtn) {
      const data = await apiJson(`/api/flows/routines/${encodeURIComponent(routineBtn.dataset.routineKey)}/install`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (data && data.ok) window.location.reload();
      return;
    }

    const runBtn = ev.target.closest('.js-run-routine');
    if (runBtn) {
      const card = runBtn.closest('.rh-flows-routine') || runBtn.parentElement;
      let status = card ? card.querySelector('.rh-flows-run-status') : null;
      if (card && !status) {
        status = document.createElement('span');
        status.className = 'rh-flows-run-status';
        status.setAttribute('role', 'status');
        card.appendChild(status);
      }
      const label = runBtn.textContent;
      runBtn.disabled = true;
      runBtn.textContent = 'Running…';
      const data = await apiJson(`/api/flows/routines/${encodeURIComponent(runBtn.dataset.routineKey)}/run`, {
        method: 'POST',
        body: JSON.stringify({}),
      }).catch(() => null);
      if (data && data.ok) {
        if (status) status.textContent = `Sweep finished: ${data.recorded ?? 0} findings recorded, ${data.resolved ?? 0} resolved. Refreshing…`;
        setTimeout(() => window.location.reload(), 1500);
      } else {
        if (status) status.textContent = 'The sweep could not finish. Try again in a moment.';
        runBtn.disabled = false;
        runBtn.textContent = label;
      }
      return;
    }

    const approveBtn = ev.target.closest('.js-approve-btn');
    if (approveBtn) {
      const id = approveBtn.dataset.id;
      const decision = approveBtn.dataset.decision;
      const data = await apiJson(`/api/flows/approvals/${encodeURIComponent(id)}/decide`, {
        method: 'POST',
        body: JSON.stringify({ decision }),
      });
      if (data && data.ok) {
        const card = approveBtn.closest('.rh-flows-approval-item');
        if (card) card.remove();
      }
    }
  });

  if (btnApplyNode) {
    btnApplyNode.addEventListener('click', () => {
      const node = workingGraph.nodes.find((n) => n.id === selectedNodeId);
      if (!node || !activeFlow) return;
      try {
        const parsedParams = JSON.parse(inspectorParams.value || '{}');
        const oldName = node.name;
        const newName = inspectorName.value.trim() || oldName;
        node.name = newName;
        node.disabled = Boolean(inspectorDisabled.checked);
        node.parameters = parsedParams;

        if (oldName !== newName && workingGraph.connections[oldName]) {
          workingGraph.connections[newName] = workingGraph.connections[oldName];
          delete workingGraph.connections[oldName];
        }
        const nextName = inspectorNext.value;
        if (nextName) {
          workingGraph.connections[newName] = { main: [[{ node: nextName, type: 'main', index: 0 }]] };
        } else {
          delete workingGraph.connections[newName];
        }
        renderWorkflowGraph(activeFlow, true);
      } catch (err) {
        tracePanel.hidden = false;
        traceOutput.textContent = `${t('Invalid JSON parameters:')} ${err.message}`;
      }
    });
  }

  if (btnDeleteNode) {
    btnDeleteNode.addEventListener('click', () => {
      if (!activeFlow || !selectedNodeId) return;
      const target = workingGraph.nodes.find((n) => n.id === selectedNodeId);
      if (!target) return;
      workingGraph.nodes = workingGraph.nodes.filter((n) => n.id !== selectedNodeId);
      delete workingGraph.connections[target.name];
      selectedNodeId = null;
      renderWorkflowGraph(activeFlow, true);
    });
  }

  if (btnAddStep && addStepDialog) {
    btnAddStep.addEventListener('click', () => {
      if (typeof addStepDialog.showModal === 'function') addStepDialog.showModal();
    });
  }

  if (btnCancelAddStep && addStepDialog) {
    btnCancelAddStep.addEventListener('click', () => {
      if (typeof addStepDialog.close === 'function') addStepDialog.close();
    });
  }

  if (addStepForm) {
    addStepForm.addEventListener('submit', (ev) => {
      ev.preventDefault();
      if (!activeFlow) return;
      const type = addStepType.value;
      const label = addStepName.value.trim() || type.split('.')[1] || t('New Step');
      const newId = `n_${Date.now()}`;
      const prevNode = workingGraph.nodes[workingGraph.nodes.length - 1];
      workingGraph.nodes.push({
        id: newId,
        name: label,
        type,
        position: [80, 140 + workingGraph.nodes.length * 100],
        parameters: {},
      });
      if (prevNode) {
        workingGraph.connections[prevNode.name] = { main: [[{ node: label, type: 'main', index: 0 }]] };
      }
      selectedNodeId = newId;
      addStepName.value = '';
      if (typeof addStepDialog.close === 'function') addStepDialog.close();
      renderWorkflowGraph(activeFlow, true);
    });
  }

  if (btnSaveFlow) {
    btnSaveFlow.addEventListener('click', async () => {
      if (!activeFlow) return;
      const data = await apiJson(`/api/flows/${encodeURIComponent(activeFlow.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ graph: workingGraph, change_summary: 'Visual canvas update' }),
      });
      if (data && data.ok && data.workflow) {
        renderWorkflowGraph(data.workflow);
        tracePanel.hidden = false;
        traceOutput.textContent = JSON.stringify({ saved: true, version_num: data.workflow.version_num }, null, 2);
      }
    });
  }

  if (assistantForm && assistantInput) {
    assistantForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const prompt = assistantInput.value.trim();
      if (!prompt) return;
      const data = await apiJson('/api/flows/assistant', {
        method: 'POST',
        body: JSON.stringify({ prompt }),
      });
      lastAssistantDraft = data?.assistant?.draft_workflow || null;
      if (btnSaveAssistantDraft) btnSaveAssistantDraft.hidden = !lastAssistantDraft;
      tracePanel.hidden = false;
      traceOutput.textContent = JSON.stringify(data, null, 2);
    });
  }

  if (btnSaveAssistantDraft) {
    btnSaveAssistantDraft.addEventListener('click', async () => {
      if (!lastAssistantDraft) return;
      const data = await apiJson('/api/flows', {
        method: 'POST',
        body: JSON.stringify(lastAssistantDraft),
      });
      if (data && data.ok && data.workflow) {
        btnSaveAssistantDraft.hidden = true;
        renderWorkflowGraph(data.workflow);
      }
    });
  }

  if (btnPublishFlow) {
    btnPublishFlow.addEventListener('click', async () => {
      if (!activeFlow) return;
      const action = activeFlow.status === 'active' ? 'unpublish' : 'publish';
      const data = await apiJson(`/api/flows/${encodeURIComponent(activeFlow.id)}/${action}`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (data && data.ok && data.workflow) {
        renderWorkflowGraph(data.workflow);
      }
    });
  }

  if (btnVersions) {
    btnVersions.addEventListener('click', async () => {
      if (!activeFlow) return;
      const data = await apiJson(`/api/flows/${encodeURIComponent(activeFlow.id)}/versions`);
      tracePanel.hidden = false;
      traceOutput.textContent = JSON.stringify(data, null, 2);
    });
  }

  if (btnNewFlow) {
    btnNewFlow.addEventListener('click', async () => {
      const data = await apiJson('/api/flows', {
        method: 'POST',
        body: JSON.stringify({
          name: 'New Draft Flow',
          trigger_kind: 'manual',
          graph: {
            nodes: [{ id: 'n_start', name: 'Manual Run', type: 'trigger.manual', position: [80, 140], parameters: {} }],
            connections: {},
          },
        }),
      });
      if (data && data.ok && data.workflow) {
        renderWorkflowGraph(data.workflow);
      }
    });
  }

  if (btnTestRun) {
    const btnOpenBuilderEl = document.getElementById('btn-open-builder');
    if (btnOpenBuilderEl) {
      btnOpenBuilderEl.addEventListener('click', () => {
        if (!activeFlow) return;
        const qs = new URLSearchParams(window.location.search);
        const project = qs.get('project');
        window.location.href = `/flows/build/${encodeURIComponent(activeFlow.id)}${project ? `?project=${encodeURIComponent(project)}` : ''}`;
      });
    }
    btnTestRun.addEventListener('click', async () => {
      if (!activeFlow) return;
      const data = await apiJson(`/api/flows/${encodeURIComponent(activeFlow.id)}/test-run`, {
        method: 'POST',
        body: JSON.stringify({ input: { sample: true } }),
      });
      const traceMap = data?.execution?.node_trace || data?.node_trace || {};
      lastRunNodeStatuses = new Map();
      for (const [nName, info] of Object.entries(traceMap)) {
        lastRunNodeStatuses.set(nName, info?.status || 'succeeded');
      }
      renderWorkflowGraph(activeFlow, true);
      tracePanel.hidden = false;
      traceOutput.textContent = JSON.stringify(data, null, 2);
    });
  }

  if (btnExportN8n) {
    btnExportN8n.addEventListener('click', async () => {
      if (!activeFlow) return;
      const data = await apiJson(`/api/flows/${encodeURIComponent(activeFlow.id)}/export-n8n`);
      if (data && data.ok && data.n8n_workflow) {
        tracePanel.hidden = false;
        traceOutput.textContent = JSON.stringify(data.n8n_workflow, null, 2);
      }
    });
  }

  if (btnOpenImport && importDialog) {
    btnOpenImport.addEventListener('click', () => {
      if (typeof importDialog.showModal === 'function') importDialog.showModal();
    });
  }

  if (btnCancelImport && importDialog) {
    btnCancelImport.addEventListener('click', () => {
      if (typeof importDialog.close === 'function') importDialog.close();
    });
  }

  if (importForm) {
    importForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        const parsed = JSON.parse(importTextarea.value);
        const data = await apiJson('/api/flows/import-n8n', {
          method: 'POST',
          body: JSON.stringify({ workflow: parsed }),
        });
        if (data && data.ok && data.workflow) {
          if (typeof importDialog.close === 'function') importDialog.close();
          renderWorkflowGraph(data.workflow);
          tracePanel.hidden = false;
          traceOutput.textContent = JSON.stringify(
            { imported: true, unsupported_nodes: data.unsupported_nodes || [] },
            null,
            2
          );
        }
      } catch (err) {
        tracePanel.hidden = false;
        traceOutput.textContent = `${t('Import failed:')} ${err.message}`;
      }
    });
  }
  // ======================== 6-TAB WORKSPACE CONTROLLER ========================
  const tabBtns = shell.querySelectorAll('.js-tab-btn');
  const tabPanels = shell.querySelectorAll('[data-tab-panel]');
  const execListEl = document.getElementById('flows-executions-list');
  const chkAutoRefresh = document.getElementById('chk-auto-refresh');
  const btnRefreshExecs = document.getElementById('btn-refresh-execs');
  const btnRunEval = document.getElementById('btn-run-eval');
  const evalInput = document.getElementById('eval-dataset-input');
  const scheduleForm = document.getElementById('flows-schedule-form');
  const scheduleCronInput = document.getElementById('schedule-cron-input');
  const btnTickSchedules = document.getElementById('btn-tick-schedules');
  const agentForm = document.getElementById('flows-agent-form');
  const agentNameInput = document.getElementById('agent-name-input');
  const agentPromptInput = document.getElementById('agent-prompt-input');
  const agentsListEl = document.getElementById('flows-agents-list');
  const credForm = document.getElementById('flows-cred-form');
  const credNameInput = document.getElementById('cred-name-input');
  const credSecretInput = document.getElementById('cred-secret-input');
  const credsListEl = document.getElementById('flows-creds-list');
  const btnExportBundle = document.getElementById('btn-export-bundle');
  let autoRefreshTimer = null;

  function showTrace(obj) {
    tracePanel.hidden = false;
    traceOutput.textContent = JSON.stringify(obj, null, 2);
  }

  async function refreshExecutions() {
    if (!activeFlow || !execListEl) return;
    const data = await apiJson(`/api/flows/${encodeURIComponent(activeFlow.id)}/executions`);
    execListEl.textContent = '';
    const rows = data?.executions || [];
    if (!rows.length) {
      const p = document.createElement('p');
      p.className = 'rh-flows-empty';
      p.textContent = t('No executions recorded yet for this flow.');
      execListEl.appendChild(p);
      return;
    }
    rows.forEach((ex) => {
      const item = document.createElement('div');
      item.className = 'rh-flows-approval-item';
      const info = document.createElement('div');
      const strong = document.createElement('strong');
      strong.textContent = `${t('Run')} #${ex.id} (${ex.trigger_source}) · ${ex.duration_ms}ms`;
      const pill = document.createElement('span');
      pill.className = `rh-flows-pill rh-flows-pill-${ex.status}`;
      pill.textContent = ex.status;
      info.appendChild(strong);
      info.appendChild(document.createTextNode(' '));
      info.appendChild(pill);
      const replayBtn = document.createElement('button');
      replayBtn.type = 'button';
      replayBtn.className = 'rh-flows-btn rh-flows-btn-secondary js-replay-exec';
      replayBtn.dataset.execId = String(ex.id);
      replayBtn.textContent = t('Replay');
      item.appendChild(info);
      item.appendChild(replayBtn);
      execListEl.appendChild(item);
    });
  }

  async function refreshAgents() {
    if (!agentsListEl) return;
    const data = await apiJson('/api/flows/agents?include_archived=1');
    agentsListEl.textContent = '';
    (data?.agents || []).forEach((ag) => {
      const li = document.createElement('li');
      li.className = 'rh-flows-approval-item';
      const title = document.createElement('strong');
      title.textContent = `${ag.name} (${ag.status})`;
      const actions = document.createElement('div');
      actions.className = 'rh-flows-approval-actions';
      ['publish', 'run', 'archive', 'restore'].forEach((act) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'rh-flows-btn rh-flows-btn-ghost js-agent-action';
        b.dataset.agentId = String(ag.id);
        b.dataset.action = act;
        b.textContent = act;
        actions.appendChild(b);
      });
      li.appendChild(title);
      li.appendChild(actions);
      agentsListEl.appendChild(li);
    });
  }

  async function refreshCredentials() {
    if (!credsListEl) return;
    const data = await apiJson('/api/flows/credentials');
    credsListEl.textContent = '';
    (data?.credentials || []).forEach((c) => {
      const li = document.createElement('li');
      li.className = 'rh-flows-approval-item';
      const title = document.createElement('strong');
      title.textContent = `${c.name} [${c.masked_preview || '***'}]`;
      const rev = document.createElement('button');
      rev.type = 'button';
      rev.className = 'rh-flows-btn rh-flows-btn-ghost js-revoke-cred';
      rev.dataset.credId = String(c.id);
      rev.textContent = t('Revoke');
      li.appendChild(title);
      li.appendChild(rev);
      credsListEl.appendChild(li);
    });
  }

  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      tabBtns.forEach((b) => b.classList.toggle('is-active', b === btn));
      tabPanels.forEach((p) => { p.hidden = p.dataset.tabPanel !== target; });
      if (target === 'executions') refreshExecutions();
      if (target === 'agents') refreshAgents();
      if (target === 'credentials') refreshCredentials();
    });
  });

  if (btnRefreshExecs) btnRefreshExecs.addEventListener('click', refreshExecutions);
  if (chkAutoRefresh) {
    chkAutoRefresh.addEventListener('change', () => {
      if (autoRefreshTimer) { clearInterval(autoRefreshTimer); autoRefreshTimer = null; }
      if (chkAutoRefresh.checked) autoRefreshTimer = setInterval(refreshExecutions, 10000);
    });
  }

  if (btnRunEval && evalInput) {
    btnRunEval.addEventListener('click', async () => {
      if (!activeFlow) return;
      const dataset = JSON.parse(evalInput.value || '[]');
      const data = await apiJson(`/api/flows/${encodeURIComponent(activeFlow.id)}/eval-runs`, {
        method: 'POST',
        body: JSON.stringify({ dataset }),
      });
      showTrace(data);
    });
  }

  if (scheduleForm && scheduleCronInput) {
    scheduleForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!activeFlow) return;
      const data = await apiJson(`/api/flows/${encodeURIComponent(activeFlow.id)}/schedule`, {
        method: 'POST',
        body: JSON.stringify({ cron_expr: scheduleCronInput.value }),
      });
      showTrace(data);
    });
  }

  if (btnTickSchedules) {
    btnTickSchedules.addEventListener('click', async () => {
      const data = await apiJson('/api/flows/schedules/tick', { method: 'POST', body: JSON.stringify({}) });
      showTrace(data);
    });
  }

  if (agentForm && agentNameInput && agentPromptInput) {
    agentForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const data = await apiJson('/api/flows/agents', {
        method: 'POST',
        body: JSON.stringify({ name: agentNameInput.value.trim(), system_prompt: agentPromptInput.value.trim() }),
      });
      agentNameInput.value = '';
      agentPromptInput.value = '';
      showTrace(data);
      refreshAgents();
    });
  }

  if (credForm && credNameInput && credSecretInput) {
    credForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const data = await apiJson('/api/flows/credentials', {
        method: 'POST',
        body: JSON.stringify({ name: credNameInput.value.trim(), payload: { token: credSecretInput.value } }),
      });
      credNameInput.value = '';
      credSecretInput.value = '';
      showTrace(data);
      refreshCredentials();
    });
  }

  if (btnExportBundle) {
    btnExportBundle.addEventListener('click', async () => {
      const data = await apiJson('/api/flows/bundle/export');
      showTrace(data);
    });
  }

  shell.addEventListener('click', async (ev) => {
    const replayBtn = ev.target.closest('.js-replay-exec');
    if (replayBtn) {
      const data = await apiJson(`/api/flows/executions/${encodeURIComponent(replayBtn.dataset.execId)}/replay`, { method: 'POST', body: '{}' });
      showTrace(data);
      refreshExecutions();
      return;
    }
    const agBtn = ev.target.closest('.js-agent-action');
    if (agBtn) {
      const data = await apiJson(`/api/flows/agents/${encodeURIComponent(agBtn.dataset.agentId)}/${agBtn.dataset.action}`, { method: 'POST', body: JSON.stringify({ input: { sample: true } }) });
      showTrace(data);
      refreshAgents();
      return;
    }
    const credBtn = ev.target.closest('.js-revoke-cred');
    if (credBtn) {
      const data = await apiJson(`/api/flows/credentials/${encodeURIComponent(credBtn.dataset.credId)}`, { method: 'DELETE' });
      showTrace(data);
      refreshCredentials();
    }
  });


  // Wave 7: Data Tables, Variables ($vars), and Insights tab controllers
  const tableForm = document.getElementById('flows-table-form');
  const tableKeyInput = document.getElementById('table-key-input');
  const tablesList = document.getElementById('flows-tables-list');
  const btnRefreshTables = document.getElementById('btn-refresh-tables');
  const varForm = document.getElementById('flows-var-form');
  const varKeyInput = document.getElementById('var-key-input');
  const varValInput = document.getElementById('var-val-input');
  const varsList = document.getElementById('flows-vars-list');
  const btnRefreshInsights = document.getElementById('btn-refresh-insights');
  const insightsOut = document.getElementById('flows-insights-output');

  async function refreshTables() {
    if (!tablesList) return;
    const data = await apiJson('/api/flows/tables');
    tablesList.textContent = '';
    for (const t of data?.tables || []) {
      const li = document.createElement('li');
      li.className = 'rh-flows-list-btn';
      li.textContent = t.table_key + ' (' + (t.row_count ?? 0) + ' rows)';
      tablesList.appendChild(li);
    }
  }

  async function refreshVars() {
    if (!varsList) return;
    const data = await apiJson('/api/flows/variables');
    varsList.textContent = '';
    for (const v of data?.variables || []) {
      const li = document.createElement('li');
      li.className = 'rh-flows-list-btn';
      li.textContent = '$vars.' + v.var_key + ' = ' + v.var_value;
      varsList.appendChild(li);
    }
  }

  async function refreshInsights() {
    if (!insightsOut) return;
    const data = await apiJson('/api/flows/insights');
    insightsOut.textContent = JSON.stringify(data?.insights || data, null, 2);
  }

  if (tableForm) {
    tableForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const key = tableKeyInput?.value?.trim();
      if (!key) return;
      await apiJson('/api/flows/tables', { method: 'POST', body: JSON.stringify({ table_key: key, display_name: key }) });
      if (tableKeyInput) tableKeyInput.value = '';
      await refreshTables();
    });
  }
  if (btnRefreshTables) btnRefreshTables.addEventListener('click', refreshTables);

  if (varForm) {
    varForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const var_key = varKeyInput?.value?.trim();
      const var_value = varValInput?.value ?? '';
      if (!var_key) return;
      await apiJson('/api/flows/variables', { method: 'POST', body: JSON.stringify({ var_key, var_value }) });
      if (varKeyInput) varKeyInput.value = '';
      if (varValInput) varValInput.value = '';
      await refreshVars();
    });
  }
  if (btnRefreshInsights) btnRefreshInsights.addEventListener('click', refreshInsights);


  // Wave 9: Strict-CSP Pointer Drag-and-Drop Reordering on Canvas (redraws SVG Bezier wires live)
  let draggingNodeId = null;
  if (nodesContainer) {
    nodesContainer.dataset.dragMode = 'rh-flows-drag-enabled';
    nodesContainer.addEventListener('pointerdown', (ev) => {
      const card = ev.target.closest('.rh-flows-node-card');
      if (!card || !activeFlow) return;
      draggingNodeId = card.dataset.nodeId;
    });
    nodesContainer.addEventListener('pointerup', (ev) => {
      if (!draggingNodeId || !activeFlow) return;
      const targetCard = ev.target.closest('.rh-flows-node-card');
      if (targetCard && targetCard.dataset.nodeId !== draggingNodeId) {
        const fromIdx = workingGraph.nodes.findIndex((n) => n.id === draggingNodeId);
        const toIdx = workingGraph.nodes.findIndex((n) => n.id === targetCard.dataset.nodeId);
        if (fromIdx !== -1 && toIdx !== -1) {
          const [moved] = workingGraph.nodes.splice(fromIdx, 1);
          workingGraph.nodes.splice(toIdx, 0, moved);
          renderWorkflowGraph(activeFlow, true);
        }
      }
      draggingNodeId = null;
    });
  }

})();
