// src/concierge/items.js — Concierge Plan A (2026-10-07): repairs (concierge_request_items) and their route (spec Flow
// 4). A repair is typed by staff (the AI proposal is Plan C), carries a trade from data/trades.json, and optionally a
// catalog item with a quantity (then it can be priced, src/concierge/pricing.js). Routing to a crew makes a DRAFT work
// order on the move's job in the same transaction; vendors (a directory crew of kind 'sub') arrive with Plan B. Only the
// business doing the work changes repairs: every function locks through lockRequest (provider side).
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { lockJob } from '../field/store.js';
import { insertWorkOrder } from '../field/work-orders.js';
import { lockRequest } from './requests.js';
import { isOpen, logMove } from './moves.js';

export const TRADES = JSON.parse(fs.readFileSync(path.join(config.root, 'data/trades.json'), 'utf8')).trades;
export const TRADE_KEYS = TRADES.map((t) => t.key);
export const ITEM_STATUSES = ['proposed', 'accepted', 'declined', 'scheduled', 'done'];
export const ROUTES = ['crew', 'vendor', 'declined'];
const nn = (v) => (v == null ? null : Number(v));

function tradeOf(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return '';
  if (!TRADE_KEYS.includes(s)) fail(400, `Trade must be one of: ${TRADE_KEYS.join(', ')}`);
  return s;
}
function qtyOf(v) {
  if (v == null || String(v).trim() === '') return null;
  const n = Number(String(v).trim());
  if (!Number.isFinite(n) || n <= 0 || n > 99999999.99) fail(400, 'Quantity must be a number more than 0');
  return Math.round(n * 100) / 100;
}
async function activeCatalog(db, scope, id) {
  const row = await db.get('SELECT id FROM field_catalog WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [id, scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Catalog item not found (or archived)');
}
async function lockItem(db, scope, id) {
  const iid = idOf(id, 'Repair');
  const pre = await db.get('SELECT i.request_id FROM concierge_request_items i JOIN concierge_requests r ON r.id=i.request_id WHERE i.id=? AND r.workspace_id=? AND r.project_id=?', [iid, scope.workspaceId, scope.projectId]);
  if (!pre) fail(404, 'Repair not found');
  const { move, request } = await lockRequest(db, scope, pre.request_id);
  const item = await db.get('SELECT * FROM concierge_request_items WHERE id=? FOR UPDATE', [iid]);
  return { move, request, item };
}

export async function addItem(scope, input) {
  const text = str(input.text, { max: 500, min: 1, label: 'Repair' });
  const trade = tradeOf(input.trade);
  const pageRef = str(input.page_ref, { max: 40, label: 'Report page' });
  const catalogId = input.catalog_id == null || input.catalog_id === '' ? null : idOf(input.catalog_id, 'Catalog item');
  const qty = qtyOf(input.qty);
  if (catalogId && qty == null) fail(400, 'A catalog item needs a quantity');
  return tx(async (db) => {
    const { move, request } = await lockRequest(db, scope, input.request_id);
    isOpen(move); // a cancelled or completed move takes no new repairs (cancelMove leaves accepted requests standing)
    if (['done', 'cancelled'].includes(request.status)) fail(409, `This request is ${request.status}.`);
    if (catalogId) await activeCatalog(db, scope, catalogId);
    const seq = Number((await db.get('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM concierge_request_items WHERE request_id=?', [request.id])).n);
    const r = await db.run("INSERT INTO concierge_request_items (request_id, seq, text, trade, source, page_ref, catalog_id, qty, status) VALUES (?,?,?,?,'typed',?,?,?,'proposed')", [request.id, seq, text, trade, pageRef, catalogId, qty]);
    await logMove(db, move.id, scope, 'item', `Repair added to "${request.title}": ${text}`);
    return { id: Number(r.insertId), seq };
  });
}

export async function setItem(scope, input) {
  const trade = input.trade === undefined ? undefined : tradeOf(input.trade);
  const catalogId = input.catalog_id === undefined ? undefined : input.catalog_id === '' || input.catalog_id == null ? null : idOf(input.catalog_id, 'Catalog item');
  const qty = input.qty === undefined ? undefined : qtyOf(input.qty);
  return tx(async (db) => {
    const { move, item } = await lockItem(db, scope, input.item_id);
    isOpen(move);
    if (['done', 'declined'].includes(item.status)) fail(409, `This repair is ${item.status}.`);
    const next = {
      trade: trade === undefined ? item.trade : trade,
      catalog_id: catalogId === undefined ? nn(item.catalog_id) : catalogId,
      qty: qty === undefined ? (item.qty == null ? null : Number(item.qty)) : qty,
    };
    if (next.catalog_id && next.qty == null) fail(400, 'A catalog item needs a quantity');
    if (next.catalog_id) await activeCatalog(db, scope, next.catalog_id);
    await db.run('UPDATE concierge_request_items SET trade=?, catalog_id=?, qty=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [next.trade, next.catalog_id, next.qty, item.id]);
    await logMove(db, move.id, scope, 'item', `Repair "${String(item.text).slice(0, 120)}" updated.`);
    return { id: Number(item.id), ...next };
  });
}

export async function acceptItem(scope, input) {
  const route = String(input.route || 'crew').trim().toLowerCase();
  if (route === 'vendor') fail(400, 'Vendor routing arrives with the vendor directory (Concierge Plan B). Send it to a crew, or decline it.');
  if (route !== 'crew') fail(400, 'Route is crew (vendors arrive with Plan B)');
  return tx(async (db) => {
    const { move, request, item } = await lockItem(db, scope, input.item_id);
    isOpen(move); // never draft a work order on a cancelled or completed move's job
    if (!['accepted', 'in_progress'].includes(request.status)) fail(409, 'Accept the request first: that opens the job the work order goes on.');
    if (item.status !== 'proposed') fail(409, `This repair is ${item.status}.`);
    const job = await lockJob(db, scope, move.job_id); // 409 when the job is trashed or archived (review focus 4)
    const wo = await insertWorkOrder(db, scope, job, {
      title: String(item.text).slice(0, 160),
      instructions: `Concierge move #${move.id}, request "${request.title}"${item.page_ref ? `, report page ${item.page_ref}` : ''}.`,
      crew_id: input.crew_id, scheduled_start: input.scheduled_start, scheduled_end: input.scheduled_end,
    });
    await db.run("UPDATE concierge_request_items SET status='accepted', route='crew', work_order_id=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [wo.id, item.id]);
    await logMove(db, move.id, scope, 'work_order', `Repair "${String(item.text).slice(0, 120)}" accepted; work order #${wo.id} drafted.`);
    return { id: Number(item.id), work_order_id: Number(wo.id) };
  });
}

export async function declineItem(scope, input) {
  const { rollup } = await import('./sync.js'); // Task 6 module; lazy so the request rollup and this file load in any order
  return tx(async (db) => {
    const { move, request, item } = await lockItem(db, scope, input.item_id);
    if (item.status !== 'proposed') fail(409, `Only a repair waiting for a route can be declined; this one is ${item.status}. Cancel its work order instead.`);
    await db.run("UPDATE concierge_request_items SET status='declined', route='declined', updated_at=CURRENT_TIMESTAMP(3) WHERE id=?", [item.id]);
    await logMove(db, move.id, scope, 'item', `Repair "${String(item.text).slice(0, 120)}" declined.`);
    return { id: Number(item.id), status: 'declined', request_status: await rollup(db, scope, request.id, move.id) };
  });
}
