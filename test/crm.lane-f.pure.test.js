// test/crm.lane-f.pure.test.js - CRM lane F (2026-11-13): the pure rules of src/crm/workflow-lane-f.js (router groups, loop, delivery
// rows) and the team-reply wait mode in src/crm/workflow-waits.js. No database, no network. Invented data only.
import { test, afterEach } from 'node:test';
import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { config } from '../src/config.js';
import * as lf from '../src/crm/workflow-lane-f.js';
import * as waits from '../src/crm/workflow-waits.js';

afterEach(() => { for (const k of ['workflowRouterGroups', 'workflowLoop', 'workflowTeamReplyWait', 'webhookLog']) config.crm[k] = false; });

test('flags: all four default off and are separate keys in config.crm', () => {
  for (const k of ['workflowTeamReplyWait', 'workflowRouterGroups', 'workflowLoop', 'webhookLog']) assert.equal(config.crm[k], false, k);
});

test('router second check: ignored with the flag off; read with it on; and / or', async () => {
  const cfg = { r1_field: 'tag', r1_op: 'has', r1_value: 'vip', r1_field2: 'tag', r1_op2: 'has', r1_value2: 'insurance', r1_join: 'or' };
  assert.equal(lf.routerSecond(cfg, 1), null);
  config.crm.workflowRouterGroups = true;
  assert.deepEqual(lf.routerSecond(cfg, 1), { field: 'tag', op: 'has', value: 'insurance', join: 'or' });
  assert.equal(lf.routerSecond({ r1_field: 'tag' }, 1), null, 'no second field, no second check');
  assert.equal(lf.routerSecond({ r1_field2: 'tag' }, 1).join, 'and', 'and is the default join');
  const seen = [];
  const t = (v) => async () => { seen.push(v); return v; };
  assert.equal(await lf.joinChecks(t(true), t(false), 'and'), false);
  assert.equal(await lf.joinChecks(t(false), t(true), 'and'), false);
  assert.equal(await lf.joinChecks(t(true), t(true), 'and'), true);
  seen.length = 0;
  assert.equal(await lf.joinChecks(t(true), t(false), 'or'), true);
  assert.equal(seen.length, 1, 'or stops at a true first check');
  assert.equal(await lf.joinChecks(t(false), t(true), 'or'), true);
});

test('loop items: range, literal list, var list, and the limits', () => {
  assert.deepEqual(lf.loopItems({ mode: 'range', from: '1', to: '3' }).items, ['1', '2', '3']);
  assert.match(lf.loopItems({ mode: 'range', from: '3', to: '1' }).error, /lower/);
  assert.match(lf.loopItems({ mode: 'range', from: '1', to: '26' }).error, /at most 25/);
  assert.equal(lf.loopItems({ mode: 'range', from: '1', to: '25' }).items.length, 25);
  assert.match(lf.loopItems({ mode: 'range', from: 'a', to: '2' }).error, /whole numbers/);
  assert.deepEqual(lf.loopItems({ mode: 'list', items: ' a, b ,,c ' }).items, ['a', 'b', 'c']);
  assert.match(lf.loopItems({ mode: 'list', items: '' }).error, /empty/);
  assert.match(lf.loopItems({ mode: 'list', items: Array.from({ length: 26 }, (_, i) => i).join(',') }).error, /at most 25/);
  assert.deepEqual(lf.loopItems({ mode: 'list', items: 'var.rooms' }, { vars: { rooms: ['kitchen', 'attic'] } }).items, ['kitchen', 'attic']);
  assert.deepEqual(lf.loopItems({ mode: 'list', items: 'var.rooms' }, { vars: { rooms: 'a,b' } }).items, ['a', 'b']);
  assert.match(lf.loopItems({ mode: 'list', items: 'var.none' }, { vars: {} }).error, /not a list/);
  assert.equal(lf.loopIncomplete({ mode: 'list', items: 'var.rooms' }), null);
  assert.match(lf.loopIncomplete({ mode: 'range', from: '1' }), /whole numbers/);
});

test('loop pass: counts up, then reports done and forgets its state; two loops keep separate counters', () => {
  const items = ['x', 'y'];
  let p = lf.loopPass('L', items, {});
  assert.deepEqual([p.done, p.item, p.index], [false, 'x', 1]);
  p = lf.loopPass('L', items, { ...p.loops, other: { i: 7 } });
  assert.deepEqual([p.done, p.item, p.index], [false, 'y', 2]);
  assert.equal(p.loops.other.i, 7);
  p = lf.loopPass('L', items, p.loops);
  assert.equal(p.done, true);
  assert.equal('L' in p.loops, false);
  assert.equal(p.loops.other.i, 7);
});

