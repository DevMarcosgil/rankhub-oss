// test/field.stock.schema.test.js — migration 519 lands every Trucks & Stock table and column.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable } from './helpers.js';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
const cols = async (t) => new Set((await q('SELECT column_name AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ?', [t])).map((r) => r.c));
test('519: tables and columns exist', async () => {
  for (const [t, need] of [
    ['field_vehicles', ['name', 'number', 'plate', 'vin', 'odometer', 'driver_worker_id', 'status', 'insurance_expires_on', 'registration_expires_on', 'fixed_asset_id', 'location_id', 'workspace_location_id', 'archived_at', 'revision']],
    ['field_stock_locations', ['kind', 'name', 'job_id', 'active']],
    ['field_stock_levels', ['item_id', 'location_id', 'on_hand_milli', 'counted_at']],
    ['field_par_lists', ['name', 'vehicle_id', 'archived_at', 'revision']],
    ['field_par_list_items', ['par_list_id', 'item_id', 'target_milli', 'group_name', 'position']],
    ['field_stock_transfers', ['kind', 'from_location_id', 'to_location_id', 'job_id', 'moved_on', 'note', 'material_order_id']],
    ['field_stock_transfer_lines', ['transfer_id', 'item_id', 'qty_milli', 'delta_milli', 'books_move_id']],
    ['field_work_orders', ['vehicle_id']], ['books_mileage', ['vehicle_id']], ['field_material_orders', ['deliver_to_location_id']],
  ]) { const c = await cols(t); for (const n of need) assert.ok(c.has(n), `${t}.${n}`); if (!['field_work_orders', 'books_mileage', 'field_material_orders'].includes(t)) { assert.ok(c.has('workspace_id') && c.has('project_id'), `${t} scope`); } }
});
test('519: a second boot does not fail (idempotent)', async () => { const again = await buildApp({ logger: false }); await again.close(); });
