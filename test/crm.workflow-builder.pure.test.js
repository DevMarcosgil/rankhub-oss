// test/crm.workflow-builder.pure.test.js — no database. The canvas editor's graph logic (public/workflow-graph.js, loaded
// exactly as the browser loads it) against the server's validateDefinition: every edit the editor can make must produce a
// definition the form builder's validation accepts, and the run order the engine follows (nextInOrder / then / else)
// must be the order the owner drew.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const wf = await import('../src/crm/workflows.js');

const ctx = {}; ctx.globalThis = ctx; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(new URL('../public/workflow-graph.js', import.meta.url), 'utf8'), ctx);
const G = ctx.WFGraph;
const clean = (v) => JSON.parse(JSON.stringify(v)); // out of the vm realm
const step = (id, type = 'add_contact_tag', config = { tag: id }) => ({ id, type, config });
const def = (...steps) => ({ trigger: { type: 'manual', filters: {} }, steps });
// The engine's walk: plain steps by nextInOrder, if_else by then/else ('end' or empty = finish), a wait with a timeout path by its resume path.
function walk(d, { yes = true, maxSteps = 40 } = {}) {
  const out = []; let cur = d.steps[0]?.id;
  for (let i = 0; cur && i < maxSteps; i++) {
    const s = d.steps.find((x) => x.id === cur);
    out.push(cur);
    if (s.type === 'if_else') { const t = yes ? s.config.then : s.config.else; cur = t === 'end' ? '' : t || wf.nextInOrder(d, s); }
    else if (s.type === 'end') cur = '';
    else if (s.type === 'go_to') cur = s.config.target === 'end' ? '' : s.config.target;
    else cur = wf.nextInOrder(d, s);
  }
  return out;
}
const valid = (d) => wf.validateDefinition(clean(d)); // throws on anything the form builder would refuse

test('normalize writes every pointer out and keeps the order a form-built definition had', () => {
  const legacy = def(step('a'), step('c', 'if_else', { field: 'tag', op: 'has', value: 'x', then: 'a2', else: 'end' }), step('a2'), step('b'));
  const n = clean(G.normalize(legacy));
  assert.equal(n.steps.find((s) => s.id === 'a').next, 'c');
  assert.equal(n.steps.find((s) => s.id === 'c').config.then, 'a2');
  assert.equal(n.steps.find((s) => s.id === 'c').config.else, 'end');
  assert.equal(n.steps.find((s) => s.id === 'b').next, 'end');
  assert.deepEqual(walk(n), walk(legacy), 'the same run order as before normalizing');
  assert.deepEqual(walk(n, { yes: false }), walk(legacy, { yes: false }));
  valid(n);
  // An if_else with no then/else falls through to the next step in the list, as the engine does.
  const loose = clean(G.normalize(def(step('c', 'if_else', { field: 'tag', op: 'has', value: 'x' }), step('b'))));
  assert.equal(loose.steps[0].config.then, 'b');
  assert.equal(loose.steps[0].config.else, 'b');
});

test('insert on the trigger, mid-flow, on an arm and at the end keeps the flow connected', () => {
  let d = G.normalize(def(step('a'), step('b')));
  d = G.insertAt(d, { slot: 'trigger' }, step('t0'));
  assert.deepEqual(walk(clean(d)), ['t0', 'a', 'b']);
  d = G.insertAt(d, { id: 'a', slot: 'next' }, step('m'));
  assert.deepEqual(walk(clean(d)), ['t0', 'a', 'm', 'b']);
  d = G.insertAt(d, { id: 'b', slot: 'next' }, step('z'));
  assert.deepEqual(walk(clean(d)), ['t0', 'a', 'm', 'b', 'z']);
  // A new If/Else sends its Yes path on and ends its No path; steps added on the No arm stay on that arm.
  d = G.insertAt(d, { id: 'm', slot: 'next' }, step('if', 'if_else', { field: 'tag', op: 'has', value: 'v' }));
  assert.deepEqual(walk(clean(d), { yes: true }), ['t0', 'a', 'm', 'if', 'b', 'z']);
  assert.deepEqual(walk(clean(d), { yes: false }), ['t0', 'a', 'm', 'if']);
  d = G.insertAt(d, { id: 'if', slot: 'else' }, step('no1'));
  assert.deepEqual(walk(clean(d), { yes: false }), ['t0', 'a', 'm', 'if', 'no1']);
  assert.deepEqual(walk(clean(d), { yes: true }), ['t0', 'a', 'm', 'if', 'b', 'z']);
  valid(d);
  assert.equal(d.steps[0].id, 't0', 'the entry is first in the list, so the engine starts there');
  assert.deepEqual(clean(G.orphans(d)), []);
});

test('a wait with a timeout path is drawn as two arms that meet again', () => {
  const d = G.normalize(def(step('w', 'wait', { mode: 'until_reply', timeout_amount: '2', timeout_unit: 'days', timeout_to: 'late' }), step('replied'), step('late', 'add_note', { body: 'x' }), step('after')));
  assert.equal(clean(d.steps.find((s) => s.id === 'w')).next, 'replied');
  assert.equal(G.findMerge(d, 'replied', 'late'), 'late', 'the replied path runs on into the timeout step, so they meet there');
  const slots = clean(G.slots(d.steps[0]));
  assert.deepEqual(slots.map((s) => s.label), ['Replied', 'Timed out']);
  // A plain wait has one way on.
  assert.equal(clean(G.slots(step('w2', 'wait', { mode: 'duration', amount: '1', unit: 'days' }))).length, 1);
});

