// Harness Stage 8 — the exclusivity ledger (flag HARNESS_MARKET_TXN,
// migration 913). Marcos's Dec 16, 2026 terms carry a scarcity promise:
// at most 3 businesses per trade per area may hold the harness in that
// trade+area. This ledger is where that promise is kept — a durable,
// append-only record of which workspaces hold an entitlement for a
// declared (trade, area) pair, enforced at grant time: a 4th distinct
// workspace is refused with exclusivity_cap_reached, by name, before any
// sale completes.
//
// The pair is the workspace's OWN declaration — the onboarding wizard's
// business step (trade from the fixed kits list + free-text service areas),
// with contractor_setups as the fallback — read from the workspace's own
// rows, never invented and never geocoded. This module records the
// declared pair exactly as declared; what "area" means geographically
// stays the owner's open definition, not a coder's guess.
//
// Tenant posture: a workspace can read its own pair, whether IT holds a
// seat, and how many seats are taken — counts only. Which other workspaces
// hold seats is never exposed through this surface.
// Grants are idempotent per workspace (one business holds one seat per
// pair, however many purchases it makes), and a release marks the row
// released — history is annotated, never deleted (repo discipline).

import { q, one } from '../db.js';

export const EXCLUSIVITY_CAP = 3;
export const EXCLUSIVITY_KIND_MARKET_SALE = 'market_sale';

function fail(code, message, statusCode = 400) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

const clean = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

// The pair, display form + lookup keys. Keys fold case and whitespace so
// "Roofing" / "Richmond,  KY" and "roofing" / "Richmond, KY" are the same
// seat map. An empty side means no pair — the workspace never declared one.
export function normalizePair(trade, area) {
  const t = clean(trade, 120);
  const a = clean(area, 500);
  if (!t || !a) return null;
  return { trade: t, area: a, trade_key: t.toLowerCase(), area_key: a.toLowerCase() };
}

const parseJson = (v, dflt) => { if (v == null) return dflt; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return dflt; } };

// The workspace's declared pair from its own stores: the onboarding
// wizard's business step first (the newest wizard row for the workspace),
// contractor_setups as the fallback. Pool-only — the in-memory backend
// requires an injected resolver (tests, rehearsals).
export async function declaredPairFromStores(workspaceId) {
  const ws = Number(workspaceId);
  const wiz = await one(
    'SELECT steps_json FROM onboarding_wizard WHERE workspace_id = ? ORDER BY id DESC LIMIT 1', [ws]).catch(() => null);
  const biz = parseJson(wiz?.steps_json, {})?.business?.data || {};
  const fromWizard = normalizePair(biz.trade, biz.areas);
  if (fromWizard) return fromWizard;
  const setup = await one(
    'SELECT trade, service_areas FROM contractor_setups WHERE workspace_id = ? ORDER BY project_id ASC LIMIT 1', [ws]).catch(() => null);
  if (setup) return normalizePair(setup.trade, setup.service_areas);
  return null;
}

