// Agent Library v1 (flag AGENT_LIBRARY, migration 830) — pure suite: package validation
// (Brief anatomy, does_not_count, reserved approval classes, credential scope, tool
// allowlist against the MCP catalog), lifecycle transitions, the in-memory store
// (CRUD, duplicate provenance, search), and hire materialization against the
// in-memory Flows store (draft copies in the target project, missing bindings
// reported, kill criteria required at hire, team manifest single-level hire).
// No database: node --test test/agent-library.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createAgentLibraryStore, validatePackageInput, normalizeApprovalPolicy,
  RESERVED_ACTION_CLASSES, LIFECYCLE_TRANSITIONS,
} from '../src/agents/library.js';
import { createFlowStore } from '../src/flows/flow-store.js';
import { MCP_TOOLS } from '../src/api/mcp-tools.js';
import { buildOrgView, getOrgView } from '../src/agents/registry.js';
import { mountAgentLibrary, isAgentLibraryEnabled } from '../src/routes/agent-library-plugin.js';

const KNOWN_TOOL = MCP_TOOLS[0].name;
const ws1 = { workspaceId: 1, userId: 10 };
const ws2 = { workspaceId: 2, userId: 20 };

function validInput(over = {}) {
  return {
    name: 'Lead Intake Agent',
    role: 'Answers new leads and books the estimate visit',
    brief: {
      job: 'Respond to every new roofing lead within 5 minutes and book the inspection.',
      facts_rule: 'Only quote facts from the job record or the company price book. Never invent a price, date or review count.',
      anti_jobs: ['Never send a price quote', 'Never promise a start date'],
      voice: 'Short, warm, plain Kentucky English.',
    },
    tool_allowlist: [KNOWN_TOOL],
    approval_policy: { approver: 'owner', approval_required_for: ['send'], delegation_scope: 'This project only' },
    credential_scope: { mode: 'scoped', scopes: ['crm.read'], note: 'Reads the CRM through the workspace key' },
    done_conditions: {
      done_when: ['Lead answered and inspection booked or lead marked unreachable after 3 tries'],
      does_not_count: ['A draft reply that was never approved', 'A booking the customer did not confirm'],
    },
    kill_criteria: ['Stop after 3 unanswered touches', 'Stop if the lead says STOP'],
    flow_bindings: [],
    sop_bindings: [{ ref: 'sop/lead-intake', reason: 'The intake script this agent follows' }],
    ...over,
  };
}

test('validation: a complete package normalizes, reserved classes are always present', () => {
  const p = validatePackageInput(validInput());
  assert.equal(p.name, 'Lead Intake Agent');
  assert.equal(p.kind, 'agent');
  for (const c of RESERVED_ACTION_CLASSES) assert.ok(p.approval_policy.reserved_always.includes(c), `reserved ${c}`);
  assert.deepEqual(p.approval_policy.approval_required_for, ['send']);
  assert.equal(p.credential_scope.can_act, true);
});

test('validation: reserved classes cannot be removed by the caller', () => {
  const pol = normalizeApprovalPolicy({ approver: 'admin', reserved_always: [] });
  assert.deepEqual([...pol.reserved_always].sort(), [...RESERVED_ACTION_CLASSES].sort());
  assert.equal(pol.approver, 'admin');
});

test('validation: does_not_count is required and non-empty', () => {
  const noDc = validInput(); delete noDc.done_conditions.does_not_count;
  assert.throws(() => validatePackageInput(noDc), (e) => e.statusCode === 400 && e.code === 'does_not_count_required');
  const emptyDc = validInput({ done_conditions: { done_when: ['x'], does_not_count: [] } });
  assert.throws(() => validatePackageInput(emptyDc), (e) => e.code === 'does_not_count_required');
});

test('validation: brief.job (the one job) is required', () => {
  const bad = validInput(); bad.brief = { ...bad.brief, job: '  ' };
  assert.throws(() => validatePackageInput(bad), (e) => e.statusCode === 400 && e.code === 'brief_job_required');
});