test('merge point: the first step both arms reach', () => {
  const d = G.normalize(def(
    step('c', 'if_else', { field: 'tag', op: 'has', value: 'x', then: 'y1', else: 'n1' }),
    step('y1'), step('y2'), step('n1'), step('join'), step('tail'),
  ));
  // y1 -> y2 -> n1 (list order) so both arms meet at n1.
  assert.equal(G.findMerge(d, 'y1', 'n1'), 'n1');
  const separate = G.normalize(def(step('c', 'if_else', { field: 'tag', op: 'has', value: 'x', then: 'y', else: 'n' }), step('y', 'add_note', { body: 'a' }), step('e1', 'end', {}), step('n', 'add_note', { body: 'b' })));
  assert.equal(G.findMerge(separate, 'y', 'n'), null, 'arms that both end never meet');
});

test('delete joins the steps around it; deleting an If/Else keeps Yes and drops steps only the No path ran', () => {
  let d = G.normalize(def(step('a'), step('b'), step('c')));
  assert.deepEqual(walk(clean(G.removeStep(d, 'b'))), ['a', 'c']);
  assert.deepEqual(walk(clean(G.removeStep(d, 'a'))), ['b', 'c'], 'deleting the first step makes the next one the entry');
  assert.deepEqual(walk(clean(G.removeStep(d, 'c'))), ['a', 'b']);
  assert.deepEqual(clean(G.removeStep(G.removeStep(G.removeStep(d, 'a'), 'b'), 'c').steps), []);
  const branchy = G.normalize(def(
    step('c', 'if_else', { field: 'tag', op: 'has', value: 'x', then: 'y', else: 'n' }),
    step('y', 'add_note', { body: 'y' }), step('e1', 'end', {}), step('n', 'add_note', { body: 'n' }), step('n2', 'add_note', { body: 'n2' }),
  ));
  const r = clean(G.removeStep(branchy, 'c'));
  assert.deepEqual(r.steps.map((s) => s.id), ['y', 'e1'], 'the No path steps went with the If/Else');
  valid(r);
  // A pointer to a deleted step moves on to what followed it, including a go_to.
  const loop = G.normalize(def(step('a'), step('b'), step('g', 'go_to', { target: 'b' })));
  const l = clean(G.removeStep(loop, 'b'));
  assert.equal(l.steps.find((s) => s.id === 'g').config.target, 'g', 'a go_to that pointed at b now points at what followed b');
  valid(l);
});

test('move swaps a plain step with its neighbour, never across a branch', () => {
  const d = G.normalize(def(step('a'), step('b'), step('c')));
  assert.deepEqual(walk(clean(G.moveStep(d, 'a', 'down'))), ['b', 'a', 'c']);
  assert.deepEqual(walk(clean(G.moveStep(d, 'c', 'up'))), ['a', 'c', 'b']);
  assert.deepEqual(walk(clean(G.moveStep(d, 'b', 'down'))), ['a', 'c', 'b']);
  assert.equal(G.moveStep(d, 'a', 'up'), null, 'nothing above the first step but the trigger');
  assert.equal(G.moveStep(d, 'c', 'down'), null);
  const branchy = G.normalize(def(step('a'), step('c', 'if_else', { field: 'tag', op: 'has', value: 'x', then: 'y', else: 'end' }), step('y')));
  assert.equal(G.moveStep(branchy, 'a', 'down'), null, 'a step does not move below an If/Else');
  assert.equal(G.moveStep(branchy, 'c', 'down'), null, 'an If/Else does not move');
  assert.equal(G.moveStep(branchy, 'y', 'up'), null, 'a step on an arm does not move up out of it');
  valid(G.moveStep(d, 'a', 'down'));
});

test('a long random editing session keeps every definition valid, connected and runnable', () => {
  // Seeded, so a failure replays.
  let seed = 20261017; const rnd = (n) => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed % n; };
  let d = G.normalize(def(step('s0')));
  let made = 0;
  for (let i = 0; i < 400; i++) {
    const refs = [{ slot: 'trigger' }];
    for (const s of d.steps) for (const sl of clean(G.slots(s))) refs.push({ id: s.id, slot: sl.slot });
    const op = rnd(10);
    if (op < 5 && d.steps.length < 45) {
      const ref = refs[rnd(refs.length)];
      const kind = rnd(6);
      const id = `n${made++}`;
      const s = kind === 0 ? step(id, 'if_else', { field: 'tag', op: 'has', value: 'v' }) : kind === 1 ? step(id, 'wait', { mode: 'duration', amount: '1', unit: 'days' }) : kind === 2 ? step(id, 'wait', { mode: 'until_reply', timeout_amount: '1', timeout_to: 'end' }) : step(id);
      d = G.insertAt(d, ref, s);
    } else if (op < 7 && d.steps.length > 1) d = G.removeStep(d, d.steps[rnd(d.steps.length)].id);
    else if (op < 9) { const m = G.moveStep(d, d.steps[rnd(d.steps.length)].id, rnd(2) ? 'up' : 'down'); if (m) d = m; }
    const plain = clean(d);
    valid(plain);
    assert.deepEqual(clean(G.orphans(d)), [], `step ${i}: nothing is left unconnected`);
    assert.ok(plain.steps.length === 0 || walk(plain).length >= 1);
    const ids = plain.steps.map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length, 'ids stay unique');
    // Every pointer lands on a real step or end.
    for (const s of plain.steps) for (const sl of clean(G.slots(s))) { const t = G.getPtr(s, sl.slot); assert.ok(t === 'end' || ids.includes(t), `${s.id}.${sl.slot} -> ${t}`); }
  }
});
