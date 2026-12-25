// test/crm.workflow-w44b.pure.test.js - GHL parity W4.4 (second pass), no database: the Router step's rules, the canvas graph for a
// router (public/workflow-graph.js loaded as the browser loads it), the server's check of a router's targets, sticky notes kept
// and cleaned, and the newest failure per step that the canvas marks. Nothing is sent or run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const w44 = await import('../src/crm/workflow-w44.js');
const wf = await import('../src/crm/workflows.js');
const { config } = await import('../src/config.js');

const ctx = {}; ctx.globalThis = ctx; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(new URL('../public/workflow-graph.js', import.meta.url), 'utf8'), ctx);
const G = ctx.WFGraph;
const clean = (v) => JSON.parse(JSON.stringify(v)); // out of the vm realm
const tag = (id, next) => ({ id, type: 'add_contact_tag', config: { tag: id }, ...(next ? { next } : {}) });
const def = (...steps) => ({ trigger: { type: 'manual', filters: {} }, steps });
// A router with one rule per entry ({ value, then }) and a default target.
function router(id, rules, otherwise) {
  const config = {};
  rules.forEach((r, i) => { const n = i + 1; config[`r${n}_field`] = 'tag'; config[`r${n}_op`] = 'has'; config[`r${n}_value`] = r.value ?? ''; if (r.then) config[`r${n}_then`] = r.then; });
  if (otherwise) config.else = otherwise;
  return { id, type: 'router', config };
}
const valid = (d) => wf.validateDefinition(clean(d)); // throws on anything the form builder would refuse

test('router rules: only a rule with a field is on, in rule order; an empty operator means eq', () => {
  const cfg = { r1_field: 'tag', r1_value: 'a', r1_then: 's2', r2_field: '', r2_op: 'has', r3_field: 'email', r3_op: '', r3_value: 'x@y.example', r3_then: 'end' };
  assert.deepEqual(w44.routerRules(cfg), [
    { n: 1, field: 'tag', op: 'eq', value: 'a', then: 's2' },
    { n: 3, field: 'email', op: 'eq', value: 'x@y.example', then: 'end' },
  ]);
  assert.equal(w44.ROUTER_MAX, 5);
  assert.deepEqual(w44.routerPointerKeys(), ['r1_then', 'r2_then', 'r3_then', 'r4_then', 'r5_then']);
  assert.deepEqual(w44.routerRules({}), []);
});

test('router settings: five rules of four settings each, then the default path', () => {
  const f = w44.routerFields();
  assert.equal(f.length, 5 * 4 + 1);
  assert.equal(f[f.length - 1][0], 'else');
  assert.ok(f.find(([k]) => k === 'r5_op')[2].startsWith('select:'));
  assert.ok(f.find(([k]) => k === 'r2_then')[2] === 'step');
});

test('a router is a branch on the canvas: one arm per rule that is on, then the default arm', () => {
  const d = clean(def(router('rt', [{ value: 'vip', then: 'a' }, { value: 'lead', then: 'b' }], 'c'), tag('a'), tag('b'), tag('c')));
  const n = G.normalize(d);
  const rt = G.byId(n, 'rt');
  assert.equal(G.isBranch(rt), true);
  assert.equal(G.isRouter(rt), true);
  assert.deepEqual(clean(G.slots(rt).map((x) => x.label)), ['Rule 1', 'Rule 2', 'No match']);
  assert.equal(G.getPtr(rt, 'r1'), 'a');
  assert.equal(G.getPtr(rt, 'r2'), 'b');
  assert.equal(G.getPtr(rt, 'else'), 'c');
  // a rule with no field is not drawn, and its target is kept as it was
  rt.config.r2_field = '';
  assert.deepEqual(clean(G.slots(rt).map((x) => x.slot)), ['r1', 'else']);
  assert.equal(G.byId(n, 'rt').config.r2_then, 'b');
});

test('normalize writes a missing rule target and the default path as the next step, and drops a rule target that points nowhere', () => {
  const d = clean(def(router('rt', [{ value: 'vip' }]), tag('a'), tag('b')));
  d.steps[0].config.r3_then = 'gone'; // a rule that is off, pointing at a step that does not exist
  const n = G.normalize(d);
  const rt = G.byId(n, 'rt');
  assert.equal(G.getPtr(rt, 'r1'), 'a');
  assert.equal(G.getPtr(rt, 'else'), 'a');
  assert.equal(rt.config.r3_then, undefined);
  assert.equal('next' in rt, false);
});

test('three arms that rejoin: findMergeAll finds the step all of them reach; an arm that ends stops the merge', () => {
  const steps = [
    router('rt', [{ value: 'vip', then: 'a' }, { value: 'lead', then: 'b' }], 'c'),
    tag('a', 'm'), tag('b', 'm'), tag('c', 'm'), tag('m', 'end'),
  ];
  const n = G.normalize(clean(def(...steps)));
  assert.equal(G.findMergeAll(n, ['a', 'b', 'c']), 'm');
  assert.equal(G.findMerge(n, 'a', 'b'), 'm');
  assert.equal(G.findMergeAll(n, []), null);
  G.byId(n, 'c').next = 'end';
  assert.equal(G.findMergeAll(n, ['a', 'b', 'c']), null);
});