test('validation: unknown tool ids are rejected against the MCP catalog', () => {
  const bad = validInput({ tool_allowlist: [KNOWN_TOOL, 'definitely_not_a_tool'] });
  assert.throws(() => validatePackageInput(bad), (e) => e.statusCode === 400 && e.code === 'unknown_tool' && /definitely_not_a_tool/.test(e.message));
});

test('validation: a review-only package holds zero acting credentials by construction', () => {
  const p = validatePackageInput(validInput({ credential_scope: { mode: 'review_only', scopes: ['crm.write', 'send.sms'] } }));
  assert.deepEqual(p.credential_scope.scopes, []);
  assert.equal(p.credential_scope.can_act, false);
  const none = validatePackageInput(validInput({ credential_scope: { mode: 'none', scopes: ['x'] } }));
  assert.deepEqual(none.credential_scope.scopes, []);
  assert.equal(none.credential_scope.can_act, false);
});

test('validation: team manifest edges must reference members, boss must be a member', () => {
  const team = validInput({
    kind: 'team',
    team: {
      boss_package_id: 11,
      members: [
        { package_id: 11, stage: 1, sends_to: [12], receives_from: [] },
        { package_id: 12, stage: 2, sends_to: [], receives_from: [11] },
      ],
    },
  });
  assert.equal(validatePackageInput(team).kind, 'team');
  const badEdge = validInput({ kind: 'team', team: { boss_package_id: 11, members: [{ package_id: 11, stage: 1, sends_to: [99], receives_from: [] }] } });
  assert.throws(() => validatePackageInput(badEdge), (e) => e.code === 'team_edge_unknown_member');
  const badBoss = validInput({ kind: 'team', team: { boss_package_id: 77, members: [{ package_id: 11, stage: 1, sends_to: [], receives_from: [] }] } });
  assert.throws(() => validatePackageInput(badBoss), (e) => e.code === 'team_boss_not_member');
});

test('lifecycle: transition table is closed (retired is terminal)', () => {
  assert.deepEqual(LIFECYCLE_TRANSITIONS.retired, []);
  assert.ok(LIFECYCLE_TRANSITIONS.draft.includes('armed'));
  assert.ok(!LIFECYCLE_TRANSITIONS.armed.includes('draft'));
});

test('store: CRUD, search, duplicate provenance, workspace isolation', async () => {
  const store = createAgentLibraryStore({ inMemory: true });
  const a = await store.createPackage(ws1, validInput());
  assert.equal(a.status, 'draft');
  assert.equal(a.version_num, 1);
  assert.equal(a.visibility, 'private');
  assert.equal(a.author_workspace_id, 1);
  assert.equal(a.source_package_id, null);

  const b = await store.createPackage(ws1, validInput({
    name: 'Review Asker', role: 'Asks happy customers for a Google review',
    brief: { job: 'Ask the customer for a Google review after a paid job.', facts_rule: 'Only reference the job actually done.', anti_jobs: [], voice: 'Short and warm.' },
  }));
  assert.notEqual(a.slug, b.slug);
  assert.equal((await store.listPackages(ws1, {})).length, 2);
  assert.equal((await store.listPackages(ws1, { search: 'review' })).length, 1);
  assert.equal((await store.listPackages(ws1, { search: 'LEAD' })).length, 1);

  // External User pattern at store level: workspace 2 sees nothing of workspace 1.
  assert.equal(await store.getPackage(ws2, a.id), null);
  assert.equal((await store.listPackages(ws2, {})).length, 0);

  const upd = await store.updatePackage(ws1, a.id, { role: 'Answers leads and books visits' });
  assert.equal(upd.role, 'Answers leads and books visits');
  assert.equal(upd.version_num, 2);

  const dup = await store.duplicatePackage(ws1, a.id);
  assert.equal(dup.source_package_id, a.id);
  assert.equal(dup.status, 'draft');
  assert.equal(dup.version_num, 1);
  assert.match(dup.name, /copy/i);
  assert.notEqual(dup.slug, a.slug);

  assert.equal(await store.deletePackage(ws1, b.id), true);
  assert.equal(await store.getPackage(ws1, b.id), null);
  assert.equal(await store.deletePackage(ws1, 99999), false);
});

