// Merch Wave 1 screens (plan §§9-14, 24, 26, 34): ROS-native pages over the shared
// inventory engine in src/merch/store.js. Ships dark: routes register only when the
// MERCH env flag is on (config.merchEnabled), and every page is owner-gated the same
// way as the Fleet screen — workers' scan/count apps are a later wave.
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { directOwner } from '../launch/feature-panel.js';
import { config } from '../config.js';
import * as merch from '../merch/store.js';

const arr = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);

export function registerMerchRoutes(app, store) {
  if (!config.merchEnabled) return;

  async function owner(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!directOwner(req.auth)) return reply.code(403).send({ error: 'owner_only' });
    if (req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }

  async function shell(req, extra) {
    const projectId = req.packScope.projectId;
    const settings = await store.getSettingsData({ projectId });
    return {
      ...buildRosNativeShellLocals(req, settings, {
        projectId, classicHref: '/overview?project=' + projectId,
        backHref: '/ros/today?project=' + projectId, backLabel: 'Today',
      }),
      projectId, ...extra,
    };
  }

  const pages = {
    home: async (req, reply, error = null) => {
      const view = await merch.homeView(req.packScope);
      if (req.query.format === 'json') return reply.send({ view });
      return reply.view('ros/page-merch.ejs', await shell(req, { view, error }));
    },
    items: async (req, reply, error = null) => {
      const view = {
        items: await merch.listItems(req.packScope, { q: req.query.q || '', itemType: req.query.type || '' }),
        form: await merch.formData(req.packScope),
        q: req.query.q || '', type: req.query.type || '',
      };
      if (req.query.format === 'json') return reply.send({ view });
      return reply.view('ros/page-merch-items.ejs', await shell(req, { view, error }));
    },
    item: async (req, reply, error = null) => {
      const view = await merch.getItem(req.packScope, req.query.id);
      view.form = await merch.formData(req.packScope);
      if (req.query.format === 'json') return reply.send({ view });
      return reply.view('ros/page-merch-item.ejs', await shell(req, { view, error }));
    },
    receive: async (req, reply, error = null) => {
      const view = { form: await merch.formData(req.packScope) };
      if (req.query.format === 'json') return reply.send({ view });
      return reply.view('ros/page-merch-receive.ejs', await shell(req, { view, error }));
    },
    count: async (req, reply, error = null) => {
      const view = { form: await merch.formData(req.packScope) };
      if (req.query.format === 'json') return reply.send({ view });
      return reply.view('ros/page-merch-count.ejs', await shell(req, { view, error }));
    },
  };

  const get = (path, page) => app.get(path, { preHandler: owner }, async (req, reply) => {
    try { return await pages[page](req, reply); }
    catch (err) { if (!err.crm) throw err; return reply.code(err.statusCode).send({ error: err.message }); }
  });
  get('/ros/merch', 'home');
  get('/ros/merch/items', 'items');
  get('/ros/merch/item', 'item');
  get('/ros/merch/receive', 'receive');
  get('/ros/merch/count', 'count');

  const back = {
    location: () => '/ros/merch', department: () => '/ros/merch', vendor: () => '/ros/merch',
    item: (r) => '/ros/merch/item?id=' + r.id, item_update: (r, b) => '/ros/merch/item?id=' + b.id,
    receive: () => '/ros/merch/receive', count: (r, b) => '/ros/merch/item?id=' + (b.item_id || ''),
    adjust: (r, b) => '/ros/merch/item?id=' + (b.item_id || ''), price: (r, b) => '/ros/merch/item?id=' + (b.item_id || ''),
  };
  const pageFor = { item: 'items', item_update: 'item', receive: 'receive', count: 'count', adjust: 'item', price: 'item' };

  app.post('/ros/merch', { preHandler: owner }, async (req, reply) => {
    const b = req.body || {};
    const projectId = req.packScope.projectId;
    const go = (path) => reply.redirect(path + (path.includes('?') ? '&' : '?') + 'project=' + projectId, 303);
    try {
      let result = null;
      switch (b.action) {
        case 'location': result = await merch.createLocation(req.packScope, b); break;
        case 'department': result = await merch.createDepartment(req.packScope, b); break;
        case 'vendor': result = await merch.createVendor(req.packScope, b); break;
        case 'item': result = await merch.createItem(req.packScope, b); break;
        case 'item_update': result = await merch.updateItem(req.packScope, b); break;
        case 'receive': {
          const ids = arr(b.item_id); const qtys = arr(b.qty); const costs = arr(b.unit_cost);
          const lines = ids.map((itemId, i) => ({ itemId, qty: qtys[i], unitCost: costs[i] })).filter((l) => String(l.itemId ?? '').trim() !== '');
          result = await merch.receiveStock(req.packScope, { locationId: b.location_id, vendorId: b.vendor_id, reference: b.reference, lines });
          break;
        }
        case 'adjust': result = await merch.adjustStock(req.packScope, b); break;
        case 'count': result = await merch.countStock(req.packScope, b); break;
        case 'price': result = await merch.changePrice(req.packScope, b); break;
        default: return reply.code(400).send({ error: 'unknown_action' });
      }
      const target = (back[b.action] || back.location)(result, b);
      return go(target);
    } catch (err) {
      if (!err.crm) throw err;
      reply.code(err.statusCode);
      const page = pageFor[b.action];
      if ([400, 409].includes(err.statusCode) && page && req.headers.accept?.includes('text/html')) {
        if (page === 'item') req.query.id = b.id || b.item_id;
        return pages[page](req, reply, err.message);
      }
      return reply.send({ error: err.message });
    }
  });
}
