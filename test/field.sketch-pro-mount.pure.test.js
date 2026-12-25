/**
 * Pure (DB-free) unit & contract tests for Sketch Pro mount, real-store wiring,
 * ship-dark flag gating, migration 724 DDL, and security/CSP guardrails.
 *
 * Run: node --test test/field.sketch-pro-mount.pure.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sketchProPlugin from '../src/routes/sketch-pro-plugin.js';
import {
  SKETCH_PRO_KIND,
  isSketchProEnabled,
  sanitizeSketchLine,
  buildEstimateItemInput,
  loadSketchPro,
  saveSketchPro,
  transferSketchLinesToEstimate,
} from '../src/field/sketch-pro-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function createFakeFastify() {
  const routes = [];
  const hooks = [];
  const instance = {
    routes,
    hooks,
    addHook(name, fn) { hooks.push({ name, fn }); },
    get(url, handler) { routes.push({ method: 'GET', url, handler }); },
    post(url, handler) { routes.push({ method: 'POST', url, handler }); },
    async register(plugin) { await plugin(instance); },
  };
  return instance;
}

test('M01: isSketchProEnabled defaults OFF when SKETCH_PRO is unset or 0, ON only when 1', () => {
  assert.equal(isSketchProEnabled({}), false);
  assert.equal(isSketchProEnabled({ SKETCH_PRO: '0' }), false);
  assert.equal(isSketchProEnabled({ SKETCH_PRO: 'true' }), false);
  assert.equal(isSketchProEnabled({ SKETCH_PRO: '1' }), true);
});

test('M02: Flag-OFF — sketchProPlugin registers ZERO routes when disabled (routes 404)', async () => {
  const app = createFakeFastify();
  await sketchProPlugin(app, { enabled: false });
  assert.equal(app.routes.length, 0);
  assert.equal(app.hooks.length, 0);
});

test('M03: Flag-ON — sketchProPlugin registers GET/POST /sketch and POST /lines/from-sketch', async () => {
  const app = createFakeFastify();
  await sketchProPlugin(app, { enabled: true });
  const sigs = app.routes.map((r) => `${r.method} ${r.url}`).sort();
  assert.deepEqual(sigs, [
    'GET /field/estimate/:id/sketch',
    'POST /field/estimate/:id/lines/from-sketch',
    'POST /field/estimate/:id/sketch',
  ]);
  assert.equal(app.hooks.length, 1);
  assert.equal(app.hooks[0].name, 'preHandler');
});

test('M04: buildEstimateItemInput always leaves all four unit_*_cents null (zero invented prices)', () => {
  const item = buildEstimateItemInput({
    trade: 'Drywall',
    description: '2ft Flood Cut Drywall',
    qty: 64.5,
    unit: 'SF',
    formula: '32.25 LF x 2 ft',
    unit_price_cents: 850,
    priceSource: 'field_catalog',
  });
  assert.equal(item.kind, 'item');
  assert.equal(item.description, '2ft Flood Cut Drywall');
  assert.equal(item.trade, 'Drywall');
  assert.equal(item.unit, 'SF');
  assert.equal(item.quantity_source, 'typed');
  assert.equal(item.quantity, 64.5);
  assert.equal(item.unit_materials_cents, null);
  assert.equal(item.unit_labor_cents, null);
  assert.equal(item.unit_equipment_cents, null);
  assert.equal(item.unit_market_cents, null);
  assert.match(item.note, /32\.25 LF x 2 ft/);
});

test('M05: saveSketchPro & loadSketchPro round-trip byte-identical payload on real 336+724 columns', async () => {
  const rows = new Map();
  let nextId = 1;
  const scope = { workspaceId: 1, projectId: 22, userId: 7 };
  const payload = {
    schemaVersion: 'sketch-pro-2.3',
    projectId: 22,
    estimateId: 501,
    rooms: [{ id: 'r1', name: 'Kitchen', wIn: 168, hIn: 144, ceilingIn: 96 }],
    fixtures: [{ id: 'f1', roomId: 'r1', key: 'kitchen_sink' }],
  };

  const mockTx = async (fn) => fn({
    async get(sql, params) {
      if (/FROM\s+field_estimates/i.test(sql)) return { id: params[0], status: 'draft' };
      if (/FROM\s+field_estimate_sketches/i.test(sql)) {
        assert.equal(params[3], SKETCH_PRO_KIND);
        return rows.get(`${params[0]}:${params[1]}:${params[2]}:${params[3]}`) || null;
      }
      throw new Error(`Unexpected get SQL: ${sql}`);
    },
    async run(sql, params) {
      if (/^INSERT\s+INTO\s+field_estimate_sketches/i.test(sql)) {
        assert.match(sql, /\(workspace_id,\s*project_id,\s*estimate_id,\s*kind,\s*name,\s*data,\s*revision\)/i);
        const id = nextId++;
        rows.set(`${params[0]}:${params[1]}:${params[2]}:${params[3]}`, {
          id, workspace_id: params[0], project_id: params[1], estimate_id: params[2],
          kind: params[3], name: params[4], data: params[5], revision: 1, updated_at: '2026-12-10T19:00:00Z',
        });
        return { insertId: id };
      }
      if (/^UPDATE\s+field_estimate_sketches/i.test(sql)) {
        for (const [k, r] of rows.entries()) {
          if (r.id === params[3]) {
            rows.set(k, { ...r, name: params[0], data: params[1], revision: params[2] });
            return { affectedRows: 1 };
          }
        }
      }
      throw new Error(`Unexpected run SQL: ${sql}`);
    },
  });

  const mockOne = async (sql, params) => {
    if (/FROM\s+field_estimates/i.test(sql)) return { id: params[0] };
    if (/FROM\s+field_estimate_sketches/i.test(sql)) {
      return rows.get(`${params[0]}:${params[1]}:${params[2]}:${params[3]}`) || null;
    }
    throw new Error(`Unexpected one SQL: ${sql}`);
  };

  const saved1 = await saveSketchPro(scope, 501, payload, { tx: mockTx });
  assert.equal(saved1.ok, true);
  assert.equal(saved1.kind, 'sketch-pro');
  assert.equal(saved1.revision, 1);

  const loaded = await loadSketchPro(scope, 501, { one: mockOne });
  assert.equal(loaded.found, true);
  assert.deepEqual(loaded.payload, payload);

  // Upsert bumps revision instead of creating a duplicate row
  const saved2 = await saveSketchPro(scope, 501, { ...payload, rooms: [...payload.rooms, { id: 'r2', name: 'Bath', wIn: 96, hIn: 84 }] }, { tx: mockTx });
  assert.equal(saved2.revision, 2);
  assert.equal(rows.size, 1);
});

test('M06: transferSketchLinesToEstimate delegates to estimating.js saveItems() with exact contract', async () => {
  const scope = { workspaceId: 1, projectId: 22, userId: 7 };
  let capturedCall = null;

  const res = await transferSketchLinesToEstimate(
    scope,
    501,
    {
      viewMode: 'ros',
      lines: [
        { trade: 'Flooring', description: 'LVP Flooring', qty: 168, unit: 'SF', formula: '14x12' },
        { trade: 'Paint', description: 'Wall Paint', qty: 392, unit: 'SF', formula: 'Walls minus openings', unit_price_cents: 999 },
      ],
    },
    {
      readEstimate: async () => ({ estimate: { id: 501, revision: 4 } }),
      saveItems: async (sc, input) => {
        capturedCall = { sc, input };
        return {
          id: input.id,
          revision: input.revision + 1,
          items: input.items.map((it, i) => ({ id: 90 + i, ...it })),
          totals: { subtotal_cents: 0, rcv_cents: 0, acv_cents: 0, net_claim_cents: 0 },
        };
      },
    }
  );

  assert.ok(capturedCall, 'must call estimating.js saveItems()');
  assert.equal(capturedCall.input.id, 501);
  assert.equal(capturedCall.input.revision, 4);
  assert.equal(capturedCall.input.items.length, 2);
  assert.equal(capturedCall.input.items[1].unit_materials_cents, null);
  assert.equal(res.revision, 5);
  assert.equal(res.insertedCount, 2);
  assert.equal(res.zeroInventedPrices, true);
  assert.equal(res.redirectUrl, '/field/estimate?project=22&id=501&tab=estimate&ui=ros');
});

test('M07: Zero references to nonexistent field_estimate_lines table in store, plugin, and addon', () => {
  const files = [
    'src/field/sketch-pro-store.js',
    'src/routes/sketch-pro-plugin.js',
    'scripts/sketch-pro-server-addon.js',
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /field_estimate_lines/i, `${rel} must not reference nonexistent field_estimate_lines`);
    assert.doesNotMatch(src, /\brequire\s*\(/, `${rel} must be Node 22 ESM (zero require())`);
    assert.doesNotMatch(src, /\bWSG\b|Legacy Services Group|legacyservices/i, `${rel} must have zero WSG references`);
  }
});

test('M08: Migration 724 complies with MariaDB DDL guardrails and preserves existing kinds', () => {
  const sql = fs.readFileSync(path.join(ROOT, 'migrations/724_sketch_pro_kind.sql'), 'utf8');
  // Gate repair (Claude intake): scan executable SQL only — the migration's own
  // comments legitimately mention DROP / COLLATE while documenting what it avoids.
  const sqlCode = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  assert.match(sqlCode, /ALTER TABLE field_estimate_sketches MODIFY COLUMN kind ENUM\('floor','roof','exterior','sketch-pro'\) NOT NULL;/);
  assert.doesNotMatch(sqlCode, /DEFAULT CHARSET|COLLATE|DROP\s+/i);
});

test('M09: views/partials/est-sketch-pro-gated.ejs is CSP-clean, gated on SKETCH_PRO, and has zero /public/ paths', () => {
  const ejs = fs.readFileSync(path.join(ROOT, 'views/partials/est-sketch-pro-gated.ejs'), 'utf8');
  // Gate repair (Claude intake): strip EJS comments before negative scans — the
  // header comment legitimately names the "<script>" tag it forbids.
  const ejsCode = ejs.replace(/<%#[\s\S]*?%>/g, '');
  assert.match(ejsCode, /if\s*\(_enabled\)/);
  assert.doesNotMatch(ejsCode, /<script[\s>]/i);
  assert.doesNotMatch(ejsCode, /\son(click|change|input|load|submit)=/i);
  assert.doesNotMatch(ejsCode, /\/public\//i);
});

test('M10: sanitizeSketchLine strips non-catalog unit_price_cents and handles invalid qty safely', () => {
  const clean = sanitizeSketchLine({ description: 'Baseboard', qty: -5, unit: 'LF', unit_price_cents: 450 });
  assert.equal(clean.qty, 0);
  assert.equal(clean.unit_price_cents, null);
  assert.equal(clean.line_total_cents, null);
});