test('store: lifecycle transitions enforced, retired cannot come back', async () => {
  const store = createAgentLibraryStore({ inMemory: true });
  const a = await store.createPackage(ws1, validInput());
  assert.equal((await store.setPackageStatus(ws1, a.id, 'armed')).status, 'armed');
  await assert.rejects(() => store.setPackageStatus(ws1, a.id, 'draft'), (e) => e.code === 'invalid_transition');
  assert.equal((await store.setPackageStatus(ws1, a.id, 'retired')).status, 'retired');
  await assert.rejects(() => store.setPackageStatus(ws1, a.id, 'armed'), (e) => e.code === 'invalid_transition');
});

test('hire: materializes bound flows as drafts in the target project, reports missing bindings', async () => {
  const flowStore = createFlowStore({ inMemory: true });
  const srcScope = { workspaceId: 1, projectId: 100, userId: 10 };
  const { workflow } = await flowStore.createWorkflow(srcScope, {
    name: 'Missed-call text back', status: 'active', trigger_kind: 'rankhub_event',
    trigger_event_key: 'call.missed', graph: { nodes: [{ id: 'n1', type: 'draft_sms' }], connections: {} },
  });
  const store = createAgentLibraryStore({ inMemory: true, flowStore });
  const pkg = await store.createPackage(ws1, validInput({
    flow_bindings: [
      { flow_id: workflow.id, project_id: 100, label: 'Missed-call flow' },
      { flow_id: 424242, project_id: 100, label: 'Gone flow' },
    ],
  }));
  const target = { workspaceId: 1, projectId: 200, userId: 10 };
  const out = await store.hirePackage(target, pkg.id, {});
  assert.ok(out.hire.id);
  assert.equal(out.hire.status, 'draft');
  assert.equal(out.hire.package_id, pkg.id);
  assert.deepEqual(out.hire.kill_criteria, ['Stop after 3 unanswered touches', 'Stop if the lead says STOP']);
  const okFlow = out.flows.find((f) => f.label === 'Missed-call flow');
  const goneFlow = out.flows.find((f) => f.label === 'Gone flow');
  assert.equal(okFlow.state, 'materialized');
  assert.equal(goneFlow.state, 'missing');
  assert.ok(goneFlow.note);
  const copies = await flowStore.listWorkflows(target);
  assert.equal(copies.length, 1);
  assert.equal(copies[0].status, 'draft'); // a hire never lands a live flow
  assert.equal(copies[0].name, 'Missed-call text back');

  // Second hire of the same package into the same project is a conflict, not a duplicate.
  await assert.rejects(() => store.hirePackage(target, pkg.id, {}), (e) => e.statusCode === 409 && e.code === 'already_hired');
  // Retire the hire, then re-hire is allowed.
  await store.setHireStatus(target, out.hire.id, 'retired');
  const again = await store.hirePackage(target, pkg.id, {});
  assert.ok(again.hire.id !== out.hire.id);
});

test('hire: kill criteria are required at hire time (package or override)', async () => {
  const store = createAgentLibraryStore({ inMemory: true, flowStore: createFlowStore({ inMemory: true }) });
  const pkg = await store.createPackage(ws1, validInput({ kill_criteria: [] }));
  const target = { workspaceId: 1, projectId: 200, userId: 10 };
  await assert.rejects(() => store.hirePackage(target, pkg.id, {}), (e) => e.statusCode === 400 && e.code === 'kill_criteria_required');
  const out = await store.hirePackage(target, pkg.id, { kill_criteria: ['Stop on first complaint'] });
  assert.deepEqual(out.hire.kill_criteria, ['Stop on first complaint']);
});

