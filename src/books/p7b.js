// Books PR 7b: inventory, fixed assets, customer statements, and marketing ROI.
// Money is integer cents. Every inventory and depreciation change posts through the immutable Books ledger.
// Statements keep a creation-time snapshot and are downloaded only when a user asks; nothing is emailed.
import { q, one } from '../db.js';
import { txRetry, fail, str, idOf, activity } from '../crm/store.js';
import * as ledger from './ledger.js';
import * as charts from './charts.js';
import { newDoc, Flow } from '../field/pdf.js';

const W = (s) => [s.workspaceId, s.projectId];
const last = (v) => Array.isArray(v) ? v[v.length - 1] : v;
const big = (v) => v == null || v === '' ? 0n : typeof v === 'bigint' ? v : BigInt(String(v).split('.')[0]);
const dateOf = (v) => v instanceof Date ? v.toISOString().slice(0, 10) : String(v || '').slice(0, 10);
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MOVES = ['count', 'in', 'out', 'job', 'lost'];
const MAX_POST_CENTS = 100000000000n; // $1 billion, matching Books' ledger limit.
const MAX_STOCK_MILLI = 9223372036854775807n; // signed BIGINT storage limit.
const within = (v, lo, hi) => Number.isSafeInteger(Number(v)) && Number(v) >= lo && Number(v) <= hi;

