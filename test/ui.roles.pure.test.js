// ROS roles pure suite (role layer, 2026-12-03): the permission model behind
// the ten ROS apps - per role, per app, Full / View / Hidden, plus approval
// rights. An unresolved seat has no access in this matrix. The workspace owner always
// holds the Owner role; a View role cannot mutate; a Hidden app answers like
// it does not exist. No database:
//   node --test test/ui.roles.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APPS_REGISTRY, appById } from '../src/ui/app-registry.js';
import { DESTINATIONS } from '../src/ui/workspaces.js';
import {
  ROLES, ROLE_KEYS, DEFAULT_ACCESS, accessFor, resolveRoleKey, gateDecision, toolGate, cleanApprovals,
} from '../src/ui/roles.js';
import { CONSOLES } from '../src/ui/consoles.js';

test('roles: the nine seats exist, each with access for all ten apps', () => {
  assert.deepEqual(ROLE_KEYS, ['owner', 'ceo', 'cfo', 'cmo', 'accountant', 'foreman', 'salesman', 'sales-manager', 'production-manager']);
  for (const role of ROLES) {
    assert.deepEqual(Object.keys(role.access).sort(), DESTINATIONS.map((d) => d.id).sort(), `${role.key} must rate every app`);
    for (const level of Object.values(role.access)) assert.ok(['full', 'view', 'hidden'].includes(level));
    assert.ok(role.todayVariant && CONSOLES[role.todayVariant], `${role.key} todayVariant must name a console`);
    assert.ok('estimateApproval' in role.approvals && 'payments' in role.approvals && 'discount' in role.approvals);
  }
});

test('roles: the owner sees everything at Full, and cannot be locked out by an assignment', () => {
  const owner = ROLES.find((r) => r.key === 'owner');
  assert.ok(Object.values(owner.access).every((v) => v === 'full'));
  assert.equal(resolveRoleKey({ role: 'owner' }, 'foreman'), 'owner');
  assert.equal(resolveRoleKey({ role: 'owner' }, null), 'owner');
});

test('roles: default-deny - no assignment, no role, no access', () => {
  assert.equal(resolveRoleKey({ role: 'member' }, null), null);
  assert.equal(resolveRoleKey({ role: 'member' }, 'owner'), null);
  assert.equal(resolveRoleKey({ role: 'member' }, 'ghost-role'), null);
  const access = accessFor(null);
  assert.ok(Object.values(access).every((v) => v === 'hidden'));
  assert.deepEqual(access, DEFAULT_ACCESS);
  assert.equal(resolveRoleKey({ role: 'member' }, 'cfo'), 'cfo');
});

test('roles: invalid stored approval values grant no rights', () => {
  assert.deepEqual(cleanApprovals({
    estimateApproval: 'false', payments: 'no', discount: { mode: 'cap', capCents: 0 },
  }), { estimateApproval: false, payments: false, discount: { mode: 'none', capCents: null } });
  assert.deepEqual(cleanApprovals({
    estimateApproval: true, payments: true, discount: { mode: 'cap', capCents: 1500 },
  }), { estimateApproval: true, payments: true, discount: { mode: 'cap', capCents: 1500 } });
});

test('roles: the brief seats hold their shape', () => {
  const by = Object.fromEntries(ROLES.map((r) => [r.key, r]));
  // CFO: Money Full, Jobs View for the cost tabs, Customers View.
  assert.equal(by.cfo.access.money, 'full');
  assert.equal(by.cfo.access.jobs, 'view');
  assert.equal(by.cfo.access.customers, 'view');
  // CMO: Grow Full.
  assert.equal(by.cmo.access.grow, 'full');
  // Foreman: no Money, and no cost or margin data anywhere.
  assert.equal(by.foreman.access.money, 'hidden');
  assert.equal(by.foreman.costData, false);
  assert.equal(by.foreman.jobScope, 'assigned');
  assert.equal(by.foreman.access.jobs, 'full');
  assert.equal(by.foreman.access.capture, 'full');
  // Salesman: own work Full, Money View only.
  assert.equal(by.salesman.access.money, 'view');
  assert.equal(by.salesman.jobScope, 'own');
  // Production Manager: Schedule + Jobs Full, Money View for job costs.
  assert.equal(by['production-manager'].access.schedule, 'full');
  assert.equal(by['production-manager'].access.money, 'view');
  assert.equal(by['production-manager'].costData, true);
});

test('gate: a Hidden app answers 404 by direct URL; a View app refuses mutations', () => {
  assert.equal(gateDecision({ level: 'hidden', method: 'GET' }), 'not-found');
  assert.equal(gateDecision({ level: 'hidden', method: 'POST' }), 'not-found');
  assert.equal(gateDecision({ level: 'view', method: 'GET' }), 'allow');
  assert.equal(gateDecision({ level: 'view', method: 'HEAD' }), 'allow');
  assert.equal(gateDecision({ level: 'view', method: 'POST' }), 'view-only');
  assert.equal(gateDecision({ level: 'view', method: 'DELETE' }), 'view-only');
  assert.equal(gateDecision({ level: 'full', method: 'POST' }), 'allow');
  assert.equal(gateDecision({ level: undefined, method: 'GET' }), 'not-found');
});

test('gate: tool routes resolve through their ROS home', () => {
  const foreman = accessFor('foreman');
  // /crm/payments is the Invoices app: Money, Hidden for the foreman.
  assert.equal(toolGate({ access: foreman, app: appById('invoices'), method: 'GET' }), 'not-found');
  // /field/board is Jobs: Full for the foreman, mutations allowed.
  assert.equal(toolGate({ access: foreman, app: appById('jobs'), method: 'POST' }), 'allow');
  const cfo = accessFor('cfo');
  // Jobs is View for the CFO: reads pass, writes do not.
  assert.equal(toolGate({ access: cfo, app: appById('jobs'), method: 'GET' }), 'allow');
  assert.equal(toolGate({ access: cfo, app: appById('jobs'), method: 'POST' }), 'view-only');
  // Every registry app produces a decision, never an exception.
  for (const a of APPS_REGISTRY) assert.ok(['allow', 'not-found', 'view-only'].includes(toolGate({ access: foreman, app: a, method: 'GET' })));
});

test('consoles: every role console has at most five attention items and an honest scorecard', () => {
  for (const [id, c] of Object.entries(CONSOLES)) {
    assert.ok(c.title && c.attention.length >= 1 && c.attention.length <= 5, `${id} attention must be 1-5 items`);
    assert.ok(c.scorecard.length >= 3, `${id} needs a scorecard`);
    for (const item of [...c.attention, ...c.scorecard]) {
      assert.ok(item.label && item.owner, `${id}: every item names an accountable seat`);
      // A source is either a real screen that exists today or a named gap with
      // what it needs - never a bare number.
      if (item.source.type === 'screen') assert.ok(item.source.route?.startsWith('/'), `${id}: screen source needs a route`);
      else {
        assert.equal(item.source.type, 'gap', `${id}: unknown source type`);
        assert.ok(item.source.needs?.length > 10, `${id}: a gap must say what source it needs`);
      }
    }
    for (const m of c.scorecard) assert.ok('goal' in m, `${id}: scorecard rows carry a goal slot (null until the owner sets it)`);
  }
});