test('hire: a retired package cannot be hired; another workspace cannot hire it', async () => {
  const store = createAgentLibraryStore({ inMemory: true, flowStore: createFlowStore({ inMemory: true }) });
  const pkg = await store.createPackage(ws1, validInput());
  assert.equal(await store.hirePackage({ workspaceId: 2, projectId: 5, userId: 20 }, pkg.id, {}), null);
  await store.setPackageStatus(ws1, pkg.id, 'retired');
  await assert.rejects(() => store.hirePackage({ workspaceId: 1, projectId: 5, userId: 10 }, pkg.id, {}), (e) => e.code === 'package_retired');
});

test('hire: a team hires its members one level deep, edges ride along in the snapshot', async () => {
  const store = createAgentLibraryStore({ inMemory: true, flowStore: createFlowStore({ inMemory: true }) });
  const boss = await store.createPackage(ws1, validInput({ name: 'Boss' }));
  const worker = await store.createPackage(ws1, validInput({ name: 'Worker' }));
  const team = await store.createPackage(ws1, validInput({
    name: 'Intake Team', kind: 'team',
    team: {
      boss_package_id: boss.id,
      members: [
        { package_id: boss.id, stage: 1, sends_to: [worker.id], receives_from: [] },
        { package_id: worker.id, stage: 2, sends_to: [], receives_from: [boss.id] },
      ],
    },
  }));
  const target = { workspaceId: 1, projectId: 300, userId: 10 };
  const out = await store.hirePackage(target, team.id, {});
  assert.equal(out.members.length, 2);
  assert.ok(out.members.every((m) => m.state === 'hired' && m.hire_id));
  assert.equal(out.hire.manifest.boss_package_id, boss.id);
  const hires = await store.listHires(target);
  assert.equal(hires.length, 3); // team hire + 2 member hires
});

test('work log: package and hire events carry VERIFIED / NOT_CHECKED markers', async () => {
  const events = [];
  const store = createAgentLibraryStore({ inMemory: true, flowStore: createFlowStore({ inMemory: true }), workLog: async (e) => { events.push(e); } });
  const pkg = await store.createPackage(ws1, validInput());
  await store.hirePackage({ workspaceId: 1, projectId: 9, userId: 10 }, pkg.id, {});
  const kinds = events.map((e) => e.category);
  assert.ok(kinds.includes('agent_package_created'));
  assert.ok(kinds.includes('agent_hired'));
  for (const e of events) {
    assert.ok(Array.isArray(e.verified) && Array.isArray(e.not_checked), `${e.category} carries both markers`);
    assert.ok(e.summary_text.length > 0);
  }
  const hireEvent = events.find((e) => e.category === 'agent_hired');
  assert.ok(hireEvent.not_checked.some((s) => /not executed|never run/i.test(s)), 'hire log admits flows were not executed');
});

test('classic view: every API fetch sends the x-csrf-token header (CSRF hook rejects it otherwise)', async () => {
  const { readFileSync } = await import('node:fs');
  const view = readFileSync(new URL('../views/agents/index.ejs', import.meta.url), 'utf8');
  assert.ok(view.includes("'x-csrf-token'"), 'agents view must send the csrf token header on its API calls');
  assert.ok(/meta\[name=.csrf-token.\]|meta\[name="csrf-token"\]/.test(view), 'agents view must read the token from the csrf-token meta tag');
});