function quantityMilli(v, label = 'Quantity') {
  const s = String(last(v) ?? '').trim().replace(/,/g, '');
  if (!/^\d+(?:\.\d{1,3})?$/.test(s)) fail(400, `${label} must be a non-negative quantity with up to 3 decimal places`);
  const [whole, fraction = ''] = s.split('.');
  const n = BigInt(whole) * 1000n + BigInt((fraction + '000').slice(0, 3));
  if (n > 100000000000000n) fail(400, `${label} is too large`);
  return n;
}
export const fmtQty = (v) => {
  const n = big(v); const a = n < 0n ? -n : n;
  const whole = a / 1000n; const fraction = String(a % 1000n).padStart(3, '0').replace(/0+$/, '');
  return `${n < 0n ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
};
const roundedCents = (milli, unitCost) => {
  const n = milli * unitCost;
  const abs = n < 0n ? -n : n;
  const rounded = (abs + 500n) / 1000n;
  return n < 0n ? -rounded : rounded;
};
const accountRow = async (db, scope, id) => db.get('SELECT id, type, active, detail_type, is_bank FROM books_accounts WHERE id=? AND workspace_id=? AND project_id=?', [id, ...W(scope)]);
const FUNDING_DETAILS = new Set(['checking', 'savings', 'cash', 'credit_card', 'accounts_payable']);
const canFundPurchase = (a) => !!a && Number(a.active) && ((a.type === 'asset' && (Number(a.is_bank) || FUNDING_DETAILS.has(a.detail_type))) || (a.type === 'liability' && FUNDING_DETAILS.has(a.detail_type)));
const accountOfType = async (db, scope, id, type, label) => {
  const a = await accountRow(db, scope, id);
  if (!a || a.type !== type || !Number(a.active)) fail(400, `${label} must be an active ${type} account in this book`);
  return Number(a.id);
};
const dateIn = (v, label) => {
  const day = ledger.isoDate(last(v));
  if (!day) fail(400, `${label} is required`);
  if (new Date(`${day}T12:00:00Z`).toISOString().slice(0, 10) !== day) fail(400, `${label} must be a real calendar date`);
  return day;
};
const monthLast = (ym) => new Date(Date.UTC(Number(ym.slice(0, 4)), Number(ym.slice(5, 7)), 0)).toISOString().slice(0, 10);
const monthIndex = (ym) => Number(ym.slice(0, 4)) * 12 + Number(ym.slice(5, 7)) - 1;

// ---- Inventory ----
export async function listInventory(scope) {
  const rows = await q(`SELECT i.*, aa.number AS asset_number, aa.name AS asset_name, ea.number AS expense_number, ea.name AS expense_name
    FROM books_inventory_items i
    JOIN books_accounts aa ON aa.id=i.asset_account_id AND aa.workspace_id=i.workspace_id AND aa.project_id=i.project_id
    JOIN books_accounts ea ON ea.id=i.expense_account_id AND ea.workspace_id=i.workspace_id AND ea.project_id=i.project_id
    WHERE i.workspace_id=? AND i.project_id=? AND i.archived_at IS NULL ORDER BY i.name, i.id`, W(scope));
  return rows.map((r) => ({ ...r, id: Number(r.id), on_hand_milli: String(r.on_hand_milli), unit_cost_cents: String(r.unit_cost_cents), reorder_at_milli: String(r.reorder_at_milli), value_cents: ((big(r.on_hand_milli) * big(r.unit_cost_cents) + 500n) / 1000n).toString(), low: big(r.reorder_at_milli) > 0n && big(r.on_hand_milli) <= big(r.reorder_at_milli) }));
}
export async function inventoryMoves(scope, itemId) {
  const id = idOf(itemId, 'Inventory item');
  return q(`SELECT m.*, j.job_code FROM books_inventory_moves m
    LEFT JOIN field_jobs j ON j.id=m.job_id AND j.workspace_id=m.workspace_id AND j.project_id=m.project_id
    WHERE m.workspace_id=? AND m.project_id=? AND m.item_id=? ORDER BY m.id DESC LIMIT 100`, [...W(scope), id]);
}
export async function createInventoryItem(scope, input) {
  const sku = str(last(input.sku), { min: 1, max: 64, label: 'SKU' });
  const name = str(last(input.name), { min: 1, max: 120, label: 'Item name' });
  const unit = str(last(input.unit) || 'each', { min: 1, max: 24, label: 'Unit' });
  const unitCost = ledger.centsIn(last(input.unit_cost), 'Unit cost');
  const reorder = quantityMilli(last(input.reorder_at) || '0', 'Reorder point');
  const assetId = idOf(last(input.asset_account_id), 'Inventory asset account');
  const expenseId = idOf(last(input.expense_account_id), 'Inventory expense account');
  const receiptId = idOf(last(input.receipt_account_id), 'Receipt funding account');
  const locationId = Number(last(input.location_id) || 0);
  if (!within(locationId, 0, 2147483647)) fail(400, 'Location is invalid');
  return txRetry(async (db) => {
    const stockAsset = await accountRow(db, scope, assetId);
    if (!stockAsset || stockAsset.type !== 'asset' || !Number(stockAsset.active) || stockAsset.detail_type !== 'inventory_asset') fail(400, 'Inventory asset must use the active Inventory Asset account');
    await accountOfType(db, scope, expenseId, 'expense', 'Inventory expense account');
    const receipt = await accountRow(db, scope, receiptId);
    if (!canFundPurchase(receipt) || receiptId === assetId) fail(400, 'Receipt funding must be a different active bank, cash, card, or payable account in this book');
    if (locationId && !(await db.get('SELECT id FROM workspace_locations WHERE id=? AND workspace_id=? AND active=1', [locationId, scope.workspaceId]))) fail(400, 'Location must be active in this workspace');
    const r = await db.run(`INSERT INTO books_inventory_items
      (workspace_id, project_id, sku, name, unit, unit_cost_cents, asset_account_id, expense_account_id, receipt_account_id, reorder_at_milli, location_id, created_by, updated_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [...W(scope), sku, name, unit, unitCost.toString(), assetId, expenseId, receiptId, reorder.toString(), locationId, scope.userId ?? null, scope.userId ?? null]);
    await activity(db, scope, 'books.inventory.created', r.insertId, `${sku} ${name}`);
    return { id: Number(r.insertId) };
  });
}
export async function archiveInventoryItem(scope, input) {
  const id = idOf(last(input.item_id), 'Inventory item');
  return txRetry(async (db) => {
    const item = await db.get('SELECT id, sku, name, on_hand_milli FROM books_inventory_items WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL FOR UPDATE', [id, ...W(scope)]);
    if (!item) fail(404, 'Inventory item not found');
    if (big(item.on_hand_milli) !== 0n) fail(409, 'Bring the on-hand quantity to zero before archiving this item');
    await db.run('UPDATE books_inventory_items SET archived_at=CURRENT_TIMESTAMP(3), updated_by=? WHERE id=? AND workspace_id=? AND project_id=?', [scope.userId ?? null, id, ...W(scope)]);
    await activity(db, scope, 'books.inventory.archived', id, `${item.sku} ${item.name}`);
    return { id };
  });
}
export async function recordInventoryMove(scope, input) {
  const itemId = idOf(last(input.item_id), 'Inventory item');
  const reason = MOVES.includes(String(last(input.reason))) ? String(last(input.reason)) : fail(400, `Reason must be ${MOVES.join(', ')}`);
  const movedOn = dateIn(input.moved_on, 'Date');
  const requested = quantityMilli(last(input.quantity), reason === 'count' ? 'Counted quantity' : 'Quantity');
  const note = str(last(input.note) || '', { max: 255, label: 'Note' });
  const jobId = reason === 'job' ? idOf(last(input.job_id), 'Job') : 0;
  const suffix = str(last(input.memo_suffix) || '', { max: 80, label: 'Memo' });
  return txRetry(async (db) => {
    const item = await db.get('SELECT * FROM books_inventory_items WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL FOR UPDATE', [itemId, ...W(scope)]);
    if (!item) fail(404, 'Inventory item not found');
    const before = big(item.on_hand_milli);
    let delta = reason === 'count' ? requested - before : ['out', 'job', 'lost'].includes(reason) ? -requested : requested;
    if (before + delta < 0n) fail(409, 'This move would make on-hand quantity negative');
    if (before + delta > MAX_STOCK_MILLI) fail(400, 'On-hand quantity is over the storage limit');
    if (jobId && !(await db.get('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [jobId, ...W(scope)]))) fail(404, 'Job not found in this project');
    const value = roundedCents(delta, big(item.unit_cost_cents));
    const absValue = value < 0n ? -value : value;
    if (absValue > MAX_POST_CENTS) fail(400, 'This movement is over the $1 billion Books posting limit');
    const r = await db.run(`INSERT INTO books_inventory_moves
      (workspace_id, project_id, item_id, moved_on, reason, delta_milli, value_cents, job_id, note, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?)`, [...W(scope), itemId, movedOn, reason, delta.toString(), value.toString(), jobId, note, scope.userId ?? null]);
    let journalId = 0;
    let loc = Number(item.location_id) || null;
    const rawLoc = last(input.location_id);
    if (rawLoc != null && rawLoc !== '' && Number(rawLoc) !== 0) {
      const lid = idOf(rawLoc, 'Location');
      if (!(await db.get('SELECT id FROM workspace_locations WHERE id=? AND workspace_id=? AND active=1', [lid, scope.workspaceId]))) fail(404, 'Location not found');
      loc = lid;
    }
    if (value !== 0n) {
      const assetLine = { account_id: Number(item.asset_account_id), debit: value > 0n ? value : 0n, credit: value < 0n ? -value : 0n, basis: 'both', job_id: null, location_id: loc, memo: `${reason} ${item.sku}` };
      const offsetId = reason === 'in' ? Number(item.receipt_account_id) : Number(item.expense_account_id);
      const offsetLine = { account_id: offsetId, debit: value < 0n ? -value : 0n, credit: value > 0n ? value : 0n, basis: 'both', job_id: jobId || null, location_id: loc, memo: `${reason} ${item.sku}` };
      const entry = await ledger.post(db, scope, { kind: 'inventory', sourceId: Number(r.insertId), date: movedOn, memo: `Inventory ${reason}: ${item.sku} ${item.name}${suffix ? ` ${suffix}` : ''}`, lines: [assetLine, offsetLine] });
      journalId = Number(entry?.id || 0);
    }
    await db.run('UPDATE books_inventory_items SET on_hand_milli=?, updated_by=? WHERE id=? AND workspace_id=? AND project_id=?', [(before + delta).toString(), scope.userId ?? null, itemId, ...W(scope)]);
    await db.run('UPDATE books_inventory_moves SET journal_id=? WHERE id=? AND workspace_id=? AND project_id=?', [journalId, Number(r.insertId), ...W(scope)]);
    await activity(db, scope, 'books.inventory.moved', Number(r.insertId), `${item.sku} ${reason}: ${fmtQty(delta)} ${item.unit}`);
    return { id: Number(r.insertId), journal_id: journalId, delta_milli: delta.toString(), value_cents: value.toString(), location_id: loc };
  });
}

// ---- Fixed assets ----
export async function fixedAssets(scope) {
  const rows = await q(`SELECT a.*, aa.number AS asset_number, aa.name AS asset_account, da.number AS accumulated_number, da.name AS accumulated_account,
      ea.number AS expense_number, ea.name AS expense_account, fa.number AS funding_number, fa.name AS funding_account,
      COALESCE(d.total_cents,0) AS accumulated_cents,
      (a.disposal_journal_id<>0 AND EXISTS (SELECT 1 FROM books_journal r WHERE r.reversal_of_id=a.disposal_journal_id AND r.workspace_id=a.workspace_id AND r.project_id=a.project_id)) AS disposal_reversed
    FROM books_fixed_assets a
    JOIN books_accounts aa ON aa.id=a.asset_account_id AND aa.workspace_id=a.workspace_id AND aa.project_id=a.project_id
    JOIN books_accounts da ON da.id=a.accumulated_account_id AND da.workspace_id=a.workspace_id AND da.project_id=a.project_id
    JOIN books_accounts ea ON ea.id=a.expense_account_id AND ea.workspace_id=a.workspace_id AND ea.project_id=a.project_id
    JOIN books_accounts fa ON fa.id=a.acquisition_account_id AND fa.workspace_id=a.workspace_id AND fa.project_id=a.project_id
    LEFT JOIN (SELECT j.source_id AS asset_id, j.workspace_id, j.project_id, SUM(l.credit_cents-l.debit_cents) AS total_cents
      FROM books_journal j JOIN books_journal_lines l ON l.journal_id=j.id AND l.workspace_id=j.workspace_id AND l.project_id=j.project_id
      WHERE j.source_kind='depreciation' GROUP BY j.source_id, j.workspace_id, j.project_id) d
      ON d.asset_id=a.id AND d.workspace_id=a.workspace_id AND d.project_id=a.project_id
    WHERE a.workspace_id=? AND a.project_id=? ORDER BY a.disposed_on IS NOT NULL, a.name, a.id`, W(scope));
  return rows.map((r) => {
    const cost = big(r.cost_cents); const accumulated = big(r.accumulated_cents);
    const reversed = Number(r.disposal_reversed) === 1;
    const activeBookValue = cost - accumulated;
    return { ...r, id: Number(r.id), cost_cents: String(r.cost_cents), salvage_cents: String(r.salvage_cents), accumulated_cents: String(r.accumulated_cents),
      disposed_on: reversed ? null : r.disposed_on, retired_on: r.disposed_on || null, disposal_reversed: reversed,
      monthly_depreciation_cents: ((cost - big(r.salvage_cents) + BigInt(r.useful_life_months) / 2n) / BigInt(r.useful_life_months)).toString(),
      book_value_cents: (r.disposed_on && !reversed ? 0n : activeBookValue).toString() };
  });
}
async function depreciationBalance(db, scope, assetId, accountId) {
  const row = await db.get(`SELECT COALESCE(SUM(l.credit_cents-l.debit_cents),0) AS total
    FROM books_journal j JOIN books_journal_lines l ON l.journal_id=j.id AND l.workspace_id=j.workspace_id AND l.project_id=j.project_id
    WHERE j.workspace_id=? AND j.project_id=? AND j.source_kind='depreciation' AND j.source_id=? AND l.account_id=?`, [...W(scope), assetId, accountId]);
  return big(row?.total);
}
export async function createFixedAsset(scope, input) {
  const name = str(last(input.name), { min: 1, max: 120, label: 'Asset name' });
  const serial = str(last(input.serial_no) || '', { max: 80, label: 'Serial number' });
  const acquired = dateIn(input.acquired_on, 'Acquired date');
  const service = dateIn(input.placed_in_service_on || acquired, 'In-service date');
  if (service < acquired) fail(400, 'The in-service date cannot be before the acquired date');
  const cost = ledger.centsIn(last(input.cost), 'Cost');
  const salvage = ledger.centsIn(last(input.salvage) || '0', 'Salvage value');
  if (cost <= 0n || salvage > cost) fail(400, 'Cost must be positive and salvage cannot exceed cost');
  const life = Number(last(input.useful_life_months));
  if (!within(life, 1, 1200)) fail(400, 'Useful life must be 1 to 1,200 months');
  const assetId = idOf(last(input.asset_account_id), 'Asset account');
  const accumId = idOf(last(input.accumulated_account_id), 'Accumulated depreciation account');
  const expenseId = idOf(last(input.expense_account_id), 'Depreciation expense account');
  const sourceId = idOf(last(input.acquisition_account_id), 'Acquired from account');
  if (assetId === accumId || assetId === sourceId) fail(400, 'Choose separate fixed asset, accumulated depreciation, and funding accounts');
  return txRetry(async (db) => {
    const assetAccount = await accountRow(db, scope, assetId);
    const accumulatedAccount = await accountRow(db, scope, accumId);
    if (!assetAccount || assetAccount.type !== 'asset' || !Number(assetAccount.active) || !['fixed_asset', 'fixed_asset_equipment'].includes(assetAccount.detail_type)) fail(400, 'Fixed asset must use an active fixed asset account');
    if (!accumulatedAccount || accumulatedAccount.type !== 'asset' || !Number(accumulatedAccount.active) || accumulatedAccount.detail_type !== 'accumulated_depreciation') fail(400, 'Choose the active Accumulated Depreciation account');
    await accountOfType(db, scope, expenseId, 'expense', 'Depreciation expense account');
    const source = await accountRow(db, scope, sourceId);
    if (!canFundPurchase(source)) fail(400, 'Acquired from must be an active bank, cash, card, or payable account in this book');
    const r = await db.run(`INSERT INTO books_fixed_assets
      (workspace_id, project_id, name, serial_no, acquired_on, placed_in_service_on, cost_cents, salvage_cents, useful_life_months,
       asset_account_id, accumulated_account_id, expense_account_id, acquisition_account_id, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [...W(scope), name, serial, acquired, service, cost.toString(), salvage.toString(), life, assetId, accumId, expenseId, sourceId, scope.userId ?? null]);
    const posted = await ledger.post(db, scope, { kind: 'manual', date: acquired, memo: `Fixed asset acquired: ${name}`, lines: [
      { account_id: assetId, debit: cost, credit: 0n, basis: 'both', memo: `Asset ${name}` },
      { account_id: sourceId, debit: 0n, credit: cost, basis: 'both', memo: `Acquisition funding ${name}` },
    ] });
    await db.run('UPDATE books_fixed_assets SET acquisition_journal_id=? WHERE id=? AND workspace_id=? AND project_id=?', [Number(posted.id), Number(r.insertId), ...W(scope)]);
    await activity(db, scope, 'books.fixed-asset.created', Number(r.insertId), `${name}, cost ${ledger.cents(cost)}, life ${life} months; acquisition entry #${posted.id}`);
    return { id: Number(r.insertId), journal_id: Number(posted.id) };
  });
}
export async function runDepreciation(scope, input) {
  const assetId = idOf(last(input.asset_id), 'Fixed asset');
  const period = String(last(input.period) || '').trim();
  if (!MONTH.test(period)) fail(400, 'Period looks like 2026-03');
  const date = monthLast(period);
  return txRetry(async (db) => {
    const a = await db.get('SELECT * FROM books_fixed_assets WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [assetId, ...W(scope)]);
    if (!a) fail(404, 'Fixed asset not found');
    const disposalReversal = a.disposal_journal_id ? await db.get('SELECT id FROM books_journal WHERE reversal_of_id=? AND workspace_id=? AND project_id=? LIMIT 1', [a.disposal_journal_id, ...W(scope)]) : null;
    const disposed = !!a.disposed_on && !disposalReversal;
    if (disposed && period >= dateOf(a.disposed_on).slice(0, 7)) fail(409, 'Depreciation stops in the month the asset is disposed');
    if (period > new Date().toISOString().slice(0, 7)) fail(400, 'Depreciation cannot be posted for a future month');
    const first = dateOf(a.placed_in_service_on).slice(0, 7);
    const elapsed = monthIndex(period) - monthIndex(first) + 1;
    if (elapsed < 1) fail(400, 'This period is before the asset was placed in service');
    const months = Math.min(elapsed, Number(a.useful_life_months));
    const depreciable = big(a.cost_cents) - big(a.salvage_cents);
    const life = BigInt(a.useful_life_months);
    const target = (depreciable * BigInt(months) + life / 2n) / life;
    const prior = await depreciationBalance(db, scope, assetId, a.accumulated_account_id);
    const amount = target - prior;
    if (amount <= 0n) fail(409, 'There is no depreciation left to post for this period');
    const oldRun = await db.get('SELECT * FROM books_asset_depreciation_runs WHERE asset_id=? AND workspace_id=? AND project_id=? AND period=? FOR UPDATE', [assetId, ...W(scope), period]);
    if (oldRun) {
      const reversal = oldRun.journal_id ? await db.get('SELECT id FROM books_journal WHERE reversal_of_id=? AND workspace_id=? AND project_id=? LIMIT 1', [oldRun.journal_id, ...W(scope)]) : null;
      if (!reversal) fail(409, 'Depreciation was already posted for this asset and period');
    }
    const next = await db.get(`SELECT COALESCE(MAX(source_seq),0)+1 AS n FROM books_journal
      WHERE workspace_id=? AND project_id=? AND source_kind='depreciation' AND source_id=? AND reversal_of_id=0`, [...W(scope), assetId]);
    const run = oldRun
      ? { insertId: Number(oldRun.id) }
      : await db.run(`INSERT INTO books_asset_depreciation_runs (workspace_id, project_id, asset_id, period, amount_cents, created_by)
        VALUES (?,?,?,?,?,?)`, [...W(scope), assetId, period, amount.toString(), scope.userId ?? null]);
    const posted = await ledger.post(db, scope, { kind: 'depreciation', sourceId: assetId, seq: Number(next.n), date, memo: `Depreciation ${period}: ${a.name}`, lines: [
      { account_id: Number(a.expense_account_id), debit: amount, credit: 0n, basis: 'both', memo: `Depreciation ${a.name}` },
      { account_id: Number(a.accumulated_account_id), debit: 0n, credit: amount, basis: 'both', memo: `Depreciation ${a.name}` },
    ] });
    await db.run('UPDATE books_asset_depreciation_runs SET amount_cents=?, journal_id=? WHERE id=? AND workspace_id=? AND project_id=?', [amount.toString(), Number(posted.id), Number(run.insertId), ...W(scope)]);
    await activity(db, scope, 'books.fixed-asset.depreciated', assetId, `${a.name}: ${period}, ${ledger.cents(amount)}, entry #${posted.id}`);
    return { id: Number(run.insertId), journal_id: Number(posted.id), amount_cents: amount.toString() };
  });
}
export async function disposeFixedAsset(scope, input) {
  const assetId = idOf(last(input.asset_id), 'Fixed asset');
  const disposedOn = dateIn(input.disposed_on, 'Retirement date');
  return txRetry(async (db) => {
    const a = await db.get('SELECT * FROM books_fixed_assets WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [assetId, ...W(scope)]);
    if (!a) fail(404, 'Fixed asset not found');
    const priorReversal = a.disposal_journal_id ? await db.get('SELECT id FROM books_journal WHERE reversal_of_id=? AND workspace_id=? AND project_id=? LIMIT 1', [a.disposal_journal_id, ...W(scope)]) : null;
    if (a.disposed_on && !priorReversal) fail(409, 'This asset has already been retired');
    if (disposedOn < dateOf(a.placed_in_service_on)) fail(400, 'Retirement cannot be before the in-service date');
    const accumulated = await depreciationBalance(db, scope, assetId, a.accumulated_account_id);
    if (accumulated < 0n || accumulated > big(a.cost_cents)) fail(409, 'The accumulated depreciation does not reconcile to this asset');
    const bookValue = big(a.cost_cents) - accumulated;
    const lines = [
      ...(accumulated ? [{ account_id: Number(a.accumulated_account_id), debit: accumulated, credit: 0n, basis: 'both', memo: `Remove accumulated depreciation: ${a.name}` }] : []),
      { account_id: Number(a.expense_account_id), debit: bookValue, credit: 0n, basis: 'both', memo: `Retirement loss: ${a.name}` },
      { account_id: Number(a.asset_account_id), debit: 0n, credit: big(a.cost_cents), basis: 'both', memo: `Remove fixed asset: ${a.name}` },
    ].filter((l) => l.debit !== 0n || l.credit !== 0n);
    const posted = await ledger.post(db, scope, { kind: 'manual', date: disposedOn, memo: `Fixed asset retired without proceeds: ${a.name}`, lines });
    await db.run('UPDATE books_fixed_assets SET disposed_on=?, disposal_journal_id=? WHERE id=? AND workspace_id=? AND project_id=?', [disposedOn, Number(posted.id), assetId, ...W(scope)]);
    await activity(db, scope, 'books.fixed-asset.retired', assetId, `${a.name}; #${posted.id}; ${ledger.cents(bookValue)} remaining book value written off`);
    return { id: assetId, journal_id: Number(posted.id), book_value_cents: bookValue.toString() };
  });
}

// ---- Customer statements ----
async function statementSnapshot(db, scope, contactId, kind, from, to) {
  const contact = await db.get('SELECT id, name, email, phone, company FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [contactId, ...W(scope)]);
  if (!contact) fail(404, 'Customer not found in this project');
  const where = `l.workspace_id=? AND l.project_id=? AND a.detail_type='accounts_receivable' AND l.basis IN ('accrual','both') AND COALESCE(l.contact_id,j.contact_id)=?`;
  const base = [...W(scope), contactId];
  const opening = big((await db.get(`SELECT COALESCE(SUM(l.debit_cents-l.credit_cents),0) AS amount FROM books_journal_lines l
      JOIN books_journal e ON e.id=l.journal_id AND e.workspace_id=l.workspace_id AND e.project_id=l.project_id
      JOIN books_accounts a ON a.id=l.account_id AND a.workspace_id=l.workspace_id AND a.project_id=l.project_id
      LEFT JOIN field_jobs j ON j.id=l.job_id AND j.workspace_id=l.workspace_id AND j.project_id=l.project_id
      WHERE ${where} AND e.entry_date < ?`, [...base, from]))?.amount);
  const activityRows = await db.all(`SELECT e.entry_date, e.memo, e.source_kind, e.source_id, SUM(l.debit_cents-l.credit_cents) AS amount
      FROM books_journal_lines l
      JOIN books_journal e ON e.id=l.journal_id AND e.workspace_id=l.workspace_id AND e.project_id=l.project_id
      JOIN books_accounts a ON a.id=l.account_id AND a.workspace_id=l.workspace_id AND a.project_id=l.project_id
      LEFT JOIN field_jobs j ON j.id=l.job_id AND j.workspace_id=l.workspace_id AND j.project_id=l.project_id
      WHERE ${where} AND e.entry_date BETWEEN ? AND ? GROUP BY e.id, e.entry_date, e.memo, e.source_kind, e.source_id ORDER BY e.entry_date, e.id`, [...base, from, to]);
  const rows = [];
  if (opening !== 0n) rows.push({ date: from, description: kind === 'open_item' ? 'Balance forward' : 'Opening balance', reference: '', amount_cents: opening.toString() });
  if (kind === 'open_item') {
    for (const r of activityRows) rows.push({ date: dateOf(r.entry_date), description: r.memo || `${r.source_kind} #${r.source_id}`, reference: `${r.source_kind} #${r.source_id}`, amount_cents: String(r.amount) });
  } else {
    const current = activityRows.reduce((sum, r) => sum + big(r.amount), 0n);
    if (current !== 0n) rows.push({ date: to, description: 'Activity this period', reference: '', amount_cents: current.toString() });
  }
  const ending = opening + activityRows.reduce((sum, r) => sum + big(r.amount), 0n);
  return { contact: { id: Number(contact.id), name: contact.name, email: contact.email || '', phone: contact.phone || '', company: contact.company || '' }, kind, from, to, opening_cents: opening.toString(), balance_cents: ending.toString(), rows };
}
export async function statementContacts(scope) {
  return q(`SELECT c.id, c.name, c.email, COALESCE(SUM(CASE WHEN a.id IS NOT NULL THEN l.debit_cents-l.credit_cents ELSE 0 END),0) AS balance_cents
    FROM crm_contacts c LEFT JOIN books_journal_lines l ON l.workspace_id=c.workspace_id AND l.project_id=c.project_id AND l.basis IN ('accrual','both')
    LEFT JOIN field_jobs j ON j.id=l.job_id AND j.workspace_id=l.workspace_id AND j.project_id=l.project_id
    LEFT JOIN books_accounts a ON a.id=l.account_id AND a.workspace_id=l.workspace_id AND a.project_id=l.project_id AND a.detail_type='accounts_receivable'
    WHERE c.workspace_id=? AND c.project_id=? AND c.archived_at IS NULL AND (l.id IS NULL OR COALESCE(l.contact_id,j.contact_id)=c.id)
    GROUP BY c.id,c.name,c.email ORDER BY c.name,c.id LIMIT 500`, W(scope));
}
export async function createStatements(scope, input) {
  const kind = ['open_item', 'balance_fwd'].includes(String(last(input.kind))) ? String(last(input.kind)) : fail(400, 'Choose itemized or balance forward');
  const from = dateIn(input.from_on, 'Start date'); const to = dateIn(input.to_on, 'End date');
  if (from > to) fail(400, 'The start date is after the end date');
  const all = String(last(input.all_open || '')) === '1';
  const ids = all ? null : [].concat(input.contact_id || []).map((x) => idOf(x, 'Customer'));
  return txRetry(async (db) => {
    const contacts = ids ? [...new Set(ids)] : (await db.all(`SELECT id FROM crm_contacts WHERE workspace_id=? AND project_id=? AND archived_at IS NULL ORDER BY id LIMIT 500`, W(scope))).map((r) => Number(r.id));
    if (!contacts.length) fail(404, 'No customers were selected');
    const made = [];
    for (const contactId of contacts) {
      const data = await statementSnapshot(db, scope, contactId, kind, from, to);
      if (all && big(data.balance_cents) <= 0n) continue;
      const r = await db.run(`INSERT INTO books_statements (workspace_id, project_id, contact_id, kind, from_on, to_on, balance_cents, statement_data, created_by)
        VALUES (?,?,?,?,?,?,?,?,?)`, [...W(scope), contactId, kind, from, to, data.balance_cents, JSON.stringify(data), scope.userId ?? null]);
      await activity(db, scope, 'books.statement.created', Number(r.insertId), `${data.contact.name}; ${from} to ${to}; ${ledger.cents(data.balance_cents)}`);
      made.push(Number(r.insertId));
    }
    if (!made.length) fail(409, 'No customers had an open balance through the statement end date');
    return { ids: made, count: made.length };
  });
}
export async function listStatements(scope) {
  return q(`SELECT s.id,s.contact_id,s.kind,s.from_on,s.to_on,s.balance_cents,s.created_at,c.name AS contact_name
    FROM books_statements s JOIN crm_contacts c ON c.id=s.contact_id AND c.workspace_id=s.workspace_id AND c.project_id=s.project_id
    WHERE s.workspace_id=? AND s.project_id=? ORDER BY s.id DESC LIMIT 200`, W(scope));
}
export async function statementPdf(scope, statementId) {
  const id = idOf(statementId, 'Statement');
  const row = await one(`SELECT statement_data FROM books_statements WHERE id=? AND workspace_id=? AND project_id=?`, [id, ...W(scope)]);
  if (!row) fail(404, 'Statement not found');
  let data;
  try { data = JSON.parse(row.statement_data); } catch { fail(500, 'Saved statement snapshot could not be read'); }
  const ctx = await newDoc({ title: `Customer statement - ${data.contact.name} - ${data.from} to ${data.to}`, at: `${data.to}T00:00:00Z` });
  const f = new Flow(ctx, `${data.contact.name}  ·  Statement ${data.from} to ${data.to}`);
  f.h1('Customer statement'); f.text(data.contact.name, { font: ctx.bold });
  f.muted([data.contact.company, data.contact.email, data.contact.phone].filter(Boolean).join('  ·  '));
  f.muted(`Period ${data.from} to ${data.to}  ·  ${data.kind === 'open_item' ? 'Itemized activity' : 'Balance forward'}`); f.rule();
  f.table([{ label: 'Date', w: 0.15 }, { label: 'Description', w: 0.5 }, { label: 'Reference', w: 0.18 }, { label: 'Amount', w: 0.17, align: 'right' }], data.rows.map((r) => [r.date, r.description, r.reference, `$${charts.dollars(r.amount_cents)}`]));
  f.space(); f.table([{ label: 'Balance due', w: 0.75 }, { label: 'Amount', w: 0.25, align: 'right' }], [['Balance through ' + data.to, `$${charts.dollars(data.balance_cents)}`]]);
  f.muted('Prepared from the RankHub Books accounts receivable ledger. This statement was not sent to the customer.'); f.finish();
  return { filename: `Statement-${data.contact.name.replace(/[^a-z0-9]+/gi, '-')}-${data.from}-to-${data.to}.pdf`, bytes: await ctx.doc.save({ useObjectStreams: false }) };
}

// ---- Marketing spend and ROI ----
function monthInput(v, label) {
  const s = String(last(v) || '').trim();
  if (!MONTH.test(s)) fail(400, `${label} looks like 2026-03`);
  return s;
}
export async function saveMarketingSpend(scope, input) {
  const month = monthInput(input.month, 'Month');
  const channel = str(last(input.channel), { min: 1, max: 80, label: 'Channel' });
  const cents = ledger.centsIn(last(input.spend), 'Spend');
  const note = str(last(input.note) || '', { max: 255, label: 'Note' });
  return txRetry(async (db) => {
    await db.run(`INSERT INTO books_marketing_spend (workspace_id, project_id, month, channel, spend_cents, note, created_by, updated_by)
      VALUES (?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE spend_cents=VALUES(spend_cents), note=VALUES(note), updated_by=VALUES(updated_by)`, [...W(scope), month, channel.trim(), cents.toString(), note, scope.userId ?? null, scope.userId ?? null]);
    await activity(db, scope, 'books.marketing.spend.saved', null, `${month} ${channel.trim()} ${ledger.cents(cents)}`);
    return { month, channel: channel.trim() };
  });
}
export async function deleteMarketingSpend(scope, input) {
  const id = idOf(last(input.spend_id), 'Marketing spend');
  return txRetry(async (db) => {
    const row = await db.get('SELECT id, month, channel, spend_cents FROM books_marketing_spend WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, ...W(scope)]);
    if (!row) fail(404, 'Marketing spend entry not found');
    await db.run('DELETE FROM books_marketing_spend WHERE id=? AND workspace_id=? AND project_id=?', [id, ...W(scope)]);
    await activity(db, scope, 'books.marketing.spend.deleted', id, `${row.month} ${row.channel}`);
    return { id };
  });
}
export async function marketingRoi(scope, { from, to, basis = 'accrual' } = {}) {
  if (!MONTH.test(String(from || '')) || !MONTH.test(String(to || '')) || from > to) fail(400, 'Choose a valid month range');
  const b = charts.namedBasis(basis) || await charts.accountingBasis(scope);
  const spendRows = await q(`SELECT id, month, channel, spend_cents, note FROM books_marketing_spend WHERE workspace_id=? AND project_id=? AND month BETWEEN ? AND ? ORDER BY month, channel`, [...W(scope), from, to]);
  const leadRows = await q(`SELECT DATE_FORMAT(j.created_at,'%Y-%m') AS month, LOWER(TRIM(j.lead_source)) AS channel, COUNT(*) AS leads
    FROM field_jobs j WHERE j.workspace_id=? AND j.project_id=? AND j.archived_at IS NULL AND DATE_FORMAT(j.created_at,'%Y-%m') BETWEEN ? AND ? AND TRIM(j.lead_source)<>''
    GROUP BY DATE_FORMAT(j.created_at,'%Y-%m'), LOWER(TRIM(j.lead_source))`, [...W(scope), from, to]);
  const revenueRows = await q(`SELECT DATE_FORMAT(e.entry_date,'%Y-%m') AS month, LOWER(TRIM(j.lead_source)) AS channel,
      SUM(l.credit_cents-l.debit_cents) AS revenue_cents
    FROM books_journal_lines l JOIN books_journal e ON e.id=l.journal_id AND e.workspace_id=l.workspace_id AND e.project_id=l.project_id
    JOIN books_accounts a ON a.id=l.account_id AND a.workspace_id=l.workspace_id AND a.project_id=l.project_id AND a.type='income'
    JOIN field_jobs j ON j.id=l.job_id AND j.workspace_id=l.workspace_id AND j.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? AND l.basis IN (?, 'both') AND e.entry_date BETWEEN ? AND ? AND j.archived_at IS NULL AND TRIM(j.lead_source)<>''
    GROUP BY DATE_FORMAT(e.entry_date,'%Y-%m'), LOWER(TRIM(j.lead_source))`, [...W(scope), b, `${from}-01`, monthLast(to)]);
  const data = new Map();
  const get = (month, key, label = key) => {
    const id = `${month}\0${key}`;
    if (!data.has(id)) data.set(id, { month, channel: label, key, spend_cents: 0n, leads: 0, revenue_cents: 0n, spend_ids: [], notes: [] });
    return data.get(id);
  };
  for (const r of spendRows) { const x = get(r.month, String(r.channel).trim().toLowerCase(), r.channel); x.spend_cents += big(r.spend_cents); x.spend_ids.push(Number(r.id)); if (r.note) x.notes.push(r.note); }
  for (const r of leadRows) get(r.month, r.channel).leads += Number(r.leads);
  for (const r of revenueRows) get(r.month, r.channel).revenue_cents += big(r.revenue_cents);
  const rows = [...data.values()].sort((a,b) => a.month.localeCompare(b.month) || a.key.localeCompare(b.key));
  const byChannel = new Map();
  for (const r of rows) {
    const x = byChannel.get(r.key) || { channel: r.channel, spend_cents: 0n, leads: 0, revenue_cents: 0n, spend_ids: [] };
    x.spend_cents += r.spend_cents; x.leads += r.leads; x.revenue_cents += r.revenue_cents; x.spend_ids.push(...r.spend_ids); byChannel.set(r.key, x);
  }
  const totals = [...byChannel.values()].map((x) => ({ ...x, cost_per_lead_cents: x.leads ? x.spend_cents / BigInt(x.leads) : null, roi_bp: x.spend_cents > 0n ? ((x.revenue_cents - x.spend_cents) * 10000n) / x.spend_cents : null }));
  return { from, to, basis: b, rows, channels: totals.sort((a,b) => a.channel.localeCompare(b.channel)), spend: spendRows, totals: {
    spend_cents: rows.reduce((s,x)=>s+x.spend_cents,0n), leads: rows.reduce((s,x)=>s+x.leads,0), revenue_cents: rows.reduce((s,x)=>s+x.revenue_cents,0n),
  } };
}
