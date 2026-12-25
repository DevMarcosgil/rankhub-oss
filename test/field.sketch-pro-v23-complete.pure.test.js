/**
 * Sketch Pro v2.3+ Complete Pure Tests (updated for Real Store schema):
 *  - SVG Corner Resize Handles & Blueprint Background Overlay
 *  - MariaDB Migration 724 SQL Validation (field_estimate_sketches kind ENUM)
 *  - Fastify Server Addon (GET/POST /sketch on real 336+724 schema + POST /lines/from-sketch via saveItems)
 *  - Hard Guardrail: Zero Invented Prices on Server Transfer
 *  - Shell EJS + UI Script CSP & Scope Assembly Key Alignment
 */
'use strict';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import '../public/field-sketch-pro-engine.js';
import '../public/field-sketch-pro-canvas.js';
import * as ServerAddon from '../scripts/sketch-pro-server-addon.js';

const SketchPro = globalThis.RankHubSketchPro;
const Canvas = globalThis.RankHubSketchProCanvas;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function createMockApp() {
  const routes = {};
  return {
    routes,
    get(routePath, handler) { routes[`GET ${routePath}`] = handler; },
    post(routePath, handler) { routes[`POST ${routePath}`] = handler; },
  };
}

function createMockReply() {
  const res = { statusCode: 200, body: null };
  return {
    res,
    code(c) { res.statusCode = c; return this; },
    send(payload) { res.body = payload; return res; },
  };
}