// ---------------------------------------------------------------------------
// Agent Registry / org view (W7 step 2): presentation over the Library.
// ---------------------------------------------------------------------------
test('org view: packages group by lifecycle, cards carry hire counts and projects', async () => {
  const store = createAgentLibraryStore({ inMemory: true, flowStore: createFlowStore({ inMemory: true }) });
  const a = await store.createPackage(ws1, validInput({ name: 'Org Agent A' }));
  const b = await store.createPackage(ws1, validInput({ name: 'Org Agent B' }));
  await store.createPackage(ws1, validInput({ name: 'Org Agent C' }));
  await store.setPackageStatus(ws1, a.id, 'armed');
  await store.setPackageStatus(ws1, b.id, 'armed');
  await store.setPackageStatus(ws1, b.id, 'paused');
  const p100 = { workspaceId: 1, projectId: 100, userId: 10 };
  const p200 = { workspaceId: 1, projectId: 200, userId: 10 };
  await store.hirePackage(p100, a.id, {});
  await store.hirePackage(p200, a.id, {});

  const org = await getOrgView(store, ws1, [{ id: 100, name: 'Roofing' }, { id: 200, name: 'Realty' }]);
  assert.deepEqual(org.byLifecycle.armed.map((c) => c.name), ['Org Agent A']);
  assert.deepEqual(org.byLifecycle.paused.map((c) => c.name), ['Org Agent B']);
  assert.deepEqual(org.byLifecycle.draft.map((c) => c.name), ['Org Agent C']);
  assert.deepEqual(org.byLifecycle.retired, []);
  const cardA = org.byLifecycle.armed[0];
  assert.equal(cardA.hire_count, 2);
  assert.deepEqual([...cardA.hire_projects].sort((x, y) => x - y), [100, 200]);
  assert.equal(org.totals.packages, 3);
  assert.equal(org.totals.hires, 2);
  const roof = org.byProject.find((p) => p.project_id === 100);
  assert.equal(roof.project_name, 'Roofing');
  assert.equal(roof.hires.length, 1);
  assert.equal(roof.hires[0].package_name, 'Org Agent A');
});

test('org view: a team manifest renders as an org chart — boss, stages, labelled edges', async () => {
  const store = createAgentLibraryStore({ inMemory: true, flowStore: createFlowStore({ inMemory: true }) });
  const boss = await store.createPackage(ws1, validInput({ name: 'Intake Boss', role: 'Runs intake' }));
  const worker = await store.createPackage(ws1, validInput({ name: 'Intake Worker', role: 'Answers leads' }));
  const qa = await store.createPackage(ws1, validInput({ name: 'Intake QA', role: 'Checks the work' }));
  const team = await store.createPackage(ws1, validInput({
    name: 'Intake Team', kind: 'team',
    team: {
      boss_package_id: boss.id,
      members: [
        { package_id: boss.id, stage: 1, sends_to: [worker.id], receives_from: [qa.id] },
        { package_id: worker.id, stage: 2, sends_to: [qa.id], receives_from: [boss.id] },
        { package_id: qa.id, stage: 3, sends_to: [boss.id], receives_from: [worker.id] },
      ],
    },
  }));
  const org = buildOrgView([team, boss, worker, qa], []);
  assert.equal(org.teams.length, 1);
  const chart = org.teams[0];
  assert.equal(chart.package_id, team.id);
  assert.equal(chart.boss.package_id, boss.id);
  assert.equal(chart.boss.name, 'Intake Boss');
  assert.deepEqual(chart.stages.map((s) => s.stage), [1, 2, 3]);
  assert.equal(chart.stages[0].members[0].is_boss, true);
  assert.equal(chart.stages[1].members[0].is_boss, false);
  // Edges are the union of sends_to / receives_from, deduped, with names on both ends.
  const edgeKeys = chart.edges.map((e) => `${e.from_name}->${e.to_name}`).sort();
  assert.deepEqual(edgeKeys, ['Intake Boss->Intake Worker', 'Intake QA->Intake Boss', 'Intake Worker->Intake QA']);
  const workerNode = chart.stages[1].members[0];
  assert.deepEqual(workerNode.sends_to.map((t) => t.name), ['Intake QA']);
  assert.deepEqual(workerNode.receives_from.map((t) => t.name), ['Intake Boss']);
});

