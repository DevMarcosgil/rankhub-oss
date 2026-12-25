// public/workflow-builder.js — the workflow canvas editor on /crm/workflows (builder tab), 2026-10-17.
// Trigger and steps as a vertical flow, "+" on every connector (a searchable picker built from the engine's own
// catalogue), a drawer for the clicked step's real settings, If/Else and "wait with a timeout" drawn as branches,
// delete / move / skip a step, undo and redo. It edits the SAME definition the form builder edits (see
// public/workflow-graph.js); Save posts it to action=save-builder, which runs the server's validateDefinition.
// Own code, no library, no color literals (CSS tokens only; the styles live in views/tools/crm-workflows.ejs).
(() => {
  const root = document.querySelector('[data-wf-builder]');
  const dataEl = document.getElementById('wf-builder-data');
  const G = window.WFGraph;
  if (!root || !dataEl || !G) return;
  let model;
  try { model = JSON.parse(dataEl.textContent || '{}'); } catch { return; }
  const WFI = window.RH_WF_I18N || {}; // i18n-es-residual: page-localized chrome strings (English fallback)
  const wt = (s) => WFI[s] || s;
  const canEdit = root.dataset.canEdit === '1';
  const flow = root.querySelector('[data-wf-flow]');
  const panel = root.querySelector('[data-wf-panel]');
  const statusEl = root.querySelector('[data-wf-status]');
  const bar = {
    undo: root.querySelector('[data-wf-undo]'), redo: root.querySelector('[data-wf-redo]'), save: root.querySelector('[data-wf-save]'),
    publish: root.querySelector('[data-wf-publish]'), dirty: root.querySelector('[data-wf-dirty]'), problems: root.querySelector('[data-wf-problems]'),
  };
  const actionByKey = new Map(model.catalogue.actions.map((a) => [a.key, a]));
  const triggerByKey = new Map(model.catalogue.triggers.map((t) => [t.key, t]));
  const lk = model.lookups || {};
  const w44 = model.w44 || {}; // W4.4: present only when one of its flags is on
  let problemList = model.problem_list || []; // W4.4 D-A3-012: from the last save

  // ---------- tiny DOM helper ----------
  const h = (tag, attrs, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === false || v == null) continue;
      if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v === true ? '' : String(v));
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return e;
  };
  const say = (t) => { if (statusEl) statusEl.textContent = t; };
  const labelOf = (s) => (actionByKey.get(s.type) || {}).label || s.type;

  // ---------- state, history ----------
  let def = G.normalize(model.definition);
  let savedJson = JSON.stringify(def);
  let serverProblems = model.problems || [];
  const past = []; const future = [];
  let openPanel = null; // { kind: 'step', id } | { kind: 'picker', ref } | { kind: 'trigger' }
  const isDirty = () => JSON.stringify(def) !== savedJson;
  function commit(next, message) {
    past.push(JSON.stringify(def)); if (past.length > 100) past.shift();
    future.length = 0;
    def = next;
    if (message) say(message);
    render();
    scheduleAutosave();
  }
  // GHL-392: with Autosave on (Workflow settings) every edit is saved to the DRAFT a moment later. Publishing is still a click.
  let autoTimer = null;
  function scheduleAutosave() {
    if (!model.autosave || !canEdit) return;
    clearTimeout(autoTimer);
    autoTimer = setTimeout(() => { if (isDirty() && !busy) save(true); }, 2500);
  }
  function undo() { if (!past.length) return; future.push(JSON.stringify(def)); def = JSON.parse(past.pop()); closeUnlessValid(); render(); say('Undone.'); }
  function redo() { if (!future.length) return; past.push(JSON.stringify(def)); def = JSON.parse(future.pop()); closeUnlessValid(); render(); say('Redone.'); }
  function closeUnlessValid() { if (openPanel && openPanel.kind === 'step' && !G.byId(def, openPanel.id)) closePanel(); else if (openPanel) openPanelAgain(); }

  // ---------- facts about a step ----------
  const required = model.required || {};
  function incomplete(s) {
    if (s.disabled) return [];
    const c = s.config || {}; const out = [];
    const blank = (k) => c[k] == null || String(c[k]).trim() === '';
    for (const k of required[s.type] || []) if (blank(k)) out.push(k);
    if (s.type === 'wait') {
      const m = c.mode || 'duration';
      if (m === 'duration' && blank('amount')) out.push('amount');
      if (m === 'until_date' && blank('date_field')) out.push('date_field');
      if (m === 'until_event' && blank('event')) out.push('event');
      if ((m === 'until_reply' || m === 'until_event' || m === 'until_team_reply') && blank('timeout_amount')) out.push('timeout_amount');
    }
    if (s.type === 'go_to' && blank('target')) out.push('target');
    return out;
  }
  function summary(s) {
    const c = s.config || {};
    if (s.type === 'wait') {
      const m = c.mode || 'duration';
      if (m === 'duration') return c.amount ? `${c.amount} ${c.unit || 'minutes'}` : '';
      if (m === 'until_date') return [c.date_field ? (model.dateSources[c.date_field] || (model.dateFields.find((f) => f.key === c.date_field) || {}).label || c.date_field).split(' (')[0] : '', c.offset_amount && c.offset_amount !== '0' ? `${c.offset_amount} ${c.offset_unit || 'days'} ${c.offset_dir || 'after'}` : '', c.at_time ? `at ${c.at_time}` : ''].filter(Boolean).join(' · ');
      const what = m === 'until_team_reply' ? 'a team reply' : m === 'until_reply' ? 'a reply' : (model.waitEvents[c.event] || '').replace(/^The /, '').replace(/^A /, 'a ');
      return `${what}${c.timeout_amount ? `, up to ${c.timeout_amount} ${c.timeout_unit || 'hours'}` : ''}`;
    }
    if (s.type === 'router') { const k = G.ruleNums(s).length; return k ? `${k} rule${k === 1 ? '' : 's'}` : 'no rules yet'; }
    if (s.type === 'if_else') return c.field ? `${c.field} ${c.op || 'eq'} ${c.value || ''}`.trim() : '';
    if (s.type === 'go_to') return c.target && c.target !== 'end' ? `to ${stepName(c.target)}` : c.target === 'end' ? 'ends the workflow' : '';
    return Object.entries(c).filter(([k, v]) => v !== '' && !['then', 'else', 'timeout_to'].includes(k)).slice(0, 2).map(([k, v]) => `${k}: ${v}`).join(' · ');
  }
  function stepName(id) { const s = G.byId(def, id); return s ? (s.name || labelOf(s)) : id; }
  const stepNumber = (id) => def.steps.findIndex((s) => s.id === id) + 1;

  // ---------- rendering ----------
  let rendered = new Set();
  function render() {
    rendered = new Set();
    flow.replaceChildren();
    if (w44.workflowStickyNotes) flow.append(stickyStrip()); // W4.4 D-A3-006
    flow.append(triggerNode());
    const col = h('div', { class: 'wf-b-col' });
    chain(col, { slot: 'trigger' }, G.entryId(def), null);
    flow.append(col);
    const lost = G.orphans(def);
    if (lost.length) {
      flow.append(h('div', { class: 'wf-b-orphans' }, h('strong', { text: 'Not connected' }), h('span', { class: 'note', text: ' These steps are not reachable from the trigger, so they never run.' }),
        h('ul', {}, lost.map((id) => h('li', {}, h('button', { type: 'button', class: 'btn-ghost', onclick: () => openStep(id) }, `${stepName(id)} (${id})`)))) ));
    }
    refreshBar();
    if (openPanel && openPanel.kind === 'step') flow.querySelector(`[data-step="${CSS.escape(openPanel.id)}"]`)?.classList.add('wf-b-current');
  }
  function triggerNode() {
    const t = def.trigger || {}; const meta = triggerByKey.get(t.type);
    const filt = Object.entries(t.filters || {}).filter(([, v]) => v !== '');
    return h('button', { type: 'button', class: `wf-b-node wf-b-trigger${openPanel && openPanel.kind === 'trigger' ? ' wf-b-current' : ''}`, onclick: openTrigger, 'aria-label': `Trigger: ${meta ? meta.label : 'not chosen yet'}. Open its settings.` },
      h('span', { class: 'wf-b-kicker', text: wt('Trigger') }), h('span', { class: 'wf-b-title', text: meta ? meta.label : wt('Choose a trigger') }),
      filt.length ? h('span', { class: 'wf-b-sub', text: filt.map(([k, v]) => `${k.replace(/_/g, ' ')} = ${v}`).join(' · ') }) : null,
      !meta ? h('span', { class: 'chip chip-bad', text: 'needed to publish' }) : null);
  }
  function connector(ref) {
    const c = h('div', { class: 'wf-b-conn' }, h('span', { class: 'wf-b-line' }));
    if (ref && canEdit) {
      const where = ref.slot === 'trigger' ? 'after the trigger' : `after ${stepName(ref.id)}${ref.label ? ` (${ref.label})` : ''}`;
      c.append(h('button', { type: 'button', class: 'wf-b-plus', 'aria-label': `${wt('Add a step')} ${where}`, title: wt('Add a step here'), onclick: () => openPicker(ref) }, '+'), h('span', { class: 'wf-b-line' }));
    }
    return c;
  }
  function chain(col, startRef, startId, stop) {
    let cur = startId; let ref = startRef;
    for (let guard = 0; guard < 200; guard++) {
      col.append(connector(ref));
      if (stop && cur === stop) return;
      if (!cur || cur === 'end') { col.append(h('div', { class: 'wf-b-end', text: 'End' })); return; }
      const s = G.byId(def, cur);
      if (!s) { col.append(h('div', { class: 'wf-b-end chip-bad', text: `Missing step ${cur}` })); return; }
      if (rendered.has(cur)) { col.append(h('div', { class: 'wf-b-jump', text: `Goes back to ${stepName(cur)}` })); return; }
      rendered.add(cur);
      col.append(stepNode(s));
      if (G.isBranch(s)) {
        const arms = G.slots(s);
        const merge = G.findMergeAll(def, arms.map((a) => G.getPtr(s, a.slot)));
        const wrap = h('div', { class: 'wf-b-arms', 'data-arms': String(Math.min(arms.length, 6)) });
        arms.forEach((a) => {
          const armCol = h('div', { class: 'wf-b-arm' }, h('span', { class: `wf-b-armlabel wf-b-arm-${a.slot}`, text: a.label }));
          chain(armCol, { id: s.id, slot: a.slot, label: a.label }, G.getPtr(s, a.slot), merge || stop);
          wrap.append(armCol);
        });
        col.append(wrap);
        if (!merge) return;
        cur = merge; ref = null;
        continue;
      }
      if (s.type === 'go_to') { const t = (s.config || {}).target; col.append(h('div', { class: 'wf-b-jump', text: !t || t === 'end' ? 'Ends the workflow' : `Goes to ${stepName(t)}` })); return; }
      if (s.type === 'end') return;
      ref = { id: s.id, slot: 'next' }; cur = G.getPtr(s, 'next');
    }
  }
  function stepNode(s) {
    const meta = actionByKey.get(s.type) || {};
    const miss = incomplete(s);
    const stat = model.stats && model.stats.steps ? (model.stats.steps[s.id] || { reached: 0, failed: 0, waiting: 0 }) : null; // lane G D-A3-014: contacts through each step (the key exists only with CRM_WORKFLOW_STATS)
    const re = (model.run_errors || {})[s.id]; // W4.4 D-A3-012: the newest failure in a recent run
    const blocked = meta.status === 'blocked';
    const cls = ['wf-b-node'];
    if (s.disabled) cls.push('wf-b-off'); if (blocked) cls.push('wf-b-blocked'); if (G.isBranch(s)) cls.push('wf-b-branch'); if (miss.length) cls.push('wf-b-miss'); if (re) cls.push('wf-b-run-error');
    const sum = summary(s);
    return h('button', { type: 'button', class: cls.join(' '), 'data-step': s.id, onclick: () => openStep(s.id),
      'aria-label': `Step ${stepNumber(s.id)}: ${s.name || labelOf(s)}${s.disabled ? ', turned off' : ''}${blocked ? `, blocked: ${meta.flag} is off` : ''}${miss.length ? ', needs settings' : ''}${re ? ', failed in a recent run' : ''}. Open its settings.` },
      h('span', { class: 'wf-b-kicker', text: `${stepNumber(s.id)} · ${s.name ? labelOf(s) : (meta.category || '')}` }),
      h('span', { class: 'wf-b-title', text: s.name || labelOf(s) }),
      sum ? h('span', { class: 'wf-b-sub', text: sum.slice(0, 90) }) : null,
      h('span', { class: 'wf-b-chips' },
        s.disabled ? h('span', { class: 'chip chip-muted', text: 'off' }) : null,
        blocked ? h('span', { class: 'chip chip-bad', text: `blocked: ${meta.flag}` }) : (meta.note ? h('span', { class: 'chip chip-muted', text: /drafted/.test(meta.note) ? 'drafts only' : 'not sending yet' }) : null),
        stat ? h('span', { class: `chip ${stat.failed ? 'chip-bad' : 'chip-muted'}`, 'data-wf-stat': '', text: `${stat.reached} through${stat.waiting ? ` · ${stat.waiting} here now` : ''}${stat.failed ? ` · ${stat.failed} failed` : ''}`, title: `Contacts that reached this step in the last ${model.stats.days} days` }) : null,
        re ? h('span', { class: 'chip chip-bad', text: 'failed in a run', title: `${re.detail}${re.at ? ` (${re.at})` : ''}` }) : null,
        miss.length ? h('span', { class: 'chip chip-bad', text: 'needs settings' }) : null));
  }

  // ---------- W4.4 D-A3-006: sticky notes above the flow (team-only, saved with the draft as def.stickies) ----------
  const STICKY_COLORS = ['yellow', 'blue', 'green', 'pink'];
  const STICKY_MAX = 20;
  let stickiesHidden = false; // per viewer, not saved
  const stickyList = () => (Array.isArray(def.stickies) ? def.stickies : []);
  function stickyStrip() {
    const list = stickyList();
    const box = h('div', { class: 'wf-b-stickies', 'data-wf-stickies': '' });
    box.append(h('div', { class: 'wf-b-row' },
      h('button', { type: 'button', class: 'btn-ghost', 'aria-expanded': String(!stickiesHidden), onclick: () => { stickiesHidden = !stickiesHidden; render(); } }, stickiesHidden ? `Show notes (${list.length})` : 'Hide notes'),
      canEdit && !stickiesHidden && list.length < STICKY_MAX ? h('button', { type: 'button', class: 'btn-ghost', onclick: addSticky }, 'Add sticky note') : null));
    if (stickiesHidden) return box;
    if (!list.length) box.append(h('p', { class: 'note', text: 'No sticky notes. They are for the team and are never sent or run.' }));
    for (const n of list) box.append(stickyCard(n));
    return box;
  }
  function stickyCard(n) {
    const text = h('textarea', { rows: 2, maxlength: 500, 'aria-label': 'Sticky note text' });
    text.value = n.text;
    const color = h('select', { 'aria-label': 'Sticky note colour' }, STICKY_COLORS.map((c) => h('option', { value: c, selected: c === n.color }, c)));
    if (!canEdit) { text.disabled = true; color.disabled = true; }
    text.addEventListener('change', () => editSticky(n.id, { text: text.value }));
    color.addEventListener('change', () => editSticky(n.id, { color: color.value }));
    return h('div', { class: 'wf-b-sticky', 'data-color': n.color, 'data-sticky': n.id }, text,
      h('div', { class: 'wf-b-row' }, color, canEdit ? h('button', { type: 'button', class: 'btn-ghost wf-b-del', onclick: () => removeSticky(n.id) }, 'Delete') : null));
  }
  function stickyCommit(list, message) { const nx = G.clone(def); if (list.length) nx.stickies = list; else delete nx.stickies; commit(G.normalize(nx), message); }
  function addSticky() {
    const list = stickyList();
    if (list.length >= STICKY_MAX) { say(`A workflow has up to ${STICKY_MAX} sticky notes.`); return; }
    const id = `n${Date.now().toString(36)}${list.length}`;
    stickyCommit([...list, { id, text: 'Note', color: 'yellow' }], 'Sticky note added.');
  }
  function editSticky(id, patch) {
    let next = stickyList().map((x) => (x.id === id ? { ...x, ...patch } : x));
    if (patch.text !== undefined) { const t = String(patch.text).trim().slice(0, 500); next = t ? next.map((x) => (x.id === id ? { ...x, text: t } : x)) : next.filter((x) => x.id !== id); }
    stickyCommit(next, 'Sticky note saved.');
  }
  function removeSticky(id) { stickyCommit(stickyList().filter((x) => x.id !== id), 'Sticky note deleted. Undo brings it back.'); }

  // ---------- panel plumbing ----------
  function showPanel(title, body, footer, onClose) {
    panel.replaceChildren(h('div', { class: 'wf-b-phead' }, h('h3', { text: title }), h('button', { type: 'button', class: 'btn-ghost', 'aria-label': 'Close', onclick: closePanel }, '×')), body, footer || '');
    panel.hidden = false; root.classList.add('wf-b-open');
    panel.scrollTop = 0;
    return panel;
  }
  function closePanel() { openPanel = null; panel.hidden = true; panel.replaceChildren(); root.classList.remove('wf-b-open'); flow.querySelectorAll('.wf-b-current').forEach((n) => n.classList.remove('wf-b-current')); }
  function openPanelAgain() {
    if (!openPanel) return;
    if (openPanel.kind === 'step') openStep(openPanel.id); else if (openPanel.kind === 'trigger') openTrigger(); else if (openPanel.kind === 'picker') openPicker(openPanel.ref); else if (openPanel.kind === 'tools') openTools();
  }

  // ---------- the picker ----------
  function openPicker(ref) {
    openPanel = { kind: 'picker', ref };
    const search = h('input', { type: 'search', placeholder: wt('Search actions'), 'aria-label': wt('Search actions'), class: 'wf-b-search', autocomplete: 'off' });
    const list = h('div', { class: 'wf-b-picklist' });
    const order = ['Contact', 'Communication', 'Internal Tools', 'Opportunities', 'Appointments', 'Jobs', 'Payments', 'Marketing', 'Send Data', 'Marketplace'];
    const draw = () => {
      const q = search.value.trim().toLowerCase();
      list.replaceChildren();
      const groups = new Map();
      for (const a of model.catalogue.actions) {
        if (q && !`${a.label} ${a.what} ${a.key} ${a.category}`.toLowerCase().includes(q)) continue;
        if (!groups.has(a.category)) groups.set(a.category, []);
        groups.get(a.category).push(a);
      }
      const cats = [...groups.keys()].sort((x, y) => (order.indexOf(x) < 0 ? 99 : order.indexOf(x)) - (order.indexOf(y) < 0 ? 99 : order.indexOf(y)) || x.localeCompare(y));
      if (!cats.length) list.append(h('p', { class: 'note', text: wt('No action matches that.') }));
      for (const cat of cats) {
        const items = groups.get(cat).sort((x, y) => (x.status === y.status ? 0 : x.status === 'live' ? -1 : 1) || x.label.localeCompare(y.label));
        const d = h('details', { class: 'wf-b-cat', open: q || cat === 'Contact' || cat === 'Internal Tools' ? true : false }, h('summary', {}, `${cat} `, h('span', { class: 'count mono', text: items.length })));
        for (const a of items) {
          d.append(h('button', { type: 'button', class: `wf-b-pick${a.status === 'blocked' ? ' wf-b-blocked' : ''}`, onclick: () => addStep(ref, a.key) },
            h('span', { class: 'wf-b-pickname', text: a.label }),
            a.status === 'blocked' ? h('span', { class: 'chip chip-bad', text: `off: ${a.flag}` }) : (a.note ? h('span', { class: 'chip chip-muted', text: /drafted/.test(a.note) ? 'drafts only' : 'not sending yet' }) : null),
            a.what ? h('span', { class: 'wf-b-pickwhat', text: a.what.slice(0, 110) }) : null));
        }
        list.append(d);
      }
    };
    search.addEventListener('input', draw);
    draw();
    const where = ref.slot === 'trigger' ? 'right after the trigger' : `after ${stepName(ref.id)}${ref.label ? ` (${ref.label} path)` : ''}`;
    showPanel(wt('Add a step'), h('div', { class: 'wf-b-pbody' }, h('p', { class: 'note', text: `It will go ${where}. Actions marked "off" are not live yet: they stay in the flow but do not send.` }), search, list));
    search.focus();
  }
  function defaultStep(type) {
    const s = { id: G.newId(def), type, config: {} };
    if (type === 'wait') s.config = { mode: 'duration', amount: '1', unit: 'days' };
    if (type === 'if_else') s.config = { field: 'tag', op: 'has', value: '' };
    if (type === 'router') s.config = { r1_field: 'tag', r1_op: 'has', r1_value: '' };
    if (type === 'split_a_b') s.config = { percent_a: '50' };
    if (type === 'go_to') s.config = { target: 'end' };
    return s;
  }
  function addStep(ref, type) {
    if (!actionByKey.has(type)) return;
    const s = defaultStep(type);
    if (def.steps.length >= 50) { say('A workflow has up to 50 steps.'); return; }
    commit(G.insertAt(def, ref, s), `Added ${labelOf(s)}.`);
    openStep(s.id);
  }

  // ---------- fields ----------
  const hint = (label) => { const m = /^(.*?)\s*\((.*)\)\s*$/.exec(label); return m ? [m[1], m[2]] : [label, '']; };
  function fieldInput(s, key, label, kind, value) {
    const [name, help] = hint(label);
    const id = `wfb-${s.id}-${key}`;
    let input;
    const opt = (v, text, sel) => h('option', { value: v, selected: sel }, text);
    if (kind === 'textarea') input = h('textarea', { id, rows: 3, maxlength: 4000 }, value);
    else if (kind.startsWith('select:')) {
      const opts = kind.slice(7).split('|');
      if (value && !opts.includes(String(value)) && key === 'mode') opts.push(String(value)); // a stored value the form no longer offers (its flag is off) stays selected, so a save does not change it
      const labels = key === 'event' ? model.waitEvents : key === 'mode' ? model.waitModes : {};
      input = h('select', { id }, opts.map((o) => opt(o, o === '' ? '(use the default)' : labels[o] || o, o === (value || (opts[0] === '' ? '' : opts[0])))));
    } else if (kind === 'stage') input = h('select', { id }, opt('', '— choose a stage —', !value), (lk.stages || []).map((x) => opt(String(x.id), x.name, String(x.id) === String(value))));
    else if (kind === 'user') input = h('select', { id }, opt('', 'Nobody', !value), (lk.users || []).map((x) => opt(String(x.id), x.name, String(x.id) === String(value))));
    else if (kind === 'workflow') input = h('select', { id }, opt('', key === 'workflow_id' && s.type === 'remove_from_workflow' ? 'This workflow' : '— choose a workflow —', !value), (lk.workflows || []).filter((x) => x.id !== model.workflow_id).map((x) => opt(String(x.id), x.name, String(x.id) === String(value))));
    else if (kind === 'endpoint') input = h('select', { id }, opt('', 'The first active endpoint', !value), (lk.endpoints || []).map((x) => opt(String(x.id), x.name + (x.active ? '' : ' (off)'), String(x.id) === String(value))));
    else if (kind === 'step') input = h('select', { id }, opt('', key === 'target' ? '— choose a step —' : 'Carry on', !value), opt('end', 'End the workflow', value === 'end'), def.steps.filter((x) => x.id !== s.id).map((x) => opt(x.id, `${stepNumber(x.id)}. ${x.name || labelOf(x)}`, x.id === value)));
    else if (kind === 'calendar') input = h('select', { id }, opt('', '— choose a calendar —', !value), (lk.calendars || []).map((x) => opt(String(x.id), x.name, String(x.id) === String(value))));
    else if (kind === 'project') input = h('select', { id }, opt('', '— choose a project —', !value), (lk.projects || []).filter((x) => x.id !== model.project_id).map((x) => opt(String(x.id), x.name, String(x.id) === String(value))));
    else if (kind === 'marketplace') input = h('select', { id }, opt('', '— choose an app action —', !value), (lk.marketplace || []).map((x) => opt(String(x.id), `${x.label} (${x.app_key})${x.active ? '' : ' (off)'}`, String(x.id) === String(value))));
    else if (kind === 'datefield') input = h('select', { id }, opt('', '— choose a date —', !value), Object.entries(model.dateSources).map(([k, l]) => opt(k, l, k === value)), (model.dateFields || []).map((f) => opt(f.key, `Contact field: ${f.label}`, f.key === value)));
    else input = h('input', { id, type: kind === 'number' ? 'number' : 'text', min: kind === 'number' ? 0 : false, inputmode: kind === 'number' ? 'numeric' : false, maxlength: 500, value: value ?? '' });
    if (kind === 'textarea') input.value = value ?? '';
    input.dataset.key = key;
    return { input, wrap: h('label', { class: 'wf-b-field', 'data-key': key }, h('span', { text: name }), input, help ? h('small', { class: 'note', text: help }) : null) };
  }

  // ---------- step drawer ----------
  function openStep(id) {
    const s = G.byId(def, id);
    if (!s) return;
    openPanel = { kind: 'step', id };
    const meta = actionByKey.get(s.type) || {};
    const fields = (model.stepFields[s.type] || []).filter(([k]) => !(model.hiddenFields || []).includes(k) && !((s.type === 'if_else' || s.type === 'split_a_b' || s.type === 'whatsapp_window_check') && (k === 'then' || k === 'else')));
    const controls = new Map(); const wrappers = new Map();
    const body = h('div', { class: 'wf-b-pbody' });
    if (meta.what) body.append(h('p', { class: 'note', text: meta.what }));
    if (meta.status === 'blocked') body.append(h('p', { class: 'wf-b-warn', text: `Blocked: ${meta.flag} is off and no provider is connected, so this step is skipped when the workflow runs.` }));
    else if (meta.note) body.append(h('p', { class: 'wf-b-warn', text: meta.note }));
    const name = h('input', { type: 'text', maxlength: 80, value: s.name || '', placeholder: labelOf(s), id: `wfb-${s.id}-name` });
    body.append(h('label', { class: 'wf-b-field' }, h('span', { text: 'Step name' }), name));
    // W4.4 D-A3-007: a team-only note on this step (kept in the draft, never sent or run)
    let noteEl = null;
    if (w44.workflowNotes) {
      noteEl = h('textarea', { rows: 2, maxlength: 1000, 'aria-label': 'Team note on this step', placeholder: 'Team note (only your team sees it)' });
      noteEl.value = s.note || '';
      body.append(h('label', { class: 'wf-b-field' }, h('span', { text: 'Team note' }), noteEl), h('p', { class: 'note', text: 'Everyone who can open this workflow can read notes.' }));
    }
    for (const [k, label, kind] of fields) {
      const f = fieldInput(s, k, label, kind, (s.config || {})[k]);
      controls.set(k, f.input); wrappers.set(k, f.wrap); body.append(f.wrap);
    }
    if (s.type === 'custom_code_ai' && canEdit) {
      const note = h('p', { class: 'note', 'aria-live': 'polite' });
      body.append(h('button', { type: 'button', class: 'btn-ghost', disabled: !(model.ai && model.ai.on), title: model.ai && model.ai.on ? '' : 'Turn on the AI helper in Workflow settings', onclick: async () => {
        note.textContent = 'Writing…';
        const r = await post({ action: 'ai-code', workflow_id: model.workflow_id, prompt: controls.get('prompt').value });
        if (!r.ok) { note.textContent = r.json.error || r.json.flash || `Not done (${r.status}).`; return; }
        controls.get('code').value = r.json.result.code; note.textContent = 'Written. Read it before you save the step.';
      } }, 'Write the code with AI'), note);
    }
    // wait: show only the fields of the chosen mode, and offer the timeout branch.
    let branch = null;
    if (s.type === 'wait') {
      const apply = () => {
        const mode = controls.get('mode').value || 'duration';
        for (const [k, w] of wrappers) { const only = (model.waitFieldShow || {})[k]; w.hidden = !!only && !only.includes(mode); }
        if (branch) branch.hidden = !(mode === 'until_reply' || mode === 'until_event' || mode === 'until_team_reply');
      };
      branch = h('label', { class: 'wf-b-field wf-b-check' }, h('input', { type: 'checkbox', id: `wfb-${s.id}-branch`, checked: !!(s.config || {}).timeout_to }), ' Take a separate path if it times out');
      body.append(branch);
      controls.get('mode').addEventListener('change', apply); apply();
    }
    // lane F GHL-548: the newest requests of this workflow's Custom Webhook steps (only present with CRM_WEBHOOK_LOG on). Text only, never markup.
    if (s.type === 'webhook_custom_webhook' && Array.isArray(model.webhook_deliveries)) {
      const mine = model.webhook_deliveries.filter((d) => d.step_id === s.id).slice(0, 10);
      body.append(h('h4', { text: 'Recent requests' }));
      if (!mine.length) body.append(h('p', { class: 'note', text: 'No requests yet.' }));
      else body.append(h('ul', { class: 'wf-b-problems' }, mine.map((d) => h('li', {}, h('span', { text: `${d.at ? new Date(d.at).toLocaleString() : ''} ${d.method} ${d.host || '(not sent)'}: ${d.ok ? 'worked' : 'failed'}${d.status_code != null ? ` (HTTP ${d.status_code})` : ''}${d.error ? ` - ${d.error}` : ''} - run ${d.run_id}` })))));
    }
    const skip = h('input', { type: 'checkbox', id: `wfb-${s.id}-off`, checked: !!s.disabled });
    body.append(h('label', { class: 'wf-b-field wf-b-check' }, skip, ' Skip this step (turn it off without deleting it)'));
    if (!fields.length) body.append(h('p', { class: 'note', text: wt('This step has no settings.') }));
    const mv = (dir) => { const n = G.moveStep(def, s.id, dir); if (n) commit(n, 'Moved.'); };
    const canUp = !!G.moveStep(def, s.id, 'up'); const canDown = !!G.moveStep(def, s.id, 'down');
    body.append(h('div', { class: 'wf-b-row' }, h('button', { type: 'button', class: 'btn-ghost', disabled: !canUp || !canEdit, onclick: () => mv('up') }, 'Move up'), h('button', { type: 'button', class: 'btn-ghost', disabled: !canDown || !canEdit, onclick: () => mv('down') }, 'Move down')));
    if (!canEdit) body.querySelectorAll('input,select,textarea').forEach((i) => { i.disabled = true; });
    const apply = () => {
      const next = G.clone(def); const t = G.byId(next, s.id);
      const cfg = {};
      for (const [k, , kind] of fields) {
        const w = wrappers.get(k); if (w.hidden) continue;
        const v = controls.get(k).value.trim();
        if (v !== '') cfg[k] = v;
        void kind;
      }
      for (const k of (model.hiddenFields || [])) if ((t.config || {})[k] !== undefined) cfg[k] = t.config[k];
      if (s.type === 'wait') {
        delete cfg.timeout_to;
        const mode = cfg.mode || 'duration';
        if (branch.querySelector('input').checked && (mode === 'until_reply' || mode === 'until_event' || mode === 'until_team_reply')) cfg.timeout_to = (t.config || {}).timeout_to || 'end';
      }
      t.config = cfg;
      const nm = name.value.trim(); if (nm) t.name = nm; else delete t.name;
      if (noteEl) { const nt = noteEl.value.trim(); if (nt) t.note = nt.slice(0, 1000); else delete t.note; }
      if (skip.checked) t.disabled = true; else delete t.disabled;
      commit(G.normalize(next), `Saved ${t.name || labelOf(t)}.`);
      openPanel = { kind: 'step', id: s.id };
      closePanel();
    };
    const del = () => {
      const extra = G.isIf(s) ? ' The steps that only run on its No path go too.' : G.isWaitBranch(s) ? ' The steps that only run on its timeout path go too.' : '';
      if (!window.confirm(`Delete "${s.name || labelOf(s)}"?${extra} You can undo this.`)) return;
      commit(G.removeStep(def, s.id), 'Step deleted. Undo brings it back.'); closePanel();
    };
    const footer = canEdit ? h('div', { class: 'wf-b-pfoot' }, h('button', { type: 'button', class: 'btn-ghost wf-b-del', onclick: del }, 'Delete'), h('span', { class: 'wf-b-spacer' }), h('button', { type: 'button', class: 'btn-ghost', onclick: closePanel }, 'Cancel'), h('button', { type: 'button', class: 'btn', onclick: apply }, 'Save action')) : h('div', { class: 'wf-b-pfoot' }, h('button', { type: 'button', class: 'btn-ghost', onclick: closePanel }, 'Close'));
    showPanel(`${stepNumber(s.id)}. ${labelOf(s)}`, body, footer);
    flow.querySelectorAll('.wf-b-current').forEach((n) => n.classList.remove('wf-b-current'));
    flow.querySelector(`[data-step="${CSS.escape(s.id)}"]`)?.classList.add('wf-b-current');
    if (!w44.workflowShortcuts) name.focus(); // W4.4: with the shortcuts on, focus stays where the click put it, so Ctrl+C copies the step
  }

  // ---------- trigger drawer ----------
  function openTrigger() {
    openPanel = { kind: 'trigger' };
    const t = def.trigger || { type: '', filters: {} };
    const sel = h('select', { id: 'wfb-trigger' }, h('option', { value: '' }, '— choose a trigger —'));
    const cats = new Map();
    for (const x of model.catalogue.triggers) { if (!cats.has(x.category)) cats.set(x.category, []); cats.get(x.category).push(x); }
    for (const [cat, list] of [...cats].sort((a, b) => a[0].localeCompare(b[0]))) sel.append(h('optgroup', { label: cat }, list.map((x) => h('option', { value: x.key, selected: x.key === t.type }, x.label))));
    const filtersBox = h('div', {});
    const drawFilters = () => {
      filtersBox.replaceChildren();
      for (const k of (model.triggerFilters || {})[sel.value] || []) {
        const v = (t.type === sel.value ? (t.filters || {})[k] : '') || '';
        const opt = (val, text, on) => h('option', { value: val, selected: on }, text);
        let input;
        if (k === 'form_id') input = h('select', {}, opt('', 'Any form', !v), (lk.forms || []).map((f) => opt(String(f.id), f.title, String(f.id) === String(v))));
        else if (k === 'stage_id') input = h('select', {}, opt('', 'Any stage', !v), (lk.stages || []).map((f) => opt(String(f.id), f.name, String(f.id) === String(v))));
        else if (k === 'calendar_id') input = h('select', {}, opt('', 'Any calendar', !v), (lk.calendars || []).map((f) => opt(String(f.id), f.name, String(f.id) === String(v))));
        else if (k === 'when') input = h('select', {}, opt('on', 'On the date', !v || v === 'on'), opt('before', 'Days before the date', v === 'before'), opt('after', 'Days after the date', v === 'after'));
        else if (k === 'repeat') input = h('select', {}, opt('once', 'Once', !v || v === 'once'), opt('yearly', 'Every year', v === 'yearly'));
        else if (k === 'field' && (sel.value === 'birthday_reminder' || sel.value === 'custom_date_reminder')) input = h('select', {}, opt('', sel.value === 'birthday_reminder' ? 'Birthday field (key birthday, date_of_birth, dob)' : '— choose a date field —', !v), (model.dateFields || []).map((f) => opt(f.key.replace(/^custom\./, ''), f.label, f.key.replace(/^custom\./, '') === v)));
        else if (k === 'field' && sel.value === 'opportunity_changed') input = h('select', {}, opt('', 'Any field', !v), opt('title', 'Name', v === 'title'), opt('amount', 'Value', v === 'amount'), opt('assignee', 'Owner', v === 'assignee'));
        else if (k === 'dnd') input = h('select', {}, opt('', 'Switched on or off', !v), opt('on', 'Switched on', v === 'on'), opt('off', 'Switched off', v === 'off'));
        else if (k === 'channel' && sel.value === 'contact_dnd') input = h('select', {}, opt('', 'Email or SMS', !v), opt('email', 'Email', v === 'email'), opt('sms', 'SMS', v === 'sms'));
        else if (k === 'status' && sel.value === 'documents_contracts') input = h('select', {}, opt('', 'Any change', !v), ['sent', 'viewed', 'signed', 'declined'].map((x) => opt(x, x.charAt(0).toUpperCase() + x.slice(1), v === x)));
        else if (FILTER_SELECTS[k]) input = h('select', {}, opt('', 'Any', !v), FILTER_SELECTS[k].map(([val, text]) => opt(val, text, v === val)));
        else if (k === 'change') input = h('select', {}, opt('', 'Added or removed', !v), opt('added', 'Added', v === 'added'), opt('removed', 'Removed', v === 'removed'));
        else input = h('input', { type: 'text', maxlength: 80, value: v });
        input.dataset.filter = k;
        filtersBox.append(h('label', { class: 'wf-b-field' }, h('span', { text: (k === 'offset_days' ? 'days before or after' : k).replace(/_/g, ' ') }), input));
      }
      if (!filtersBox.children.length && sel.value) filtersBox.append(h('p', { class: 'note', text: wt('This trigger has no filters.') }));
    };
    sel.addEventListener('change', drawFilters); drawFilters();
    const body = h('div', { class: 'wf-b-pbody' }, h('label', { class: 'wf-b-field' }, h('span', { text: wt('When this happens') }), sel), filtersBox);
    if (!canEdit) body.querySelectorAll('input,select').forEach((i) => { i.disabled = true; });
    const apply = () => {
      const next = G.clone(def);
      const filters = {};
      filtersBox.querySelectorAll('[data-filter]').forEach((i) => { if (i.value.trim() !== '') filters[i.dataset.filter] = i.value.trim(); });
      next.trigger = { type: sel.value, filters };
      commit(next, 'Trigger saved.'); closePanel();
    };
    showPanel(wt('Trigger'), body, canEdit ? h('div', { class: 'wf-b-pfoot' }, h('span', { class: 'wf-b-spacer' }), h('button', { type: 'button', class: 'btn-ghost', onclick: closePanel }, wt('Cancel')), h('button', { type: 'button', class: 'btn', onclick: apply }, wt('Save trigger'))) : '');
    sel.focus();
  }

  // Filters of the wave 2 triggers that are a short fixed list.
  const FILTER_SELECTS = {
    frequency: [['interval', 'Every N minutes'], ['daily', 'Every day'], ['weekly', 'Every week'], ['monthly', 'Every month']],
    weekday: [['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'], ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday']],
    event: [['delivered', 'Delivered'], ['opened', 'Opened'], ['clicked', 'Clicked'], ['bounced', 'Bounced'], ['spam', 'Marked as spam'], ['unsubscribed', 'Unsubscribed']],
    direction: [['inbound', 'Inbound'], ['outbound', 'Outbound']], valid: [['yes', 'Looks valid'], ['no', 'Looks wrong']], private: [['yes', 'Private notes'], ['no', 'Shared notes']],
  };

  // ---------- tools: time window, find and replace, AI helper ----------
  function openTools() {
    openPanel = { kind: 'tools' };
    const tw = (def.settings && def.settings.time_window) || null;
    const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const on = h('input', { type: 'checkbox', id: 'wfb-tw-on', checked: !!tw });
    const dayBoxes = days.map((d, i) => h('label', { class: 'wf-b-check' }, h('input', { type: 'checkbox', 'data-day': String(i), checked: tw ? tw.days.includes(i) : i >= 1 && i <= 5 }), ` ${d}`));
    const start = h('input', { type: 'time', id: 'wfb-tw-start', value: tw ? tw.start : '09:00' }); const end = h('input', { type: 'time', id: 'wfb-tw-end', value: tw ? tw.end : '17:00' });
    const applyTw = () => {
      const next = G.clone(def);
      if (!on.checked) { if (next.settings) { delete next.settings.time_window; if (!Object.keys(next.settings).length) delete next.settings; } }
      else next.settings = { ...(next.settings || {}), time_window: { days: dayBoxes.map((l) => l.querySelector('input')).filter((i) => i.checked).map((i) => Number(i.dataset.day)), start: start.value, end: end.value } };
      commit(next, on.checked ? 'Time window set. Messages wait for the next open hour.' : 'Time window removed.');
    };
    const body = h('div', { class: 'wf-b-pbody' },
      h('h4', { text: 'Time window' }),
      h('p', { class: 'note', text: 'Messages to customers (texts, emails, review requests, documents) wait outside these days and hours and go out when the window next opens, in the workspace time zone. Other steps are not held.' }),
      h('label', { class: 'wf-b-field wf-b-check' }, on, ' Only send messages inside a window'), h('div', { class: 'wf-b-row' }, dayBoxes),
      h('div', { class: 'wf-b-row' }, h('label', { class: 'wf-b-field' }, h('span', { text: 'From' }), start), h('label', { class: 'wf-b-field' }, h('span', { text: 'Until' }), end)),
      canEdit ? h('button', { type: 'button', class: 'btn-ghost', onclick: applyTw }, 'Apply time window') : null);
    // find and replace
    const find = h('input', { type: 'text', maxlength: 200, id: 'wfb-find', placeholder: 'Find' }); const rpl = h('input', { type: 'text', maxlength: 500, id: 'wfb-replace', placeholder: 'Replace with' });
    const cs = h('input', { type: 'checkbox', id: 'wfb-fr-case' }); const out = h('p', { class: 'note', 'aria-live': 'polite' });
    const runFr = async (dry) => {
      if (!find.value) { out.textContent = 'Type what to find.'; return; }
      if (!dry && isDirty()) { out.textContent = 'Save your edits first (find and replace works on the saved draft).'; return; }
      const r = await post({ action: 'find-replace', workflow_id: model.workflow_id, revision: model.revision, find: find.value, replace: rpl.value, case_sensitive: cs.checked ? '1' : '', dry: dry ? '1' : '' });
      if (!r.ok) { out.textContent = r.json.error || r.json.flash || `Not done (${r.status}).`; return; }
      const res = r.json.result;
      if (dry || !res.changed) { out.textContent = res.total ? `${res.total} match${res.total === 1 ? '' : 'es'} in ${new Set(res.matches.map((m) => m.step_id)).size} place${new Set(res.matches.map((m) => m.step_id)).size === 1 ? '' : 's'}.` : 'No matches.'; return; }
      out.textContent = `Replaced ${res.total}. Reloading…`; location.reload();
    };
    body.append(h('h4', { text: 'Find and replace' }), h('p', { class: 'note', text: 'Searches the settings and names of every step and the trigger filters. Step order and connections are never touched.' }),
      h('div', { class: 'wf-b-row' }, find, rpl), h('label', { class: 'wf-b-check' }, cs, ' Match case'),
      h('div', { class: 'wf-b-row' }, h('button', { type: 'button', class: 'btn-ghost', onclick: () => runFr(true) }, 'Preview'), canEdit ? h('button', { type: 'button', class: 'btn-ghost', onclick: () => runFr(false) }, 'Replace all') : null), out);
    // W4.4 D-A3-007: a team-only note on the whole workflow (never sent or run)
    if (w44.workflowNotes) {
      const wn = h('textarea', { rows: 3, maxlength: 4000, 'aria-label': 'Team note on this workflow' });
      wn.value = def.notes || '';
      body.append(h('h4', { text: 'Team note' }), wn, h('p', { class: 'note', text: 'It is never sent or run. Everyone who can open this workflow can read notes.' }));
      if (canEdit) body.append(h('button', { type: 'button', class: 'btn-ghost', onclick: () => { const nx = G.clone(def); const v = wn.value.trim(); if (v) nx.notes = v.slice(0, 4000); else delete nx.notes; commit(G.normalize(nx), 'Note saved.'); } }, 'Save note'));
      else wn.disabled = true;
    }
    // AI helper
    const ai = model.ai || {};
    const aiOut = h('p', { class: 'note', 'aria-live': 'polite' });
    if (canEdit) {
      body.append(h('h4', { text: 'AI helper' }));
      if (!ai.on) body.append(h('p', { class: 'note', text: ai.configured === false ? 'Needs the Claude API key on the server, then turn on the AI helper in Workflow settings.' : 'Turn on the AI helper in Workflow settings to build or ask about workflows.' }));
      else {
        const prompt = h('textarea', { rows: 3, maxlength: 2000, id: 'wfb-ai', placeholder: 'Describe the workflow, or ask a question about this one' });
        const callAi = async (action, body2, done) => { aiOut.textContent = 'Working…'; const r = await post({ action, workflow_id: model.workflow_id, ...body2 }); if (!r.ok) { aiOut.textContent = r.json.error || r.json.flash || `Not done (${r.status}).`; return; } done(r.json.result); };
        body.append(prompt,
          h('div', { class: 'wf-b-row' },
            h('button', { type: 'button', class: 'btn-ghost', onclick: () => { if (isDirty()) { aiOut.textContent = 'Save your edits first.'; return; } if (!window.confirm('Replace the draft with what the AI builds? You can undo this once.')) return; callAi('ai-build', { prompt: prompt.value, revision: model.revision }, () => location.reload()); } }, 'Build a draft'),
            h('button', { type: 'button', class: 'btn-ghost', onclick: () => callAi('ai-assist', { message: prompt.value }, (r) => { aiOut.textContent = r.answer; }) }, 'Ask about this workflow'),
            h('button', { type: 'button', class: 'btn-ghost', onclick: () => callAi('ai-undo', {}, () => location.reload()) }, 'Undo last AI build')), aiOut,
          h('p', { class: 'note', text: 'The AI only ever writes a draft. You read it, then publish.' }));
      }
    }
    showPanel('Workflow tools', body, h('div', { class: 'wf-b-pfoot' }, h('span', { class: 'wf-b-spacer' }), h('button', { type: 'button', class: 'btn-ghost', onclick: closePanel }, 'Close')));
  }
  bar.tools = root.querySelector('[data-wf-tools]');
  bar.tools?.addEventListener('click', openTools);

  // ---------- save / publish ----------
  const csrf = () => document.querySelector('meta[name="csrf-token"]')?.content || '';
  async function post(body) {
    const r = await fetch(`${location.pathname}?format=json&project=${encodeURIComponent(root.dataset.project || '')}`, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json', 'x-csrf-token': csrf() }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, json: j };
  }
  let busy = false;
  async function save(auto = false) {
    if (busy || !canEdit) return false;
    if (!isDirty()) { if (!auto) say('Nothing to save.'); return true; }
    busy = true; refreshBar(); say(auto ? 'Autosaving…' : 'Saving…');
    const sent = JSON.stringify(def);
    try {
      const r = await post({ action: auto ? 'autosave' : 'save-builder', workflow_id: model.workflow_id, revision: model.revision, definition: def });
      if (!r.ok) { say(r.status === 409 ? 'This workflow changed somewhere else. Reload the page, then make your edits again.' : (r.json.error || r.json.flash || `Not saved (${r.status}).`)); return false; }
      model.revision = r.json.result.revision;
      if (auto) { savedJson = sent; say(`Autosaved at ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. It stays a draft until you publish.`); return true; }
      serverProblems = r.json.result.problems || [];
      problemList = r.json.result.problem_list || [];
      def = G.normalize(r.json.result.definition);
      savedJson = JSON.stringify(def);
      say(serverProblems.length ? `Saved. ${serverProblems.length} thing${serverProblems.length === 1 ? '' : 's'} to finish before publishing.` : 'Saved.');
      render();
      return true;
    } catch { say('Not saved: the connection failed.'); return false; } finally { busy = false; refreshBar(); }
  }
  async function publish() {
    if (busy || !canEdit) return;
    if (!(await save())) return;
    busy = true; refreshBar(); say('Publishing…');
    try {
      const r = await post({ action: 'publish', workflow_id: model.workflow_id });
      if (!r.ok) { say(r.json.error || r.json.flash || `Not published (${r.status}).`); return; }
      model.published = true; say(`Published version ${r.json.result.version}. New enrollments use it; running ones keep theirs.`);
      model.revision = model.revision; // publish does not change the draft revision
    } catch { say('Not published: the connection failed.'); } finally { busy = false; refreshBar(); }
  }
  function refreshBar() {
    const dirty = isDirty();
    if (bar.undo) bar.undo.disabled = !past.length;
    if (bar.redo) bar.redo.disabled = !future.length;
    if (bar.save) bar.save.disabled = !dirty || busy || !canEdit;
    if (bar.publish) bar.publish.disabled = busy || !canEdit;
    if (bar.dirty) bar.dirty.hidden = !dirty;
    const open = def.steps.filter((s) => incomplete(s).length).length;
    if (bar.problems) { bar.problems.textContent = open ? `${open} step${open === 1 ? '' : 's'} need${open === 1 ? 's' : ''} settings before publishing` : ''; bar.problems.hidden = !open; }
  }

  bar.undo?.addEventListener('click', undo); bar.redo?.addEventListener('click', redo);
  bar.save?.addEventListener('click', save); bar.publish?.addEventListener('click', publish);
  root.addEventListener('keydown', (ev) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName);
    const mod = ev.ctrlKey || ev.metaKey;
    if (ev.key === 'Escape' && openPanel) { closePanel(); return; }
    if (mod && ev.key.toLowerCase() === 's') { ev.preventDefault(); save(); return; }
    if (w44Keys(ev, typing)) return; // W4.4 D-A3-008
    if (typing) return;
    if (mod && ev.key.toLowerCase() === 'z') { ev.preventDefault(); if (ev.shiftKey) redo(); else undo(); }
    else if (mod && ev.key.toLowerCase() === 'y') { ev.preventDefault(); redo(); }
  });
  window.addEventListener('beforeunload', (ev) => { if (isDirty()) { ev.preventDefault(); ev.returnValue = ''; } });
  // ---------- W4.4 (each part only when its flag is on; see src/crm/workflow-w44.js) ----------
  let overlayEl = null;
  let clipboardStep = null;
  const BRANCH_TYPES = new Set(['if_else', 'split_a_b', 'wait', 'go_to', 'whatsapp_window_check', 'router', 'loop']);
  const POINTER_KEYS = ['then', 'else', 'target', 'timeout_to'];
  // D-A3-012 Resolve errors: the list from the last save, each line with a jump to its step.
  function openProblems() {
    const body = h('div', { class: 'wf-b-pbody' });
    if (!problemList.length) body.append(h('p', { class: 'note', text: 'No unfinished steps when the draft was last saved.' }));
    else body.append(h('ol', { class: 'wf-b-problems' }, problemList.map((p) => h('li', {}, h('span', { text: p.message }), ' ', h('button', { type: 'button', class: 'btn-ghost', onclick: () => openStep(p.step_id) }, 'Go to step')))));
    body.append(h('p', { class: 'note', text: isDirty() ? 'Unsaved edits are not in this list. Save the draft to check them.' : 'Checked when the draft was last saved.' }));
    showPanel('Resolve errors', body, h('div', { class: 'wf-b-pfoot' }, h('span', { class: 'wf-b-spacer' }), h('button', { type: 'button', class: 'btn-ghost', onclick: closePanel }, 'Close')));
  }
  // D-A3-008: the copy and paste of one plain step, and the keys. A branch is refused with the reason (it points at other steps).
  function plainCopy(s) {
    if (s.type === 'webhook_custom_webhook' && !w44.customUrl) return { error: 'Only an owner or admin can copy a webhook step with its own request.' };
    if (BRANCH_TYPES.has(s.type) || POINTER_KEYS.some((k) => (s.config || {})[k])) return { error: 'A branch step cannot be copied. Copy the steps inside it one by one.' };
    return { step: JSON.parse(JSON.stringify(s)) };
  }
  function copyOpen() {
    const s = G.byId(def, openPanel.id);
    if (!s) return;
    const r = plainCopy(s);
    if (r.error) { say(r.error); return; }
    clipboardStep = r.step;
    say(`Copied ${s.name || labelOf(s)}. Ctrl+V pastes it after the open step.`);
  }
  function pasteAfterOpen() {
    if (!clipboardStep) { say('Nothing copied yet. Open a step and press Ctrl+C.'); return; }
    if (!canEdit) { say('Read-only: only an owner or admin can edit.'); return; }
    if (clipboardStep.type === 'webhook_custom_webhook' && !w44.customUrl) { say('Only an owner or admin can paste a webhook step with its own request.'); return; }
    const taken = new Set(def.steps.map((x) => x.id));
    const base = String(clipboardStep.id).slice(0, 30);
    let n = 1; let nid = `${base}_c${n}`;
    while (taken.has(nid)) nid = `${base}_c${++n}`;
    const copy = JSON.parse(JSON.stringify(clipboardStep)); copy.id = nid;
    if (copy.name) copy.name = `${copy.name} copy`.slice(0, 80);
    const next = G.clone(def);
    const at = openPanel && openPanel.kind === 'step' ? next.steps.findIndex((x) => x.id === openPanel.id) + 1 : next.steps.length;
    const prev = at > 0 ? next.steps[at - 1] : null;
    if (prev && (BRANCH_TYPES.has(prev.type) || POINTER_KEYS.some((k) => (prev.config || {})[k]))) { say('Open a plain step to paste after it. A branch cannot take a pasted step after it.'); return; }
    // The canvas follows the next pointers: the copy takes over where the step before it went, and that step now points to the copy.
    if (prev) { if (prev.next) copy.next = prev.next; prev.next = copy.id; }
    next.steps.splice(at, 0, copy);
    commit(G.normalize(next), `Pasted ${copy.name || labelOf(copy)}. Undo takes it out.`);
  }
  // D-A3-008: cut = copy the plain step, then take it out of the flow. Undo puts it back; Ctrl+V pastes the copy after the step before it.
  function cutOpen() {
    if (!canEdit) { say('Read-only: only an owner or admin can edit.'); return; }
    const s = G.byId(def, openPanel.id);
    if (!s) return;
    const r = plainCopy(s);
    if (r.error) { say(r.error); return; }
    const before = G.preds(def, s.id).find((x) => x.id && x.slot === 'next');
    clipboardStep = r.step;
    commit(G.removeStep(def, s.id), `Cut ${s.name || labelOf(s)}. Ctrl+V pastes it after the open step; Undo puts it back.`);
    const prev = before ? G.byId(def, before.id) : null;
    if (prev && !G.isBranch(prev)) openStep(prev.id); else closePanel();
  }
  function moveOpen(dir) {
    const i = def.steps.findIndex((x) => x.id === openPanel.id);
    const t = i >= 0 ? def.steps[i + dir] : null;
    if (t) openStep(t.id);
  }
  // Focus in a field or contenteditable, or text selected on the page: the key belongs to that, not to the builder.
  const editingNow = () => { const a = document.activeElement; return !!a && (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) || a.isContentEditable === true); };
  const selectedText = () => { const sel = window.getSelection ? window.getSelection() : null; return !!sel && String(sel).length > 0; };
  // Returns true when the key was used here.
  function w44Keys(ev, typing) {
    if (!w44.workflowShortcuts) return false;
    if (ev.key === 'Escape' && overlayEl && !overlayEl.hidden) { overlayEl.hidden = true; return true; }
    if (typing || editingNow() || selectedText()) return false;
    const mod = ev.ctrlKey || ev.metaKey;
    const k = ev.key.toLowerCase();
    if (!mod && ev.key === '?' && overlayEl) { overlayEl.hidden = false; ev.preventDefault(); return true; }
    if (mod && k === 'c' && openPanel && openPanel.kind === 'step') { ev.preventDefault(); copyOpen(); return true; }
    if (mod && k === 'x' && openPanel && openPanel.kind === 'step') { ev.preventDefault(); cutOpen(); return true; }
    if (mod && k === 'v' && clipboardStep) { ev.preventDefault(); pasteAfterOpen(); return true; }
    if (!mod && (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') && openPanel && openPanel.kind === 'step') { ev.preventDefault(); moveOpen(ev.key === 'ArrowDown' ? 1 : -1); return true; }
    return false;
  }
  if (w44.workflowShortcuts) {
    const keys = [['?', 'Show this list'], ['Ctrl+Z / Ctrl+Y', 'Undo / redo'], ['Ctrl+S', 'Save the draft'], ['Ctrl+C', 'Copy the open step (a plain step)'], ['Ctrl+X', 'Cut the open step (a plain step); Ctrl+V pastes it'], ['Ctrl+V', 'Paste the copied step after the open step'], ['Up / Down', 'Open the previous / next step'], ['Esc', 'Close the panel or this list']];
    overlayEl = h('div', { class: 'wf-b-keys', hidden: true, role: 'dialog', 'aria-label': 'Keyboard shortcuts' }, h('h3', { text: 'Keyboard shortcuts' }),
      h('dl', {}, keys.map(([key, what]) => [h('dt', { text: key }), h('dd', { text: what })])),
      h('button', { type: 'button', class: 'btn-ghost', onclick: () => { overlayEl.hidden = true; } }, 'Close'));
    root.append(overlayEl);
  }
  if (w44.workflowSwitcher && Array.isArray(lk.workflows) && lk.workflows.length) { // D-A3-010: jump to another workflow
    const sw = h('select', { class: 'btn-ghost', 'aria-label': 'Switch workflow', 'data-wf-switch': '' }, lk.workflows.map((o) => h('option', { value: String(o.id), selected: Number(o.id) === Number(model.workflow_id) }, o.name || `Workflow ${o.id}`)));
    sw.addEventListener('change', () => { if (sw.value && Number(sw.value) !== Number(model.workflow_id)) location.href = `${location.pathname}?project=${encodeURIComponent(root.dataset.project || '')}&w=${encodeURIComponent(sw.value)}`; });
    const anchor = bar.tools || bar.save;
    if (anchor && anchor.parentElement) anchor.parentElement.insertBefore(sw, anchor);
  }
  if (w44.workflowResolveErrors && bar.problems) { // D-A3-012: the count opens the list
    bar.problems.setAttribute('role', 'button'); bar.problems.tabIndex = 0;
    bar.problems.addEventListener('click', openProblems);
    bar.problems.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); openProblems(); } });
  }
  if (w44.workflowPanelResize && panel) { // D-A3-011: drag or arrow-key the panel's left edge; full screen. Width kept per viewer.
    const KEY = 'wfb-panel-width';
    const clampW = (px) => Math.max(260, Math.min(Math.round(px), Math.round(window.innerWidth * 0.9)));
    const setW = (px) => { const v = clampW(px); panel.style.flexBasis = `${v}px`; try { localStorage.setItem(KEY, String(v)); } catch { /* private window: not remembered */ } };
    try { const saved = Number(localStorage.getItem(KEY)); if (saved > 0) panel.style.flexBasis = `${clampW(saved)}px`; } catch { /* not remembered */ }
    const grip = h('div', { class: 'wf-b-grip', role: 'separator', tabindex: 0, 'aria-orientation': 'vertical', 'aria-label': 'Resize the settings panel' });
    panel.after(grip);
    let drag = null;
    grip.addEventListener('pointerdown', (ev) => { drag = { x: ev.clientX, w: panel.getBoundingClientRect().width }; ev.preventDefault(); });
    grip.addEventListener('pointermove', (ev) => { if (drag) panel.style.flexBasis = `${clampW(drag.w - (ev.clientX - drag.x))}px`; });
    const endDrag = (ev) => { if (drag) { setW(drag.w - (ev.clientX - drag.x)); drag = null; } };
    grip.addEventListener('pointerup', endDrag); grip.addEventListener('pointercancel', () => { drag = null; });
    grip.addEventListener('keydown', (ev) => {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      ev.preventDefault(); const cur = panel.getBoundingClientRect().width; setW(ev.key === 'ArrowLeft' ? cur + 20 : cur - 20);
    });
    const full = h('button', { type: 'button', class: 'btn-ghost', 'aria-pressed': 'false', 'data-wf-full': '' }, wt('Full screen'));
    full.addEventListener('click', () => { const on = !root.classList.contains('wf-b-full'); root.classList.toggle('wf-b-full', on); full.setAttribute('aria-pressed', String(on)); full.textContent = on ? wt('Exit full screen') : wt('Full screen'); });
    const anchor = bar.tools || bar.save;
    if (anchor && anchor.parentElement) anchor.parentElement.insertBefore(full, anchor);
  }

  // For tests and the page's own scripts: read the working definition.
  root.wfBuilder = { definition: () => G.clone(def), isDirty, save, undo, redo };
  render();
})();