test('team reply wait: shape, description, and the timeout requirement', () => {
  assert.ok(waits.WAIT_MODES.includes('until_team_reply'));
  assert.equal(waits.waitShapeError({ mode: 'until_team_reply', timeout_amount: '2', timeout_unit: 'hours' }), null);
  assert.match(waits.waitShapeError({ mode: 'until_team_reply', timeout_amount: '0' }), /timeout/);
  assert.match(waits.waitIncomplete({ mode: 'until_team_reply' }).join(' '), /Timeout is empty/);
  assert.equal(waits.describeWait({ mode: 'until_team_reply', timeout_amount: '2', timeout_unit: 'hours' }), 'Wait for a team reply, up to 2 hours');
  assert.equal(lf.TEAM_REPLY_EVENT, 'team_replied');
});

test('delivery rows are cleaned for the page and carry no request data', () => {
  const r = lf.cleanDelivery({ id: '4', run_id: '9', step_id: 's1', method: 'POST', host: 'hooks.example.com', ok: 0, status_code: 500, error: '', created_at: new Date('2026-11-13T10:00:00Z'), headers: 'X-Key: secret', body: '{}' });
  assert.deepEqual(Object.keys(r).sort(), ['at', 'error', 'host', 'id', 'method', 'ok', 'run_id', 'status_code', 'step_id']);
  assert.equal(r.ok, false);
  assert.equal(r.status_code, 500);
});

// ---- review fixes: the canvas knows the loop and the team-reply wait ----
const ctx = {}; ctx.globalThis = ctx; vm.createContext(ctx);
vm.runInContext(fs.readFileSync(new URL('../public/workflow-graph.js', import.meta.url), 'utf8'), ctx);
const G = ctx.WFGraph;
const clean = (v) => JSON.parse(JSON.stringify(v));
const loopGraph = () => G.normalize({ trigger: { type: 'manual', filters: {} }, steps: [
  { id: 'lp', type: 'loop', config: { mode: 'range', from: '1', to: '3', body: 'pass', done: 'after' } },
  { id: 'pass', type: 'add_note', config: { body: 'pass' }, next: 'back' },
  { id: 'back', type: 'go_to', config: { target: 'lp' } },
  { id: 'after', type: 'add_contact_tag', config: { tag: 'done' }, next: 'end' },
] });

test('canvas: a loop has two arms (each pass, when finished) and its done path is reachable', () => {
  const d = loopGraph();
  assert.deepEqual(clean(G.slots(d.steps[0])), [{ slot: 'body', label: 'Each pass' }, { slot: 'done', label: 'When finished' }]);
  assert.deepEqual(clean(G.orphans(d)), []);
  assert.equal(G.isBranch(d.steps[0]), true);
});

test('canvas: adding a step on a loop arm keeps the loop pointers; deleting the done step leaves no dangling pointer', () => {
  const d = loopGraph();
  const added = G.insertAt(d, { id: 'lp', slot: 'body' }, { id: 'n1', type: 'add_contact_tag', config: { tag: 'x' } });
  const lp = added.steps.find((s) => s.id === 'lp');
  assert.equal(lp.config.body, 'n1');
  assert.equal(added.steps.find((s) => s.id === 'n1').next, 'pass');
  const gone = G.removeStep(d, 'after');
  assert.equal(gone.steps.find((s) => s.id === 'lp').config.done, 'end');
  const noteText = clean(d); noteText.steps[1].config.body = 'after'; // a note whose text equals a step id is not a pointer
  assert.equal(G.removeStep(noteText, 'after').steps.find((s) => s.id === 'pass').config.body, 'after');
});

test('canvas: a team-reply wait with a timeout path labels its arms Team replied / Timed out', () => {
  const w = { id: 'w', type: 'wait', config: { mode: 'until_team_reply', timeout_amount: '2', timeout_to: 'esc' } };
  assert.deepEqual(clean(G.slots(w)).map((x) => x.label), ['Team replied', 'Timed out']);
});

test('canvas panel source: team-reply mode is a timeout mode, a loop cannot be copied, a stored mode stays selected', () => {
  const src = fs.readFileSync(new URL('../public/workflow-builder.js', import.meta.url), 'utf8');
  assert.equal((src.match(/until_team_reply/g) || []).length >= 4, true);
  assert.match(src, /'router', 'loop'\]\)/);
  assert.match(src, /opts\.push\(String\(value\)\)/);
});
