import crypto from 'node:crypto';
import { getPool, one, q } from './db.js';
import { planFor, monthStartUtc } from './plans.js';
import { config } from './config.js';
import { checkAiReservation, isMeteredModel } from './ai/workspace-caps.js';
import { checkEmployeeBudget } from './ai/employee-budget.js';
import { currentContext } from './context.js';

const units = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1000000) throw Object.assign(new Error('Invalid API cost'), { code: 'bad_cost' });
  return Math.round(n * 1000000);
};
const dollars = (n) => n / 1000000;
function globalLimit() {
  const n = Number(process.env.DATA_GLOBAL_DAILY_LIMIT_USD ?? 25);
  return Number.isFinite(n) && n >= 0 ? n : 25;
}
async function first(conn, sql, values = []) { const [rows] = await conn.query(sql, values); return rows[0] || null; }
const fail = (message, code = 'cap_reached') => Object.assign(new Error(message), { code });

// All providers share these locks. READ COMMITTED sees settlements completed while
// another caller was waiting. Never hold a transaction open across an HTTP call.
async function locked(conn, workspaceId) {
  for (const key of ['global', `workspace:${workspaceId}`]) {
    await conn.query('INSERT INTO budget_locks (lock_key) VALUES (?) ON DUPLICATE KEY UPDATE lock_key = VALUES(lock_key)', [key]);
    await first(conn, 'SELECT lock_key FROM budget_locks WHERE lock_key = ? FOR UPDATE', [key]);
  }
}

