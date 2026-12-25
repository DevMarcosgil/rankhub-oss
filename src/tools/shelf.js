// Shelf v1 — Classic twin + harness/MCP face (2026-12-18, migration 892).
// Classic: the field/shelf tool page renders the same Shelf data the ROS pages show
// (src/merch/shelf.js over the 810 engine) and runs the same actions — checkout,
// count approval, price change, PO draft — through the tool runner's run/action
// contract, so /api/v1/tools and MCP reach exactly what the pages do. Nothing here
// is a second store: every call lands in src/merch/shelf.js / src/merch/store.js.
// Ships dark with MERCH: with the flag off the handler is never registered and the
// API answers 404 unknown_tool for field/shelf, like the harness waves.
import { registerTool } from './registry.js';
import * as merch from '../merch/store.js';
import * as shelf from '../merch/shelf.js';

const scopeOf = (ctx) => ({ workspaceId: ctx.workspace.id, projectId: ctx.project?.id, userId: ctx.user?.id, role: ctx.user?.role });

async function shelfTool(ctx) {
  if (!ctx.project) return { state: 'empty', message: 'Create a project first. Shelf items belong to a project.' };
  const sc = scopeOf(ctx);
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const action = String(body.action || query.action || ctx.input?.action || '');
  const field = (k) => body[k] ?? query[k] ?? ctx.input?.params?.[k];
  try {
    if (ctx.input?.run && action) {
      // Writes ride the runner's run=true contract (the Run button / MCP write call);
      // the store enforces Shelf roles and approval gates identically to the ROS pages.
      if (action === 'checkout') {
        const sale = await shelf.checkout(sc, { locationId: field('location_id'), lines: [{ itemId: field('item_id'), qty: field('qty') || 1 }] });
        return { title: 'Shelf — sale posted', state: 'ok', flash: `Sale #${sale.id}: margin $${(sale.marginCents / 100).toFixed(2)}`, sale };
      }
      if (action === 'price') {
        const ev = await shelf.shelfPriceChange(sc, { itemId: field('item_id'), price: field('price'), reasonCode: field('reason_code') || 'correction', note: field('note') });
        return { title: 'Shelf — price changed', state: 'ok', flash: `Price now $${(ev.priceAfterCents / 100).toFixed(2)}`, event: ev };
      }
      if (action === 'po_draft') {
        const out = await shelf.draftPurchaseOrders(sc, { locationId: field('location_id') });
        return { title: 'Shelf — draft POs created', state: 'ok', flash: `${out.created.length} draft PO(s), ${out.skipped.length} item(s) skipped (no vendor)`, ...out };
      }
      if (action === 'count_approve') {
        const session = await shelf.approveCountSession(sc, { sessionId: field('session_id') });
        return { title: 'Shelf — count approved', state: 'ok', flash: `Count #${session.id} approved; variance $${(session.varianceCents / 100).toFixed(2)}`, session };
      }
      if (action === 'item') {
        const item = await shelf.createShelfItem(sc, { name: field('name'), cost: field('cost'), price: field('price'), barcode: field('barcode'), description: field('description'), unique: field('unique') });
        return { title: 'Shelf — item created', state: 'ok', flash: `${item.item.name} (${item.item.sku})`, item: item.item };
      }
      return { title: 'Shelf', state: 'error', statusCode: 400, code: 'unknown_action', message: `Unknown shelf action '${action}'.` };
    }
    const [home, report, low] = await Promise.all([
      merch.homeView(sc), shelf.shelfReports(sc).catch(() => null), shelf.lowStock(sc),
    ]);
    const items = await merch.listItems(sc, { itemType: 'merch' });
    const totals = home.totals.merch;
    return {
      title: 'Shelf — Merchandising & Inventory',
      state: 'ok',
      kpis: [
        { label: 'Units on hand (for sale)', value: String(totals.units) },
        { label: 'Stock at cost', value: `$${(totals.valueCostCents / 100).toFixed(2)}` },
        { label: 'Margin (trailing year)', value: `$${(totals.marginCents / 100).toFixed(2)}` },
        { label: 'GMROI', value: totals.gmroi == null ? 'n/a' : totals.gmroi.toFixed(2) },
        { label: 'Low-stock items', value: String(low.length) },
      ],
      tables: [
        {
          title: 'Items for sale',
          columns: [
            { key: 'name', label: 'Item' }, { key: 'sku', label: 'SKU' },
            { key: 'price', label: 'Price', kind: 'usd' }, { key: 'cost', label: 'Cost', kind: 'usd' },
            { key: 'margin', label: 'Margin %' }, { key: 'onHand', label: 'On hand' },
          ],
          rows: items.map((i) => ({
            name: i.name, sku: i.sku, price: i.priceCents / 100, cost: i.costCents / 100,
            margin: i.marginPct == null ? 'n/a' : `${i.marginPct}%`, onHand: i.onHand,
          })),
        },
        ...(report ? [{
          title: 'Departments — margin, sell-through, GMROI',
          columns: [
            { key: 'name', label: 'Department' }, { key: 'sold', label: 'Units sold' },
            { key: 'margin', label: 'Margin $', kind: 'usd' }, { key: 'through', label: 'Sell-through' },
            { key: 'gmroi', label: 'GMROI' },
          ],
          rows: report.departments.map((d) => ({
            name: d.name, sold: d.unitsSold, margin: d.marginCents / 100,
            through: d.sellThroughPct == null ? 'n/a' : `${d.sellThroughPct}%`,
            gmroi: d.gmroi == null ? 'n/a' : d.gmroi.toFixed(2),
          })),
        }] : []),
      ],
      actions: [{ label: 'Open Shelf in ROS', href: '/ros/shelf' }],
      computed: 'Same records as the ROS Shelf pages (merch_* tables, migration 810 + 892). Margin = price − weighted-average cost on sale movements; GMROI = margin $ ÷ current inventory at cost; sell-through = units sold ÷ (units sold + on hand). Writes (run=true) ride actions: checkout / price / po_draft / count_approve / item — all role- and approval-gated in the store, and PO drafts are never sent.',
    };
  } catch (e) {
    return { title: 'Shelf', state: 'error', statusCode: e.statusCode || 422, code: 'shelf_failed', message: e.message };
  }
}

if (process.env.MERCH === '1') {
  registerTool('field/shelf', shelfTool);
}
