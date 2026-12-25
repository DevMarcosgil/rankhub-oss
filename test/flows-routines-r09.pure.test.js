// R-09 Speed-to-Lead First Text (routines board, 2026-12-14) — pure tests.
// The routine is a Flows blueprint fired by the lead.created event: within
// minutes of a new job landing, a personalized first text exists as a 1-tap
// approval draft in Today -> Needs Attention. It must never send on its own.
import test from 'node:test';
import assert from 'node:assert/strict';

import { ROUTINE_CATALOG, getRoutine, isRoutinesEnabled } from '../src/flows/routines.js';
import { listNodeCatalog } from '../src/flows/node-registry.js';
import { executeWorkflow } from '../src/flows/engine.js';
import { mapCrmEventToFlowEvents } from '../src/flows/dispatcher.js';

const SCOPE = { workspaceId: 1, projectId: 22, userId: 7 };

test('FLOWS_ROUTINES flag: default off, only the string 1 turns it on', () => {
  assert.equal(isRoutinesEnabled({}), false);
  assert.equal(isRoutinesEnabled({ FLOWS_ROUTINES: '0' }), false);
  assert.equal(isRoutinesEnabled({ FLOWS_ROUTINES: 'yes' }), false);
  assert.equal(isRoutinesEnabled({ FLOWS_ROUTINES: '1' }), true);
});

test('catalog carries R-09 as a flow routine wired to lead.created', () => {
  const r = getRoutine('R-09');
  assert.ok(r, 'R-09 is on the routines catalog');
  assert.equal(r.name, 'Speed-to-Lead First Text');
  assert.equal(r.kind, 'flow');
  assert.equal(r.flag, 'FLOWS_ROUTINES');
  assert.ok(r.blueprint, 'R-09 ships a blueprint');
  assert.equal(r.blueprint.trigger_kind, 'rankhub_event');
  assert.equal(r.blueprint.trigger_event_key, 'lead.created');
  assert.ok(ROUTINE_CATALOG.every((x) => x.routine_id && x.key && x.name && x.flag));
});

test('R-09 blueprint: every node type exists, connections point at real nodes', () => {
  const r = getRoutine('R-09');
  const known = new Set(listNodeCatalog().map((n) => n.type));
  const names = new Set(r.blueprint.graph.nodes.map((n) => n.name));
  for (const node of r.blueprint.graph.nodes) {
    assert.ok(known.has(node.type), `node type ${node.type} is in the registry`);
  }
  for (const [from, outputs] of Object.entries(r.blueprint.graph.connections)) {
    assert.ok(names.has(from), `connection source ${from} is a node`);
    for (const outs of Object.values(outputs)) {
      for (const group of outs) {
        for (const edge of group) assert.ok(names.has(edge.node), `edge target ${edge.node} is a node`);
      }
    }
  }
});

test('R-09 blueprint: draft-only — the only external node is the dark SMS draft', () => {
  const r = getRoutine('R-09');
  const types = r.blueprint.graph.nodes.map((n) => n.type);
  assert.ok(types.includes('external.sms_draft'), 'has the SMS draft node');
  for (const t of types) {
    if (t.startsWith('external.')) assert.equal(t, 'external.sms_draft', `${t} could reach outside; only sms_draft is allowed`);
  }
  const sms = r.blueprint.graph.nodes.find((n) => n.type === 'external.sms_draft');
  // Personalized: name, service and area all come from the lead payload.
  assert.match(sms.parameters.message, /\$json\.customer_name/);
  assert.match(sms.parameters.message, /\$json\.service/);
  assert.match(sms.parameters.message, /\$json\.area/);
  assert.match(sms.parameters.to, /\$json\.customer_phone/);
});

test('R-09 engine run: a new lead pauses with a personalized draft, nothing sent', async () => {
  const r = getRoutine('R-09');
  const res = await executeWorkflow({
    workflow: { id: 909, graph: r.blueprint.graph, external_live_enabled: 0 },
    input: {
      customer_name: 'Maria Lopez',
      customer_phone: '859-555-0142',
      service: 'roof repair',
      area: 'Richmond',
      job_id: 4242,
    },
    scope: SCOPE,
    env: { RANKHUB_FLOWS: '1' },
  });
  assert.equal(res.status, 'waiting_approval');
  assert.equal(res.pending_approvals.length, 1);
  const approval = res.pending_approvals[0];
  assert.equal(approval.action_kind, 'sms_draft');
  assert.equal(approval.draft_payload.live_send_attempted, false);
  assert.equal(approval.draft_payload.to, '859-555-0142');
  assert.match(approval.draft_payload.message, /Maria Lopez/);
  assert.match(approval.draft_payload.message, /roof repair/);
  assert.match(approval.draft_payload.message, /Richmond/);
});

test('dispatcher: a created field job maps to the lead.created flow event', () => {
  assert.deepEqual(mapCrmEventToFlowEvents('job.created', { status: 'Needs Bid' }), ['lead.created']);
  // Existing mappings are untouched.
  assert.deepEqual(mapCrmEventToFlowEvents('proposal.sent', {}), ['bid.submitted']);
  assert.deepEqual(mapCrmEventToFlowEvents('job.status', { to: 'Completed' }), ['job.completed']);
});