// The API key behind the current request, if any (app.js puts req.auth in the context as priceAuth). Jobs started
// later run without it, so a key's limit covers the paid calls its own requests make.
function contextApiKeyId() {
  const id = Number(currentContext().priceAuth?.apiKeyId);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export async function reserveSpend({ workspaceId, provider, endpoint, estimateUsd, idempotencyKey = crypto.randomUUID(), dedupeKey, apiKeyId = contextApiKeyId() }) {
  if (!Number.isSafeInteger(Number(workspaceId)) || Number(workspaceId) <= 0) throw fail('A workspace is required for paid calls.', 'workspace_required');
  if (!provider || !endpoint) throw fail('Provider and endpoint are required.', 'bad_request');
  const estimated = units(estimateUsd);
  const id = crypto.randomUUID();
  const key = crypto.createHash('sha256').update(`${workspaceId}:${provider}:${idempotencyKey}`).digest('hex');
  const fingerprint = dedupeKey ? crypto.createHash('sha256').update(String(dedupeKey)).digest('hex') : null;
  const conn = await getPool().getConnection();
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await conn.beginTransaction();
    await locked(conn, workspaceId);
    const duplicate = await first(conn, 'SELECT id, state FROM spend_reservations WHERE idempotency_key = ?', [key]);
    if (duplicate) throw fail(`This provider request was already reserved (${duplicate.state}); reconcile it before retrying.`, 'spend_request_exists');
    if (fingerprint) {
      const unresolved = await first(conn, 'SELECT id FROM spend_reservations WHERE workspace_id = ? AND provider = ? AND dedupe_key = ? AND state IN ("reserved","uncertain") LIMIT 1', [workspaceId, provider, fingerprint]);
      if (unresolved) throw fail('An identical provider request is pending or needs charge reconciliation. It will not be retried automatically.', 'spend_request_exists');
    }
    const workspace = await first(conn, 'SELECT plan FROM workspaces WHERE id = ?', [workspaceId]);
    // Missing legacy workspace IDs receive the smallest allowance, never internal.
    const cap = units(planFor(workspace).dataUsdPerMonth);
    const now = new Date();
    if (config.aiWorkspaceCaps && isMeteredModel(provider, endpoint) && !(provider === 'dataforseo' && estimateUsd === 0)) {
      await checkAiReservation(conn, workspaceId, estimated, now);
    }
    const month = monthStartUtc(now);
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const spent = await first(conn, 'SELECT COALESCE(SUM(cost_usd),0) AS amount FROM usage_ledger WHERE workspace_id = ? AND ts >= ?', [workspaceId, month]);
    const pending = await first(conn, 'SELECT COALESCE(SUM(estimated_usd),0) AS amount FROM spend_reservations WHERE workspace_id = ? AND state IN ("reserved","uncertain") AND created_at >= ?', [workspaceId, month]);
    if (units(spent.amount) + units(pending.amount) + estimated > cap) throw fail(`Monthly data cap reached ($${dollars(cap).toFixed(2)} including pending calls).`);
    const employee = currentContext().employeeReservation;
    if (employee) {
      if (employee.workspaceId !== workspaceId || employee.id) throw fail('Invalid AI reservation scope.', 'workspace_required');
      await checkEmployeeBudget(conn, workspaceId, estimated, now);
    }
    if (apiKeyId) {
      // Per-key monthly limit (migration 440). Settled calls count at their actual charge, pending and uncertain
      // ones at their estimate, the same way the workspace cap counts them.
      const keyRow = await first(conn, 'SELECT max_spend_usd_month FROM api_keys WHERE id = ? AND workspace_id = ?', [apiKeyId, workspaceId]);
      if (keyRow && keyRow.max_spend_usd_month != null) {
        const keyCap = units(keyRow.max_spend_usd_month);
        const keyUsed = await first(conn, 'SELECT COALESCE(SUM(CASE WHEN state = "settled" THEN actual_usd ELSE estimated_usd END),0) AS amount FROM spend_reservations WHERE api_key_id = ? AND state IN ("settled","reserved","uncertain") AND created_at >= ?', [apiKeyId, month]);
        if (units(keyUsed.amount) + estimated > keyCap) throw Object.assign(fail(`This API key's monthly limit is reached ($${dollars(keyCap).toFixed(2)}; $${dollars(units(keyUsed.amount)).toFixed(4)} used this month including pending calls). Raise it in Settings > API keys.`), { capScope: 'api_key' }); // same code as the plan cap, so every tool's cap handling applies
      }
    }
    const globalSpent = await first(conn, 'SELECT COALESCE(SUM(cost_usd),0) AS amount FROM usage_ledger WHERE ts >= ?', [day]);
    const globalPending = await first(conn, 'SELECT COALESCE(SUM(estimated_usd),0) AS amount FROM spend_reservations WHERE state IN ("reserved","uncertain") AND created_at >= ?', [day]);
    if (units(globalSpent.amount) + units(globalPending.amount) + estimated > units(globalLimit())) throw fail('Daily service data budget reached. Try again after the UTC day resets.', 'global_cap_reached');
    await conn.query('INSERT INTO spend_reservations (id, workspace_id, provider, endpoint, idempotency_key, dedupe_key, estimated_usd, created_at, review_after, api_key_id, crm_ai_usage_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [id, workspaceId, String(provider).slice(0,32), String(endpoint).slice(0,191), key, fingerprint, dollars(estimated), now, new Date(now.getTime() + 86400000), apiKeyId, employee ? 0 : null]);
    await conn.commit();
    if (employee) employee.id = id;
    return { id, workspaceId, estimateUsd: dollars(estimated), createdAt: now };
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

export async function settleSpend(id, { actualUsd, sourceCostUsd = actualUsd, sourceFetchedAt = new Date(), note = null } = {}) {
  const actual = dollars(units(actualUsd));
  const sourceCost = dollars(units(sourceCostUsd));
  const conn = await getPool().getConnection();
  try {
    await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
    await conn.beginTransaction();
    const initial = await first(conn, 'SELECT workspace_id FROM spend_reservations WHERE id = ?', [id]);
    if (!initial) throw fail('Spend reservation not found.', 'not_found');
    await locked(conn, initial.workspace_id);
    const row = await first(conn, 'SELECT * FROM spend_reservations WHERE id = ? FOR UPDATE', [id]);
    if (row.state === 'settled') {
      if (units(row.actual_usd) !== units(actual)) throw fail('Settlement conflicts with the recorded amount.', 'settlement_conflict');
      await conn.commit(); return { id, duplicate: true, actualUsd: actual };
    }
    if (row.state === 'released') throw fail('A released reservation cannot be settled.', 'settlement_conflict');
    const [ledger] = await conn.query('INSERT INTO usage_ledger (workspace_id, endpoint, cost_usd, cached, ts) VALUES (?, ?, ?, 0, ?)', [row.workspace_id, row.endpoint, actual, row.created_at]);
    await conn.query('INSERT INTO usage_provenance (ledger_id, reservation_id, provider, source_cost_usd, source_fetched_at) VALUES (?, ?, ?, ?, ?)', [ledger.insertId, id, row.provider, sourceCost, sourceFetchedAt]);
    await conn.query('UPDATE spend_reservations SET state = "settled", actual_usd = ?, note = ? WHERE id = ?', [actual, note?.slice(0,500) || null, id]);
    await conn.commit(); return { id, actualUsd: actual };
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

// Timeouts/connection loss may still incur a provider charge. They retain budget;
// review_after is an operator reminder, never automatic expiry or permission to retry.
export async function markSpendUncertain(id, reason = 'Provider response unavailable; verify its invoice before releasing.') {
  await q('UPDATE spend_reservations SET state = "uncertain", note = ? WHERE id = ? AND state = "reserved"', [String(reason).slice(0,500), id]);
}

export async function releaseSpend(id, { reason } = {}) {
  if (!reason || String(reason).length < 8) throw fail('A reconciliation reason/reference is required.', 'bad_request');
  const result = await q('UPDATE spend_reservations SET state = "released", note = ? WHERE id = ? AND state IN ("reserved","uncertain")', [String(reason).slice(0,500), id]);
  if (!result.affectedRows) {
    const existing = await one('SELECT state FROM spend_reservations WHERE id = ?', [id]);
    if (!existing) throw fail('Spend reservation not found.', 'not_found');
    if (existing.state !== 'released') throw fail('A settled charge cannot be released.', 'settlement_conflict');
    return { id, state: 'released', duplicate: true };
  }
  return { id, state: 'released' };
}

export async function listStaleSpend({ workspaceId, provider = null } = {}) {
  if (!workspaceId) throw fail('A workspace is required.', 'workspace_required');
  const params = [workspaceId];
  let providerClause = '';
  if (provider) { providerClause = ' AND provider = ?'; params.push(String(provider).slice(0, 32)); }
  return q(`SELECT id, provider, endpoint, estimated_usd, state, created_at, review_after FROM spend_reservations WHERE workspace_id = ? AND state IN ("reserved","uncertain")${providerClause} ORDER BY created_at`, params);
}

// Operator reconciliation for holds whose provider call never charged (e.g. a 402
// from an empty balance): releases every open hold for the workspace/provider so the
// identical request can run again. Each release goes through releaseSpend, so the
// reason lands on every row. Settled rows and other providers are never touched.
export async function releaseStaleSpend({ workspaceId, provider = null, reason } = {}) {
  const stale = await listStaleSpend({ workspaceId, provider });
  const released = [];
  for (const row of stale) {
    const r = await releaseSpend(row.id, { reason });
    if (r.state === 'released') released.push(row.id);
  }
  return { found: stale.length, released: released.length, ids: released };
}

export async function recordCachedUsage({ workspaceId, provider, endpoint, sourceCostUsd = 0, sourceFetchedAt, cacheKey }) {
  const conn = await getPool().getConnection();
  try {
    await conn.beginTransaction();
    const [row] = await conn.query('INSERT INTO usage_ledger (workspace_id, endpoint, cost_usd, cached) VALUES (?, ?, 0, 1)', [workspaceId || null, endpoint]);
    await conn.query('INSERT INTO usage_provenance (ledger_id, provider, source_cost_usd, source_fetched_at, cache_key) VALUES (?, ?, ?, ?, ?)', [row.insertId, provider, dollars(units(sourceCostUsd)), sourceFetchedAt || null, cacheKey || null]);
    await conn.commit();
  } catch (e) { await conn.rollback(); throw e; } finally { conn.release(); }
}

export async function spendSummary(workspaceId) {
  const pending = await one('SELECT COALESCE(SUM(estimated_usd),0) AS amount, COUNT(*) AS calls FROM spend_reservations WHERE workspace_id = ? AND state IN ("reserved","uncertain") AND created_at >= ?', [workspaceId, monthStartUtc()]);
  return { pendingUsd: Number(pending.amount), pendingCalls: Number(pending.calls) };
}
