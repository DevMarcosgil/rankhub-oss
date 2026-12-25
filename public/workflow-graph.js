// public/workflow-graph.js — the workflow definition as a graph (canvas editor, 2026-10-17).
// Pure functions on the ONE definition format ({ trigger, steps: [{ id, type, config, next?, disabled?, name? }] }); no
// DOM, so test/crm.workflow-builder.pure.test.js loads this file as-is. The server stays the judge: every save goes
// through validateDefinition, this file only keeps the pointers consistent while the owner edits.
//
// Where a step goes next:  plain step -> step.next      if_else -> config.then / config.else
//                          wait with config.timeout_to -> step.next (it happened) and config.timeout_to (it timed out)
//                          go_to -> config.target         end -> nowhere
// A missing pointer means "the next step in list order" for a definition the form builder wrote; normalize() writes
// every pointer out, so the editor never relies on list order. 'end' means the workflow finishes there.
(function (root) {
  'use strict';
  const END = 'end';
  const clone = (v) => JSON.parse(JSON.stringify(v));
  const isIf = (s) => s.type === 'if_else' || s.type === 'split_a_b' || s.type === 'whatsapp_window_check'; // Split (A/B) is drawn like If/Else: then = path A, else = path B
  const isWaitBranch = (s) => s.type === 'wait' && !!(s.config && s.config.timeout_to);
  // W4.4 D-A3-051 Router: rules r1..r5 (config r<n>_field / r<n>_then; a rule with no field is off) and the default path (else).
  const isRouter = (s) => s.type === 'router';
  const RULE_SLOT = /^r([1-5])$/;
  // lane F D-A3-050 Loop: config.body (each pass) and config.done (when finished); drawn like If/Else with two arms.
  const isLoop = (s) => s.type === 'loop';
  const ruleNums = (s) => { const c = s.config || {}; const out = []; for (let n = 1; n <= 5; n++) if (String(c['r' + n + '_field'] ?? '').trim()) out.push(n); return out; };
  const isBranch = (s) => isIf(s) || isWaitBranch(s) || isRouter(s) || isLoop(s);
  const isTerminal = (s) => s.type === 'end' || s.type === 'go_to';
  const byId = (def, id) => def.steps.find((s) => s.id === id) || null;

  // The pointer slots a step has, in drawing order, with the arm's name.
  function slots(s) {
    if (isIf(s)) return s.type === 'split_a_b' ? [{ slot: 'then', label: 'Path A' }, { slot: 'else', label: 'Path B' }] : [{ slot: 'then', label: 'Yes' }, { slot: 'else', label: 'No' }];
    if (isLoop(s)) return [{ slot: 'body', label: 'Each pass' }, { slot: 'done', label: 'When finished' }];
    if (isWaitBranch(s)) return [{ slot: 'next', label: s.config.mode === 'until_reply' ? 'Replied' : s.config.mode === 'until_team_reply' ? 'Team replied' : 'Happened' }, { slot: 'timeout', label: 'Timed out' }];
    if (isRouter(s)) { const arms = ruleNums(s).map((n) => ({ slot: 'r' + n, label: 'Rule ' + n })); return arms.length ? [...arms, { slot: 'else', label: 'No match' }] : [{ slot: 'else', label: 'Next' }]; }
    if (isTerminal(s)) return [];
    return [{ slot: 'next', label: '' }];
  }
  function getPtr(s, slot) {
    if (RULE_SLOT.test(slot)) return (s.config && s.config[slot + '_then']) || END;
    if (slot === 'then') return (s.config && s.config.then) || END;
    if (slot === 'else') return (s.config && s.config.else) || END;
    if (slot === 'body') return (s.config && s.config.body) || END;
    if (slot === 'done') return (s.config && s.config.done) || END;
    if (slot === 'timeout') return (s.config && s.config.timeout_to) || END;
    return s.next || END;
  }
  function setPtr(s, slot, target) {
    s.config = s.config || {};
    if (RULE_SLOT.test(slot)) { s.config[slot + '_then'] = target || END; return; }
    if (slot === 'then' || slot === 'else' || slot === 'body' || slot === 'done') s.config[slot] = target || END;
    else if (slot === 'timeout') s.config.timeout_to = target || END;
    else s.next = target || END;
  }

  // Writes every pointer out (see the header). Returns a new definition.
  function normalize(input) {
    const def = clone(input || {});
    def.trigger = def.trigger || { type: '', filters: {} };
    def.steps = Array.isArray(def.steps) ? def.steps : [];
    const ids = new Set(def.steps.map((s) => s.id));
    def.steps.forEach((s, i) => {
      s.config = s.config || {};
      const after = def.steps[i + 1] ? def.steps[i + 1].id : END;
      const fix = (v) => (v === END || (v && ids.has(v)) ? v : null);
      if (isRouter(s)) { // a rule that is on gets a target (the next step when it was never set); a rule that is off keeps its target unless it points at nothing
        const on = ruleNums(s);
        for (let n = 1; n <= 5; n++) {
          const k = 'r' + n + '_then';
          if (on.includes(n)) s.config[k] = fix(s.config[k]) || (s.config[k] === undefined || s.config[k] === '' ? after : END);
          else if (s.config[k] && !fix(s.config[k])) delete s.config[k];
        }
        s.config.else = fix(s.config.else) || (s.config.else === undefined || s.config.else === '' ? after : END);
        delete s.next;
      } else if (isLoop(s)) {
        s.config.body = fix(s.config.body) || (s.config.body === undefined || s.config.body === '' ? after : END);
        s.config.done = fix(s.config.done) || END;
        delete s.next;
      } else if (isIf(s)) {
        s.config.then = fix(s.config.then) || (s.config.then === undefined || s.config.then === '' ? after : END);
        s.config.else = fix(s.config.else) || (s.config.else === undefined || s.config.else === '' ? after : END);
        delete s.next;
      } else if (s.type === 'end' || s.type === 'go_to') {
        delete s.next;
      } else {
        s.next = fix(s.next) || after;
        if (s.type === 'wait' && s.config.timeout_to && !fix(s.config.timeout_to)) s.config.timeout_to = END;
      }
    });
    return order(def);
  }

  const entryId = (def) => (def.steps[0] ? def.steps[0].id : END);
  function targets(s) { return slots(s).map((x) => getPtr(s, x.slot)).filter((t) => t !== END); }
  // Ids reachable from `start`, depth first in drawing order (the first arm before the second). go_to is followed once.
  function reach(def, start) {
    const seen = []; const mark = new Set();
    const walk = (id) => {
      if (!id || id === END || mark.has(id)) return;
      const s = byId(def, id); if (!s) return;
      mark.add(id); seen.push(id);
      for (const t of targets(s)) walk(t);
      if (s.type === 'go_to' && s.config && s.config.target) walk(s.config.target);
    };
    walk(start);
    return seen;
  }
  // The steps one path runs through, in order, from `start` (forward arrows only).
  function forwardFrom(def, start) {
    const out = []; const mark = new Set();
    const walk = (id) => { if (!id || id === END || mark.has(id)) return; const s = byId(def, id); if (!s) return; mark.add(id); out.push(id); for (const t of targets(s)) walk(t); };
    walk(start);
    return out;
  }
  // First step every given path runs into, or null when they never meet. Forward arrows only (a go_to back is not a merge).
  function findMergeAll(def, starts) {
    if (!starts.length) return null;
    const [first, ...rest] = starts.map((x) => forwardFrom(def, x));
    const others = rest.map((f) => new Set(f));
    return first.find((id) => others.every((o) => o.has(id))) || null;
  }
  // First step both arms run into, or null when they never meet. Forward arrows only (a go_to back is not a merge).
  function findMerge(def, a, b) { return findMergeAll(def, [a, b]); }
  // Steps in run order: the entry first, then depth first. Steps nothing reaches stay at the end.
  function order(def) {
    const first = def.steps.length ? reach(def, def.steps[0].id) : [];
    const rest = def.steps.map((s) => s.id).filter((id) => !first.includes(id));
    const map = new Map(def.steps.map((s) => [s.id, s]));
    def.steps = [...first, ...rest].map((id) => map.get(id));
    return def;
  }
  function orphans(def) {
    const live = new Set(reach(def, entryId(def)));
    return def.steps.filter((s) => !live.has(s.id)).map((s) => s.id);
  }
  function newId(def) {
    const used = new Set(def.steps.map((s) => s.id));
    for (let i = 1; i < 10000; i++) { const id = `s${i}`; if (!used.has(id)) return id; }
    return `s${Date.now().toString(36)}`;
  }
  // Every pointer that leads to `id`: [{ id: <owner step id> | null for the trigger, slot }].
  function preds(def, id) {
    const out = [];
    if (entryId(def) === id) out.push({ id: null, slot: 'trigger' });
    for (const s of def.steps) for (const x of slots(s)) if (getPtr(s, x.slot) === id) out.push({ id: s.id, slot: x.slot });
    return out;
  }
  // Retargets one connector.
  function point(def, ref, target) {
    if (ref.slot === 'trigger') {
      // The entry is the first step in the list: put the target there.
      const t = byId(def, target);
      if (t) { def.steps = [t, ...def.steps.filter((s) => s !== t)]; }
      return;
    }
    setPtr(byId(def, ref.id), ref.slot, target);
  }

  // Puts `step` on the connector `ref` ({ slot: 'trigger' } or { id, slot }): the connector's old target becomes what
  // the new step runs next. A new If/Else sends its Yes arm on to the old target and ends its No arm.
  function insertAt(input, ref, step) {
    const def = clone(input);
    const s = clone(step); s.config = s.config || {};
    const old = ref.slot === 'trigger' ? entryId(def) : getPtr(byId(def, ref.id), ref.slot);
    if (isRouter(s)) { const nums = ruleNums(s); if (nums.length) { s.config['r' + nums[0] + '_then'] = old; s.config.else = END; } else s.config.else = old; delete s.next; }
    else if (isLoop(s)) { s.config.body = old; s.config.done = END; delete s.next; }
    else if (isIf(s)) { s.config.then = old; s.config.else = END; delete s.next; }
    else if (!isTerminal(s)) s.next = old;
    def.steps.push(s);
    if (ref.slot === 'trigger') def.steps = [s, ...def.steps.filter((x) => x !== s)];
    else setPtr(byId(def, ref.id), ref.slot, s.id);
    return order(def);
  }
  // Takes a step out and joins the steps around it. An If/Else keeps its Yes arm in the flow; steps only the removed
  // path reached go with it. A pointer to a removed step moves to what followed it.
  function removeStep(input, id) {
    const def = clone(input);
    const s = byId(def, id);
    if (!s) return def;
    const before = new Set(reach(def, entryId(def)));
    let follow;
    if (isRouter(s)) follow = getPtr(s, 'else');
    else if (isLoop(s)) follow = getPtr(s, 'done');
    else if (isIf(s)) follow = getPtr(s, 'then');
    else if (s.type === 'go_to') follow = (s.config && s.config.target) || END;
    else if (isTerminal(s)) follow = END;
    else follow = getPtr(s, 'next');
    if (follow === id) follow = END;
    const wasEntry = entryId(def) === id;
    def.steps = def.steps.filter((x) => x.id !== id);
    const gone = new Set([id]);
    const redirect = (v) => (gone.has(v) ? follow : v);
    const rewrite = () => def.steps.forEach((x) => {
      if (x.next) x.next = redirect(x.next) || END;
      for (const k of ['then', 'else', 'timeout_to', 'target', 'r1_then', 'r2_then', 'r3_then', 'r4_then', 'r5_then']) if (x.config && x.config[k]) x.config[k] = redirect(x.config[k]) || END;
      if (isLoop(x)) for (const k of ['body', 'done']) if (x.config && x.config[k]) x.config[k] = redirect(x.config[k]) || END; // only a loop's own pointers (a note's body text is never a step id)
    });
    rewrite();
    if (wasEntry && follow !== END) { const f = byId(def, follow); if (f) def.steps = [f, ...def.steps.filter((x) => x !== f)]; }
    // Steps that were reachable and now are not (the dropped arm) go too.
    const after = new Set(reach(def, entryId(def)));
    const drop = def.steps.filter((x) => before.has(x.id) && !after.has(x.id)).map((x) => x.id);
    if (drop.length) {
      drop.forEach((d) => gone.add(d));
      def.steps = def.steps.filter((x) => !gone.has(x.id));
      rewrite();
    }
    // A go_to or branch left pointing at nothing ends there.
    def.steps.forEach((x) => { if (x.type === 'go_to' && x.config && !x.config.target) x.config.target = END; });
    return order(def);
  }
  // Moves a plain step one place along its path ('up' or 'down'). Returns the new definition, or null when it cannot move.
  function moveStep(input, id, dir) {
    const def = clone(input);
    const plain = (s) => s && !isBranch(s) && !isTerminal(s);
    const x = byId(def, id);
    if (!plain(x)) return null;
    let top = x;
    if (dir === 'up') {
      const p = preds(def, id);
      if (p.length !== 1 || !p[0].id || p[0].slot !== 'next') return null;
      top = byId(def, p[0].id);
      if (!plain(top)) return null;
    }
    const lower = byId(def, top.next);
    if (!plain(lower)) return null;
    if (preds(def, top.id).length !== 1 || preds(def, lower.id).length !== 1) return null;
    const above = preds(def, top.id)[0];
    const afterLower = lower.next || END;
    point(def, above, lower.id);
    lower.next = top.id;
    top.next = afterLower;
    return order(def);
  }
  // Which steps point somewhere that does not exist, or run in a loop with no wait in it (a hint, not a rule).
  function problems(def) {
    const ids = new Set(def.steps.map((s) => s.id)); const out = [];
    for (const s of def.steps) for (const t of targets(s)) if (!ids.has(t)) out.push({ id: s.id, message: `points to a missing step ${t}` });
    return out;
  }

  root.WFGraph = { END, normalize, entryId, slots, getPtr, setPtr, reach, findMerge, findMergeAll, order, orphans, newId, preds, insertAt, removeStep, moveStep, problems, isBranch, isIf, isWaitBranch, isRouter, isLoop, ruleNums, isTerminal, byId, clone };
}(typeof globalThis !== 'undefined' ? globalThis : this));
