// Shelf v1 screens (2026-12-18, plan §§2-47): the store-owner layer over the Merch
// Wave 1 engine. ROS routes under /ros/shelf*; the Classic twin is the field/shelf
// tool page (src/tools/shelf.js) over the same store — dual-shell parity, one data set.
// Ships dark with the same MERCH flag as Wave 1 (config.merchEnabled). Access: the
// workspace owner (the GM), or a member with an assigned Shelf role row (§§2-8) —
// role actions are then gated inside src/merch/shelf.js, never just hidden in the UI.
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { directOwner } from '../launch/feature-panel.js';
import { config } from '../config.js';
import { one } from '../db.js';
import * as merch from '../merch/store.js';
import * as shelf from '../merch/shelf.js';

const arr = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);

export function registerShelfRoutes(app, store) {
  if (!config.merchEnabled) return;

  async function gate(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
    if (directOwner(req.auth)) return;
    const sc = req.packScope;
    if (sc?.userId) {
      const row = await one('SELECT shelf_role FROM merch_shelf_roles WHERE workspace_id=? AND project_id=? AND user_id=?',
        [sc.workspaceId, sc.projectId, sc.userId]).catch(() => null);
      if (row) return;
    }
    return reply.code(403).send({ error: 'shelf_role_required' });
  }

  async function shell(req, extra) {
    const projectId = req.packScope.projectId;
    const settings = await store.getSettingsData({ projectId });
    return {
      ...buildRosNativeShellLocals(req, settings, {
        projectId, classicHref: '/field/shelf',
        backHref: '/ros/shelf?project=' + projectId, backLabel: 'Shelf',
      }),
      projectId, ...extra,
    };
  }

  const pages = {
    scan: async (req, reply, error = null) => {
      const form = await merch.formData(req.packScope);
      let result = null;
      if (req.query.code) {
        try { result = await shelf.scanLookup(req.packScope, { code: req.query.code, locationId: req.query.location_id }); }
        catch (e) { error = e.message; }
      }
      const view = { form, result, code: req.query.code || '', locationId: req.query.location_id || '' };
      if (req.query.format === 'json') return reply.send({ view });
      return reply.view('ros/page-shelf-scan.ejs', await shell(req, { view, error }));
    },
    orders: async (req, reply, error = null) => {
      const view = {
        form: await merch.formData(req.packScope),
        orders: await shelf.listPurchaseOrders(req.packScope),
        lowStock: await shelf.lowStock(req.packScope),
      };
      if (req.query.format === 'json') return reply.send({ view });
      return reply.view('ros/page-shelf-orders.ejs', await shell(req, { view, error }));
    },
    checkout: async (req, reply, error = null, result = null) => {
      const view = { form: await merch.formData(req.packScope), result };
      if (req.query.format === 'json') return reply.send({ view });
      return reply.view('ros/page-shelf-checkout.ejs', await shell(req, { view, error }));
    },
    reports: async (req, reply, error = null) => {
      let report = null;
      try { report = await shelf.shelfReports(req.packScope); } catch (e) { error = error || e.message; }
      const view = { report };
      if (req.query.format === 'json') return reply.send({ view });
      return reply.view('ros/page-shelf-reports.ejs', await shell(req, { view, error }));
    },
    labels: async (req, reply, error = null) => {
      const form = await merch.formData(req.packScope);
      let labels = [];
      const ids = arr(req.query.item_id).filter((x) => String(x).trim() !== '');
      if (ids.length) {
        try { labels = await shelf.labelData(req.packScope, { kind: req.query.kind || 'item', itemIds: ids }); }
        catch (e) { error = e.message; }
      }
      const view = { form, labels, kind: req.query.kind || 'item' };
      if (req.query.format === 'json') return reply.send({ view });
      return reply.view('ros/page-shelf-labels.ejs', await shell(req, { view, error }));
    },
    counts: async (req, reply, error = null) => {
      const view = { form: await merch.formData(req.packScope), sessions: await shelf.listCountSessions(req.packScope), categories: await shelf.listCategories(req.packScope) };
      if (req.query.format === 'json') return reply.send({ view });
      return reply.view('ros/page-shelf-counts.ejs', await shell(req, { view, error }));
    },
  };

  // The Shelf home is the Wave 1 merch home, re-skinned: /ros/shelf lands there.
  app.get('/ros/shelf', { preHandler: gate }, async (req, reply) =>
    reply.redirect('/ros/merch?project=' + req.packScope.projectId, 302));

  const get = (path, page) => app.get(path, { preHandler: gate }, async (req, reply) => {
    try { return await pages[page](req, reply); }
    catch (err) { if (!err.crm) throw err; return reply.code(err.statusCode).send({ error: err.message }); }
  });
  get('/ros/shelf/scan', 'scan');
  get('/ros/shelf/orders', 'orders');
  get('/ros/shelf/checkout', 'checkout');
  get('/ros/shelf/reports', 'reports');
  get('/ros/shelf/labels', 'labels');
  get('/ros/shelf/counts', 'counts');

  const backTo = {
    scan_price: (r, b) => '/ros/shelf/scan?code=' + encodeURIComponent(b.code || ''),
    spot_count: () => '/ros/shelf/counts', category: () => '/ros/shelf/counts',
    po_create: () => '/ros/shelf/orders', po_transition: () => '/ros/shelf/orders',
    po_receive: () => '/ros/shelf/orders', po_draft: () => '/ros/shelf/orders',
    checkout: () => '/ros/shelf/checkout', return: () => '/ros/shelf/checkout',
    adjust: (r, b) => '/ros/shelf/scan?code=' + encodeURIComponent(b.code || ''),
    count_create: () => '/ros/shelf/counts', count_enter: () => '/ros/shelf/counts',
    count_approve: () => '/ros/shelf/counts', count_reject: () => '/ros/shelf/counts',
    shelf_item: () => '/ros/merch/items', csv_import: () => '/ros/merch/items',
    item_vendor: (r, b) => '/ros/merch/item?id=' + (b.item_id || ''), role_assign: () => '/ros/shelf/reports',
    transfer_job: () => '/ros/shelf/reports', location_reorder: () => '/ros/shelf/orders',
    item_tags: (r, b) => '/ros/merch/item?id=' + (b.item_id || ''),
  };
  const pageFor = {
    scan_price: 'scan', spot_count: 'scan', po_create: 'orders', po_transition: 'orders', po_receive: 'orders', po_draft: 'orders',
    checkout: 'checkout', return: 'checkout', count_create: 'counts', count_enter: 'counts', count_approve: 'counts', count_reject: 'counts',
  };

  app.post('/ros/shelf', { preHandler: gate }, async (req, reply) => {
    const b = req.body || {};
    const projectId = req.packScope.projectId;
    const go = (path) => reply.redirect(path + (path.includes('?') ? '&' : '?') + 'project=' + projectId, 303);
    try {
      let result = null;
      switch (b.action) {
        case 'scan_price': result = await shelf.shelfPriceChange(req.packScope, b); break;
        case 'spot_count': result = await merch.countStock(req.packScope, b); break;
        case 'category': result = await shelf.createCategory(req.packScope, b); break;
        case 'item_tags': result = await shelf.setItemTags(req.packScope, { itemId: b.item_id, tags: String(b.tags || '').split(',') }); break;
        case 'item_vendor': result = await shelf.setItemVendor(req.packScope, b); break;
        case 'location_reorder': result = await shelf.setLocationReorder(req.packScope, b); break;
        case 'shelf_item': result = await shelf.createShelfItem(req.packScope, b); break;
        case 'csv_import': result = await shelf.importItemsCsv(req.packScope, b.csv || ''); break;
        case 'po_create': {
          const ids = arr(b.item_id); const qtys = arr(b.qty); const costs = arr(b.unit_cost);
          const lines = ids.map((itemId, i) => ({ itemId, qty: qtys[i], unitCost: costs[i] })).filter((l) => String(l.itemId ?? '').trim() !== '');
          result = await shelf.createPurchaseOrder(req.packScope, { vendorId: b.vendor_id, locationId: b.location_id, expectedDate: b.expected_date, lines });
          break;
        }
        case 'po_draft': result = await shelf.draftPurchaseOrders(req.packScope, b); break;
        case 'po_transition': result = await shelf.transitionPurchaseOrder(req.packScope, b); break;
        case 'po_receive': {
          const ids = arr(b.line_id); const rec = arr(b.qty_received); const dmg = arr(b.qty_damaged); const wont = arr(b.qty_wont_fulfill);
          const lines = ids.map((lineId, i) => ({ lineId, qtyReceived: rec[i] ?? 0, qtyDamaged: dmg[i] ?? 0, qtyWontFulfill: wont[i] ?? 0 })).filter((l) => String(l.lineId ?? '').trim() !== '');
          result = await shelf.receivePurchaseOrder(req.packScope, { id: b.id, lines });
          break;
        }
        case 'checkout': {
          const ids = arr(b.item_id); const qtys = arr(b.qty);
          const lines = ids.map((itemId, i) => ({ itemId, qty: qtys[i] })).filter((l) => String(l.itemId ?? '').trim() !== '');
          result = await shelf.checkout(req.packScope, { locationId: b.location_id, lines });
          break;
        }
        case 'return': result = await shelf.createReturn(req.packScope, b); break;
        case 'adjust': result = await shelf.shelfAdjust(req.packScope, b); break;
        case 'transfer_job': result = await shelf.transferToJob(req.packScope, b); break;
        case 'role_assign': result = await shelf.setShelfRole(req.packScope, b); break;
        case 'count_create': result = await shelf.createCountSession(req.packScope, b); break;
        case 'count_enter': result = await shelf.enterCount(req.packScope, b); break;
        case 'count_approve': result = await shelf.approveCountSession(req.packScope, b); break;
        case 'count_reject': result = await shelf.rejectCountSession(req.packScope, b); break;
        default: return reply.code(400).send({ error: 'unknown_action' });
      }
      if (req.headers.accept?.includes('application/json')) return reply.send({ result });
      return go((backTo[b.action] || backTo.po_create)(result, b));
    } catch (err) {
      if (!err.crm) throw err;
      reply.code(err.statusCode);
      const page = pageFor[b.action];
      if ([400, 403, 409].includes(err.statusCode) && page && req.headers.accept?.includes('text/html')) {
        return pages[page](req, reply, err.message);
      }
      return reply.send({ error: err.message });
    }
  });
}