function createMockDbAndStore() {
  const sketches = new Map();
  const savedItems = [];
  let revision = 1;
  let seq = 100;

  const db = {
    sketches,
    async query(sql, params) {
      if (/FROM\s+field_estimates\b/i.test(sql)) {
        return [[{ id: params[0], status: 'draft' }]];
      }
      if (/^SELECT\s+id,\s*name,\s*data/i.test(sql) || /^SELECT\s+id,\s*revision\s+FROM\s+field_estimate_sketches/i.test(sql)) {
        const key = `${params[0]}:${params[1]}:${params[2]}:${params[3]}`;
        const row = sketches.get(key);
        return [row ? [row] : []];
      }
      if (/^INSERT\s+INTO\s+field_estimate_sketches/i.test(sql)) {
        const key = `${params[0]}:${params[1]}:${params[2]}:${params[3]}`;
        const id = ++seq;
        sketches.set(key, {
          id,
          workspace_id: params[0],
          project_id: params[1],
          estimate_id: params[2],
          kind: params[3],
          name: params[4],
          data: params[5],
          revision: 1,
          updated_at: '2026-12-10T11:40:00Z',
        });
        return [{ insertId: id, affectedRows: 1 }];
      }
      if (/^UPDATE\s+field_estimate_sketches/i.test(sql)) {
        for (const [k, row] of sketches.entries()) {
          if (row.id === params[3] && row.workspace_id === params[4] && row.project_id === params[5]) {
            sketches.set(k, {
              ...row,
              name: params[0],
              data: params[1],
              revision: params[2],
              updated_at: '2026-12-10T11:45:00Z',
            });
            return [{ affectedRows: 1 }];
          }
        }
        return [{ affectedRows: 0 }];
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  const readEstimate = async (_scope, id) => ({
    estimate: { id, revision, status: 'draft' },
    items: savedItems.slice(),
    totals: { subtotal_cents: 0, rcv_cents: 0, acv_cents: 0, net_claim_cents: 0 },
  });

  const saveItems = async (_scope, input) => {
    revision += 1;
    const added = (input.items || []).map((item, idx) => ({
      id: 1000 + savedItems.length + idx + 1,
      ...item,
    }));
    savedItems.push(...added);
    return {
      id: input.id,
      items: added,
      revision,
      totals: { subtotal_cents: 0, rcv_cents: 0, acv_cents: 0, net_claim_cents: 0 },
      audit: [],
    };
  };

  return { db, savedItems, readEstimate, saveItems };
}

test('V01: SVG renderer outputs touch-friendly 20x20 SE corner resize handle for every room', () => {
  const session = SketchPro.createSketchSession({ viewMode: 'ros' });
  const r = session.addRoom({ name: 'Master Bath', wIn: 120, hIn: 96 });
  const svg = Canvas.renderFloorPlanSvg(session.getState());
  assert.match(svg, new RegExp(`data-resize-handle="se" data-room-id="${r.id}"`));
  assert.match(svg, /width="20" height="20"/);
});

test('V02: SVG renderer includes blueprint background <image> overlay with configurable opacity', () => {
  const session = SketchPro.createSketchSession({ viewMode: 'classic' });
  session.addRoom({ name: 'Living Room', wIn: 180, hIn: 144 });
  const svg = Canvas.renderFloorPlanSvg(session.getState(), {
    blueprintImageUrl: 'blob:https://ops.example.com/blueprint-1',
    blueprintOpacity: 0.4,
  });
  assert.match(svg, /<image href="blob:https:\/\/centraltree\.pro\/blueprint-1"/);
  assert.match(svg, /opacity="0\.4"/);
  assert.match(svg, /data-rh-blueprint-bg="true"/);
});

test('V03: SVG renderer omits blueprint <image> when no blueprint is loaded', () => {
  const session = SketchPro.createSketchSession({ viewMode: 'classic' });
  session.addRoom({ name: 'Bedroom', wIn: 144, hIn: 120 });
  const svg = Canvas.renderFloorPlanSvg(session.getState());
  assert.doesNotMatch(svg, /data-rh-blueprint-bg/);
});

test('V04: Migration 724 extends field_estimate_sketches.kind ENUM safely for MariaDB', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../migrations/724_sketch_pro_kind.sql'), 'utf8');
  // Gate repair (Claude intake): scan executable SQL only — the migration's own
  // comments legitimately mention DROP / COLLATE while documenting what it avoids.
  const sqlCode = sql.split('\n').filter((l) => !l.trim().startsWith('--')).join('\n');
  assert.match(sqlCode, /ALTER TABLE field_estimate_sketches MODIFY COLUMN kind ENUM\('floor','roof','exterior','sketch-pro'\) NOT NULL;/);
  assert.doesNotMatch(sqlCode, /DEFAULT CHARSET|COLLATE|DROP\s+TABLE|AUTOINCREMENT/i);
});

test('V05: Server addon POST /field/estimate/:id/sketch saves sketch in real field_estimate_sketches.data and GET retrieves exact rooms', async () => {
  const app = createMockApp();
  const { db, readEstimate, saveItems } = createMockDbAndStore();
  ServerAddon.registerSketchProRoutes(app, { db, readEstimate, saveItems });

  const postReply = createMockReply();
  await app.routes['POST /field/estimate/:id/sketch'](
    {
      params: { id: '43' },
      query: { project: '22' },
      body: { schemaVersion: 'sketch-pro-2.3', rooms: [{ id: 'r1', name: 'Kitchen', wIn: 168, hIn: 144 }] },
      user: { id: 1, workspace_id: 1, email: 'marcos@example.com' },
    },
    postReply
  );
  assert.equal(postReply.res.statusCode, 200);
  assert.equal(postReply.res.body.ok, true);
  assert.equal(postReply.res.body.kind, 'sketch-pro');
  assert.equal(postReply.res.body.roomCount, 1);

  const getReply = createMockReply();
  await app.routes['GET /field/estimate/:id/sketch'](
    { params: { id: '43' }, query: { project: '22' }, user: { id: 1, workspace_id: 1 } },
    getReply
  );
  assert.equal(getReply.res.statusCode, 200);
  assert.equal(getReply.res.body.found, true);
  assert.equal(getReply.res.body.payload.rooms[0].name, 'Kitchen');
});

test('V06: Server addon GET /field/estimate/:id/sketch returns found:false cleanly when no sketch saved yet', async () => {
  const app = createMockApp();
  const { db, readEstimate, saveItems } = createMockDbAndStore();
  ServerAddon.registerSketchProRoutes(app, { db, readEstimate, saveItems });

  const reply = createMockReply();
  await app.routes['GET /field/estimate/:id/sketch']({ params: { id: '99' }, query: { project: '22' }, user: { id: 1, workspace_id: 1 } }, reply);
  assert.equal(reply.res.statusCode, 200);
  assert.equal(reply.res.body.found, false);
  assert.equal(reply.res.body.payload, null);
});

test('V07: Server addon rejects invalid estimate/project IDs with HTTP 400', async () => {
  const app = createMockApp();
  const { db, readEstimate, saveItems } = createMockDbAndStore();
  ServerAddon.registerSketchProRoutes(app, { db, readEstimate, saveItems });

  const reply = createMockReply();
  await app.routes['POST /field/estimate/:id/sketch']({ params: { id: 'abc' }, query: {}, body: { rooms: [] } }, reply);
  assert.equal(reply.res.statusCode, 400);
  assert.equal(reply.res.body.ok, false);
});

test('V08: Server addon rejects sketch POST missing rooms array with HTTP 400', async () => {
  const app = createMockApp();
  const { db, readEstimate, saveItems } = createMockDbAndStore();
  ServerAddon.registerSketchProRoutes(app, { db, readEstimate, saveItems });

  const reply = createMockReply();
  await app.routes['POST /field/estimate/:id/sketch']({ params: { id: '43' }, query: { project: '22' }, body: {} }, reply);
  assert.equal(reply.res.statusCode, 400);
});

test('V09: Server addon POST /lines/from-sketch writes via saveItems and strips all unit prices to NULL', async () => {
  const app = createMockApp();
  const { db, savedItems, readEstimate, saveItems } = createMockDbAndStore();
  ServerAddon.registerSketchProRoutes(app, { db, readEstimate, saveItems });

  const reply = createMockReply();
  await app.routes['POST /field/estimate/:id/lines/from-sketch'](
    {
      params: { id: '43' },
      query: { project: '22' },
      user: { id: 1, workspace_id: 1 },
      body: {
        viewMode: 'ros',
        lines: [
          { trade: 'Flooring', description: 'LVP Flooring', qty: 132, unit: 'SF', unit_price_cents: 499 },
          { trade: 'Mold & Mitigation', description: '2ft Flood Cut Drywall', qty: 40, unit: 'SF', unit_price_cents: null },
        ],
      },
    },
    reply
  );
  assert.equal(reply.res.statusCode, 200);
  assert.equal(reply.res.body.insertedCount, 2);
  assert.equal(reply.res.body.zeroInventedPrices, true);
  assert.match(reply.res.body.redirectUrl, /&ui=ros$/);
  assert.equal(savedItems.length, 2);
  assert.equal(savedItems[0].unit_materials_cents, null);
  assert.equal(savedItems[0].unit_labor_cents, null);
  assert.equal(savedItems[0].unit_equipment_cents, null);
  assert.equal(savedItems[0].unit_market_cents, null);
});

test('V10: sanitizeSketchLine accepts explicit field_catalog price and computes exact line_total_cents without NaN', () => {
  const line = ServerAddon.sanitizeSketchLine({
    trade: 'Paint',
    description: 'Interior Wall Paint',
    qty: 332,
    unit: 'SF',
    unit_price_cents: 250,
    priceSource: 'field_catalog',
  }, 0);
  assert.equal(line.unit_price_cents, 250);
  assert.equal(line.line_total_cents, 83000);
});

test('V11: Server addon POST /lines/from-sketch preserves Classic View URL when viewMode is classic', async () => {
  const app = createMockApp();
  const { db, readEstimate, saveItems } = createMockDbAndStore();
  ServerAddon.registerSketchProRoutes(app, { db, readEstimate, saveItems });

  const reply = createMockReply();
  await app.routes['POST /field/estimate/:id/lines/from-sketch'](
    {
      params: { id: '43' },
      query: { project: '22' },
      user: { id: 1, workspace_id: 1 },
      body: {
        viewMode: 'classic',
        lines: [{ trade: 'Trim', description: 'Baseboard', qty: 41, unit: 'LF', unit_price_cents: null }],
      },
    },
    reply
  );
  assert.equal(reply.res.statusCode, 200);
  assert.equal(reply.res.body.redirectUrl, '/field/estimate?project=22&id=43&tab=estimate');
});

test('V12: Server addon POST /lines/from-sketch rejects empty lines array with HTTP 400', async () => {
  const app = createMockApp();
  const { db, readEstimate, saveItems } = createMockDbAndStore();
  ServerAddon.registerSketchProRoutes(app, { db, readEstimate, saveItems });

  const reply = createMockReply();
  await app.routes['POST /field/estimate/:id/lines/from-sketch'](
    { params: { id: '43' }, query: { project: '22' }, body: { lines: [] } },
    reply
  );
  assert.equal(reply.res.statusCode, 400);
});

test('V13: Every data-rh-assembly button in est-sketch-pro-shell.ejs matches a real SCOPE_ASSEMBLIES key', () => {
  const ejs = fs.readFileSync(path.join(__dirname, '../views/partials/est-sketch-pro-shell.ejs'), 'utf8');
  const matches = [...ejs.matchAll(/data-rh-assembly="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(matches.length, 5);
  for (const key of matches) {
    assert.ok(Canvas.SCOPE_ASSEMBLIES[key], `Missing SCOPE_ASSEMBLIES key: ${key}`);
  }
});

test('V14: est-sketch-pro-shell.ejs is 100% CSP-clean (zero inline onclick/onchange/onload handlers)', () => {
  const ejs = fs.readFileSync(path.join(__dirname, '../views/partials/est-sketch-pro-shell.ejs'), 'utf8');
  assert.doesNotMatch(ejs, /\son(click|change|input|load|submit)=/i);
  assert.match(ejs, /data-rh-file="photo"/);
  assert.match(ejs, /data-rh-file="blueprint"/);
});

test('V15: Scope Assembly + Quantities full-loop renders clean non-undefined labels for all 5 packages', () => {
  const session = SketchPro.createSketchSession({ viewMode: 'ros' });
  const r = session.addRoom({ name: 'Kitchen', wIn: 144, hIn: 120 });
  for (const key of Object.keys(Canvas.SCOPE_ASSEMBLIES)) {
    const res = Canvas.applyScopeAssembly(key, r);
    assert.ok(res.label && res.label.length > 3);
    assert.ok(res.lines.length >= 3);
    assert.ok(res.lines.every((l) => l.unit_price_cents === null));
  }
});
