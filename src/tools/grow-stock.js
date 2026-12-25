// src/tools/grow-stock.js — Stock Room (/grow/stock) + Resource Board (/grow/resources):
// the Classic twins of /ros/grow/stock and /ros/grow/resources. Both pages are thin
// Classic mounts over the SAME services the ROS routes call — readStockRoom /
// changeStockRoom (src/ros/stock-room.js) and readStrategyResources /
// changeStrategyResources (src/ros/strategy-resources.js), which share the one
// resource store (ros_resource_allocations / ros_resource_changes / ros_supply_*).
// No logic is duplicated here: forecasts (run rate + safety minimum + committed
// demand, pack-rounded), partial receiving, late flags and the change journal all
// come from the services; quantities/money stay in the services' milli / integer
// cents end to end.
// Gates mirror the ROS routes: Stock Room = directOwner + cost access
// (stock-room.js mountStockRoom: directOwner, costData/canMoney not false — the
// service's loadSupplyBoard additionally requires the money.view grant), Resource
// Board = directOwner (strategy-resources-plugin.js); the services' access()
// re-checks the owner role in the DB plus the Field app + admin grant.
// Reads and writes arrive by POST forms (a GET never carries an action, app.js rule).
import { registerTool } from './registry.js';
import { directOwner } from '../launch/feature-panel.js';
import { readStockRoom, changeStockRoom } from '../ros/stock-room.js';
import { readStrategyResources, changeStrategyResources } from '../ros/strategy-resources.js';

const src = () => ({ name: 'RankHub database', fetchedAt: new Date().toISOString(), cost: 0 });
const noProject = () => ({ state: 'empty', message: 'Choose a business first. Grow pages run on the selected project.', source: src() });
const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project.id, userId: ctx.user.id, role: ctx.user.role });
const actionOf = (ctx) => (ctx.req.method === 'POST' ? String(ctx.req.query?.action || '') : '');
const param = (ctx, ...keys) => { for (const k of keys) { const v = ctx.req.query?.[k]; if (v != null && v !== '') return v; } return null; };

/** The ROS gate: a direct owner session (never internal, support or impersonator). */
function ownerGate(ctx) {
  const auth = ctx.req?.auth;
  const ok = auth ? directOwner(auth) : ctx.user?.role === 'owner';
  if (ok) return null;
  return { state: 'error', statusCode: 403, message: 'Owner access required. The Stock Room and Resource Board are owner-only, like their ROS pages.', source: src() };
}

/** Run one POST write through a service; crm errors come back as a flash, never a fake save. */
async function perform(ctx, change, scope) {
  if (ctx.req.method !== 'POST' || !actionOf(ctx)) return {};
  try {
    const result = await change(scope, { ...(ctx.req.query || {}) });
    return { result, flash: 'Saved.' };
  } catch (e) {
    if (e.crm) return { statusCode: e.statusCode, flash: e.message, error: e.message };
    throw e;
  }
}
function finish(vm, done) {
  if (done.statusCode) { vm.statusCode = done.statusCode; vm.flash = done.error; vm.error = done.error; }
  else if (done.result) vm.flash = 'Saved.';
  return vm;
}
const failed = (e) => ({ state: 'error', statusCode: e.statusCode, message: e.message, source: src() });

// ------------------------------------------------------------------ Stock Room
registerTool('grow/stock', async (ctx) => {
  if (!ctx.project) return noProject();
  const gate = ownerGate(ctx); if (gate) return gate;
  const s = scopeOf(ctx);
  const done = await perform(ctx, changeStockRoom, s);
  let view;
  try { view = await readStockRoom(s, param(ctx, 'before') || undefined); }
  catch (e) { if (e.crm) return failed(e); throw e; }
  const money = (c) => '$' + (BigInt(c || 0) / 100n).toLocaleString('en-US') + '.' + String(BigInt(c || 0) % 100n).padStart(2, '0');
  const vm = {
    state: 'ok', view: 'grow-stock', source: src(),
    kpis: [
      { label: 'Supplies', value: view.summary.items },
      { label: 'Shortages', value: view.summary.shortages },
      { label: 'Open orders', value: view.summary.openOrders },
      { label: 'Late orders', value: view.summary.lateOrders },
      { label: 'Open order balance', value: money(view.summary.incomingCostCents) },
    ],
    extra: { view },
  };
  return finish(vm, done);
}, { cost: 'local' });

// ------------------------------------------------------------------ Resource Board
registerTool('grow/resources', async (ctx) => {
  if (!ctx.project) return noProject();
  const gate = ownerGate(ctx); if (gate) return gate;
  const s = scopeOf(ctx);
  const done = await perform(ctx, changeStrategyResources, s);
  let view;
  try { view = await readStrategyResources(s); }
  catch (e) { if (e.crm) return failed(e); throw e; }
  const vm = {
    state: 'ok', view: 'grow-resources', source: src(),
    kpis: [
      { label: 'People available', value: view.people.filter((i) => i.available !== '0').length, sub: `of ${view.people.length}` },
      { label: 'Gear available', value: view.equipment.filter((i) => i.available !== '0').length, sub: `of ${view.equipment.length}` },
      { label: 'Stock items available', value: view.inventory.filter((i) => i.available !== '0').length, sub: `of ${view.inventory.length}` },
      { label: 'Alerts', value: view.shortages.length },
    ],
    // The ROS page enriches people rows with training coverage when the skills
    // track is on (strategy-resources-plugin.js); the Classic twin renders the
    // board without that enrichment rather than duplicating its track check.
    extra: { view, coverage: new Map() },
  };
  return finish(vm, done);
}, { cost: 'local' });