test('org view: a deleted team member renders as missing, never as another workspace agent', async () => {
  const store = createAgentLibraryStore({ inMemory: true, flowStore: createFlowStore({ inMemory: true }) });
  const boss = await store.createPackage(ws1, validInput({ name: 'Solo Boss' }));
  const gone = await store.createPackage(ws1, validInput({ name: 'Soon Deleted' }));
  const team = await store.createPackage(ws1, validInput({
    name: 'Fragile Team', kind: 'team',
    team: { boss_package_id: boss.id, members: [
      { package_id: boss.id, stage: 1, sends_to: [gone.id], receives_from: [] },
      { package_id: gone.id, stage: 2, sends_to: [], receives_from: [boss.id] },
    ] },
  }));
  await store.deletePackage(ws1, gone.id);
  const org = await getOrgView(store, ws1, []);
  const chart = org.teams.find((t) => t.package_id === team.id);
  const ghost = chart.stages[1].members[0];
  assert.equal(ghost.missing, true);
  assert.equal(ghost.name, null);
});

test('org view: workspace isolation — the registry read never crosses workspaces', async () => {
  const store = createAgentLibraryStore({ inMemory: true, flowStore: createFlowStore({ inMemory: true }) });
  const mine = await store.createPackage(ws1, validInput({ name: 'WS1 Only Agent' }));
  await store.createPackage(ws2, validInput({ name: 'WS2 Only Agent' }));
  await store.hirePackage({ workspaceId: 1, projectId: 100, userId: 10 }, mine.id, {});
  const org2 = await getOrgView(store, ws2, [{ id: 100, name: 'Shared-looking project id' }]);
  assert.equal(org2.totals.packages, 1);
  assert.equal(org2.totals.hires, 0);
  assert.deepEqual(org2.byLifecycle.draft.map((c) => c.name), ['WS2 Only Agent']);
  const org1 = await getOrgView(store, ws1, [{ id: 100, name: 'P100' }]);
  assert.ok(!JSON.stringify(org1).includes('WS2 Only Agent'), 'ws1 org view contains no ws2 package');
});

test('org view: empty workspace renders an honest empty org', async () => {
  const store = createAgentLibraryStore({ inMemory: true });
  const org = await getOrgView(store, ws1, []);
  assert.equal(org.totals.packages, 0);
  assert.deepEqual(org.teams, []);
  assert.deepEqual(org.byProject, []);
  for (const s of ['draft', 'armed', 'paused', 'retired']) assert.deepEqual(org.byLifecycle[s], []);
});

test('registry routes: flag off mounts nothing; flag on serves the org JSON', async () => {
  assert.equal(isAgentLibraryEnabled({ AGENT_LIBRARY: '0' }), false);
  assert.equal(isAgentLibraryEnabled({ AGENT_LIBRARY: '1' }), true);
  const mkApp = () => {
    const routes = [];
    const rec = (method) => (path, handler) => { routes.push({ method, path, handler }); };
    return { routes, get: rec('GET'), post: rec('POST'), patch: rec('PATCH'), delete: rec('DELETE') };
  };
  const off = mkApp();
  assert.deepEqual(mountAgentLibrary(off, { inMemory: true, enabled: false, getScope: () => ws1 }), { mounted: false, routeCount: 0 });
  assert.equal(off.routes.length, 0);

  const app = mkApp();
  const on = mountAgentLibrary(app, { inMemory: true, enabled: true, getScope: () => ({ workspaceId: 1, projectId: 100, userId: 10 }) });
  assert.equal(on.mounted, true);
  const orgRoute = app.routes.find((r) => r.method === 'GET' && r.path === '/api/agents/org');
  assert.ok(orgRoute, 'org route mounted behind the flag');
  let sent = null;
  const reply = { code() { return this; }, send(p) { sent = p; return p; } };
  await orgRoute.handler({ query: {}, auth: {} }, reply);
  assert.equal(sent.ok, true);
  assert.equal(sent.org.totals.packages, 0);
});