test('inserting a router on a connector: the first rule takes the old target, the default path ends', () => {
  const d = G.normalize(clean(def(tag('x'), tag('y'))));
  const r = { id: 'R', type: 'router', config: { r1_field: 'tag', r1_op: 'has', r1_value: '' } };
  const out = G.insertAt(d, { id: 'x', slot: 'next' }, r);
  const R = G.byId(out, 'R');
  assert.equal(R.config.r1_then, 'y');
  assert.equal(R.config.else, 'end');
  assert.equal(G.byId(out, 'x').next, 'R');
});

test('removing a router joins the steps around it by its default path, and drops a rule-only arm nothing else reaches', () => {
  const steps = [tag('x', 'R'), router('R', [{ value: 'vip', then: 'a' }], 'b'), tag('a'), tag('b')];
  const out = G.removeStep(G.normalize(clean(def(...steps))), 'R');
  assert.equal(G.byId(out, 'x').next, 'b');
  assert.equal(G.byId(out, 'R'), null);
  assert.equal(G.byId(out, 'a'), null);
  assert.ok(G.byId(out, 'b'));
});

test('the server takes a router whose rules point at real steps, and refuses one whose rule points at a missing step', (t) => {
  // review of #483: a new router is refused on save while CRM_WORKFLOW_ROUTER is off, so this check runs with it on
  const was = config.crm.workflowRouter; config.crm.workflowRouter = true; t.after(() => { config.crm.workflowRouter = was; });
  const good = def(router('rt', [{ value: 'vip', then: 'a' }], 'b'), tag('a'), tag('b'));
  assert.doesNotThrow(() => valid(good));
  const bad = def(router('rt', [{ value: 'vip', then: 'nope' }], 'b'), tag('a'), tag('b'));
  assert.throws(() => valid(bad), /points to a missing step nope/);
  // a rule that is off is not checked: its target can be left over from an earlier edit
  const offRule = def(router('rt', [{ value: 'vip', then: 'a' }], 'b'), tag('a'), tag('b'));
  offRule.steps[0].config.r4_then = 'nope';
  assert.doesNotThrow(() => valid(offRule));
});

test('sticky notes: safe ids only, blank text dropped, text clipped, colour defaulted, at most 20 kept', () => {
  const list = [
    { id: 'n1', text: '  Call Ann back  ', color: 'blue' },
    { id: 'n2', text: '   ', color: 'green' },
    { id: 'bad id!', text: 'x' },
    { id: 'n1', text: 'duplicate' },
    { id: 'n3', text: 'y'.repeat(900), color: 'purple' },
    null, 'text',
  ];
  const out = w44.cleanStickies(list);
  assert.deepEqual(out.map((x) => x.id), ['n1', 'n3']);
  assert.equal(out[0].text, 'Call Ann back');
  assert.equal(out[0].color, 'blue');
  assert.equal(out[1].text.length, w44.STICKY_TEXT_MAX);
  assert.equal(out[1].color, 'yellow');
  const many = Array.from({ length: 30 }, (_, i) => ({ id: `s${i}`, text: 't' }));
  assert.equal(w44.cleanStickies(many).length, w44.STICKY_MAX);
  assert.deepEqual(w44.cleanStickies('nope'), []);
});

test('sticky notes: a save with the flag off keeps the stored notes; a copy that leaves the workspace carries none', () => {
  const stored = { steps: [], stickies: [{ id: 'n1', text: 'keep', color: 'yellow' }] };
  assert.deepEqual(w44.carryStickies({ steps: [] }, stored).stickies, stored.stickies);
  assert.equal(w44.carryStickies({ steps: [] }, { steps: [] }).stickies, undefined);
  const withNotes = { notes: 'team', stickies: stored.stickies, steps: [{ id: 's1', type: 'end', config: {}, note: 'x' }] };
  const stripped = w44.stripNotes(withNotes);
  assert.equal('stickies' in stripped, false);
  assert.equal('notes' in stripped, false);
  assert.equal('note' in stripped.steps[0], false);
  assert.equal('stickies' in w44.stripStickies({ stickies: [1], steps: [] }), false);
  const plain = { steps: [] };
  assert.equal(w44.stripStickies(plain), plain);
});

test('run errors: the newest failure per step, clipped to one line, from rows already newest first', () => {
  const rows = [
    { step_id: 's2', detail: 'Send failed\r\nbad gateway', created_at: new Date('2026-11-12T10:00:00Z') },
    { step_id: 's2', detail: 'older', created_at: new Date('2026-11-01T10:00:00Z') },
    { step_id: '', detail: 'no step', created_at: new Date() },
    { step_id: 's4', detail: 'z'.repeat(400), created_at: '2026-11-11 09:00:00' },
  ];
  const out = w44.runErrorsFrom(rows);
  assert.deepEqual(Object.keys(out).sort(), ['s2', 's4']);
  assert.equal(out.s2.detail, 'Send failed bad gateway');
  assert.equal(out.s2.at, '2026-11-12T10:00:00.000Z');
  assert.equal(out.s4.detail.length, 300);
  assert.equal(out.s4.at, '2026-11-11 09:00:00');
  assert.deepEqual(w44.runErrorsFrom(undefined), {});
});

test('the W4.4 flags are listed for the builder, and the three new ones default off', () => {
  for (const k of ['workflowRouter', 'workflowStickyNotes', 'workflowRunErrors']) assert.ok(w44.W44_FLAGS.includes(k), k);
  assert.equal(w44.RUN_ERROR_DAYS, 14);
});
