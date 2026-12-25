// Roofr lane H tools: the Change orders tab (/field/change-orders). Reads only; a change order is still made, sent and signed from its proposal.
import { registerTool } from './registry.js';
import { money } from '../field/store.js';
import * as teamStore from '../field/team.js';
import * as coStore from '../field/change-order-list.js';
import { editChangeOrder, pickerFor } from '../field/change-order-builder.js';
import { readChangeOrder } from '../field/proposals.js';
import { scopeOf, noProject, source, finish, backTo, perform } from './field-roofr.js';

async function changeOrderList(ctx) {
  if (!ctx.project) return noProject;
  const s = scopeOf(ctx);
  if (!(await teamStore.can(s, 'money.view'))) return teamStore.denied('money.view', 'Change orders');
  const out = await coStore.listAllChangeOrders(s, ctx.req.query);
  const t = out.totals;
  return {
    state: 'ok', view: 'field-change-orders',
    kpis: [
      { label: 'Change orders', value: t.count }, { label: 'Waiting for customer', value: t.waiting, sub: money(t.waiting_cents) },
      { label: 'Approved', value: t.approved, sub: money(t.approved_cents) },
    ],
    source: source('RankHub change orders (own records)'),
    extra: { ...out, filters: coStore.CO_FILTERS },
  };
}

registerTool('field/change-orders', changeOrderList, { cost: 'local' });

registerTool('field/change-order', async ctx => {
  const input = ctx.req.query;
  if (!input.id && ctx.req.method === 'GET') return changeOrderList(ctx);
  if (!ctx.project) return noProject;
  const scope = scopeOf(ctx);
  if (!(await teamStore.can(scope, 'money.view'))) return teamStore.denied('money.view', 'Change order');
  const done = await perform(ctx, {
    'edit-change-order': (b, s) => editChangeOrder(s, b),
  });
  let co;
  try {
    co = await readChangeOrder(scope, input.id);
  } catch (e) {
    if (!e.crm) throw e;
    return { state: 'error', message: e.message, statusCode: e.statusCode };
  }
  const canEdit = co.editable && await teamStore.can(scope, 'money.edit');
  const pick = canEdit && Number(input.co_pick) === co.id;
  return finish({
    state: 'ok', view: 'field-change-order', source: source('RankHub change order'),
    extra: { co, can_edit: canEdit, co_standalone: true, co_id: co.id,
      co_drafts: canEdit ? [co] : [], co_pick: pick ? co.id : null,
      co_picker: pick ? await pickerFor(scope, input) : null },
  }, done, backTo(ctx, '/field/change-order', { id: String(co.id) }));
}, { cost: 'local' });