export function createExclusivityLedger({ pool = null, inMemory = false, resolvePair = null } = {}) {
  if (!pool && !inMemory) {
    const err = new Error('exclusivity_ledger_requires_mysql_pool_or_explicit_in_memory_flag');
    err.code = 'EXCLUSIVITY_LEDGER_POOL_REQUIRED';
    throw err;
  }
  const resolve = resolvePair || (pool ? declaredPairFromStores : null);

  let backend;
  if (inMemory && !pool) {
    let seq = 1;
    const rows = [];
    backend = {
      async activeForPair(pair) { return rows.filter((r) => r.trade_key === pair.trade_key && r.area_key === pair.area_key && r.status === 'active'); },
      async insert(row) { const rec = { ...row, id: seq++ }; rows.push(rec); return rec; },
      async releaseWhere(ws, pair) {
        let n = 0;
        for (const r of rows) {
          if (r.workspace_id === ws && r.trade_key === pair.trade_key && r.area_key === pair.area_key && r.status === 'active') {
            r.status = 'released'; r.released_at = new Date().toISOString(); n += 1;
          }
        }
        return n;
      },
      async listForWorkspace(ws) { return rows.filter((r) => r.workspace_id === ws).sort((a, b) => b.id - a.id); },
    };
  } else {
    const rowOut = (r) => (r ? {
      id: Number(r.id), trade: r.trade, area: r.area, trade_key: r.trade_key, area_key: r.area_key,
      workspace_id: Number(r.workspace_id), kind: r.kind, ref_id: r.ref_id == null ? null : Number(r.ref_id),
      status: r.status, granted_at: r.granted_at, released_at: r.released_at || null,
    } : null);
    backend = {
      async activeForPair(pair) {
        const rows = await q(
          'SELECT * FROM va_market_exclusivity WHERE trade_key = ? AND area_key = ? AND status = \'active\'',
          [pair.trade_key, pair.area_key]);
        return rows.map(rowOut);
      },
      async insert(row) {
        const res = await q(
          `INSERT INTO va_market_exclusivity (trade, area, trade_key, area_key, workspace_id, kind, ref_id, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'active')`,
          [row.trade, row.area, row.trade_key, row.area_key, row.workspace_id, row.kind, row.ref_id]);
        const rows = await q('SELECT * FROM va_market_exclusivity WHERE id = ?', [res.insertId]);
        return rowOut(rows[0]);
      },
      async releaseWhere(ws, pair) {
        const res = await q(
          `UPDATE va_market_exclusivity SET status = 'released', released_at = CURRENT_TIMESTAMP
           WHERE workspace_id = ? AND trade_key = ? AND area_key = ? AND status = 'active'`,
          [ws, pair.trade_key, pair.area_key]);
        return Number(res.affectedRows || 0);
      },
      async listForWorkspace(ws) {
        const rows = await q('SELECT * FROM va_market_exclusivity WHERE workspace_id = ? ORDER BY id DESC', [ws]);
        return rows.map(rowOut);
      },
    };
  }

  async function pairFor(workspaceId) {
    if (!resolve) return null;
    const raw = await resolve(Number(workspaceId));
    if (!raw) return null;
    // A resolver may hand back display values or a normalized pair.
    return raw.trade_key ? raw : normalizePair(raw.trade, raw.area);
  }

  return {
    isInMemory: Boolean(inMemory && !pool),

    // Refuse-by-name gate, run BEFORE a sale completes: the workspace must
    // have declared a pair, and either already hold a seat or find one free.
    async assertCanGrant(workspaceId) {
      const pair = await pairFor(workspaceId);
      if (!pair) {
        throw fail('exclusivity_pair_undeclared',
          'this workspace has not declared its trade and service area (onboarding business step), so no exclusivity seat can be checked or granted', 422);
      }
      const active = await backend.activeForPair(pair);
      const holders = new Set(active.map((r) => r.workspace_id));
      if (holders.has(Number(workspaceId))) return { pair, taken: holders.size, mine: true };
      if (holders.size >= EXCLUSIVITY_CAP) {
        throw fail('exclusivity_cap_reached',
          `the exclusivity cap is reached for ${pair.trade} in ${pair.area}: ${EXCLUSIVITY_CAP} businesses already hold this trade+area`, 409);
      }
      return { pair, taken: holders.size, mine: false };
    },

    async grant({ workspaceId, kind = EXCLUSIVITY_KIND_MARKET_SALE, refId = null } = {}) {
      const check = await this.assertCanGrant(workspaceId);
      if (check.mine) {
        const mine = (await backend.listForWorkspace(Number(workspaceId)))
          .find((r) => r.status === 'active' && r.trade_key === check.pair.trade_key && r.area_key === check.pair.area_key);
        return { granted: false, existing: true, entry: mine || null, taken: check.taken };
      }
      const entry = await backend.insert({
        trade: check.pair.trade, area: check.pair.area,
        trade_key: check.pair.trade_key, area_key: check.pair.area_key,
        workspace_id: Number(workspaceId), kind, ref_id: refId == null ? 0 : Number(refId),
        status: 'active', granted_at: new Date().toISOString(), released_at: null,
      });
      return { granted: true, existing: false, entry, taken: check.taken + 1 };
    },

    // The business leaves the trade+area (a cancelled entitlement): its
    // active seat for its declared pair is released, freeing it for the
    // next business. The row stays, marked released.
    async release({ workspaceId } = {}) {
      const pair = await pairFor(workspaceId);
      if (!pair) return { released: 0 };
      const released = await backend.releaseWhere(Number(workspaceId), pair);
      return { released };
    },

    // Counts only — never the holders' identities.
    async status(workspaceId) {
      const pair = await pairFor(workspaceId);
      if (!pair) return { pair: null, cap: EXCLUSIVITY_CAP, taken: 0, mine: false };
      const active = await backend.activeForPair(pair);
      const holders = new Set(active.map((r) => r.workspace_id));
      return {
        pair: { trade: pair.trade, area: pair.area },
        cap: EXCLUSIVITY_CAP,
        taken: holders.size,
        mine: holders.has(Number(workspaceId)),
      };
    },

    async listOwn(workspaceId) { return backend.listForWorkspace(Number(workspaceId)); },
  };
}
