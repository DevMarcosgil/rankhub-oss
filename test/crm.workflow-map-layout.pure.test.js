import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutWorkflowMap, namedWorkflowTargets, MAP_NEIGHBOR_LIMIT, MAP_FOCUS_LIMIT } from '../src/crm/workflow-map-layout.js';

const wf = (id, name, folder = 'Operations') => ({ id, name, folder, status: 'draft' });
const edge = (from, to, kind = 'add', rest = {}) => ({ from, to, kind, ...rest });
const fixture = {
  nodes: [wf(1, 'Intake'), wf(2, 'Follow up')],
  linked: [wf(3, 'Finished')],
  edges: [edge(1, 2), edge(3, 1, 'remove'), edge(1, 2, 'remove', { disabled: true }),
    edge(1, 3), edge(1, 999999, 'add', { to_missing: true }), edge(1, 888888, 'remove', { to_missing: true }),
    edge(1, 1, 'remove'), edge(777777, 1)],
};

test('named link extraction aligns with add validation and the runner’s removal modes', () => {
  assert.deepEqual(namedWorkflowTargets('add_to_workflow', {}, 1), []);
  assert.deepEqual(namedWorkflowTargets('add_to_workflow', { workflow_id: '1' }, 1), []);
  assert.deepEqual(namedWorkflowTargets('add_to_workflow', { workflow_id: '42' }, 1), [42]);
  assert.deepEqual(namedWorkflowTargets('remove_from_workflow', {}, 1), [1]);
  assert.deepEqual(namedWorkflowTargets('remove_from_workflow', { workflow_id: '42' }, 1), [42]);
  assert.deepEqual(namedWorkflowTargets('remove_from_workflow', { workflow_id: '42' }, 1, { mode: 'several', ids: [2, 3] }), [2, 3]);
  for (const mode of ['all', 'all_but_current']) assert.deepEqual(namedWorkflowTargets('remove_from_workflow', {}, 1, { mode }), []);
});

test('focus shows directional links, self and disabled steps, safely groups unavailable targets', () => {
  const graph = layoutWorkflowMap(fixture, '1');
  assert.equal(graph.focus.name, 'Intake');
  assert.deepEqual(graph.incoming.map(n => n.name), ['Finished']);
  assert.equal(graph.incoming[0].linked, true);
  const follow = graph.outgoing.find(n => n.name === 'Follow up');
  assert.deepEqual([follow.adds, follow.removes, follow.disabled], [1, 1, 1]);
  const unavailable = graph.outgoing.find(n => n.unavailable);
  assert.deepEqual([unavailable.adds, unavailable.removes], [1, 1]);
  assert.ok(graph.outgoing.some(n => n.self));
  assert.ok(graph.outgoing.every(n => typeof n.path === 'string' && n.path.startsWith('M')));
  assert.doesNotMatch(JSON.stringify(graph), /777777|888888|999999/);
  assert.deepEqual(layoutWorkflowMap(fixture, '1'), graph);
});

test('focus is restricted to visible filter results, never to linked-only or unknown IDs', () => {
  for (const query of ['3', '999999', ['2'], {}]) assert.equal(layoutWorkflowMap(fixture, query).focus.id, 1);
  assert.equal(layoutWorkflowMap(fixture, '2').focus.id, 2);
  assert.equal(layoutWorkflowMap({ nodes: [], edges: [] }, '3').focus, null);
});

test('dense graphs and selector are bounded; any omission is reported, current selection stays selectable', () => {
  const nodes = Array.from({ length: MAP_FOCUS_LIMIT + 25 }, (_, i) => wf(i + 1, `Workflow ${i + 1}`));
  const map = { nodes, edges: nodes.slice(1).flatMap(n => [edge(1, n.id), edge(n.id, 1)]) };
  const graph = layoutWorkflowMap(map, '1');
  assert.equal(graph.options.length, MAP_FOCUS_LIMIT);
  assert.equal(graph.incoming.length, MAP_NEIGHBOR_LIMIT);
  assert.equal(graph.outgoing.length, MAP_NEIGHBOR_LIMIT);
  assert.equal(graph.omittedIncoming, nodes.length - 1 - MAP_NEIGHBOR_LIMIT);
  assert.equal(graph.omittedOutgoing, nodes.length - 1 - MAP_NEIGHBOR_LIMIT);
  assert.ok(graph.omittedOptions > 0);
  const selected = layoutWorkflowMap(map, String(nodes.length));
  assert.equal(selected.focus.id, nodes.length);
  assert.ok(selected.options.some(n => n.id === nodes.length));
});
