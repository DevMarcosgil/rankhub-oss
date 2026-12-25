// Idempotency keys for API/MCP writes (CEO-operability B4, audit F10/N7).
//
// A retrying agent is the normal failure mode of every agent runtime; without
// a key, a retried create silently duplicates the record (the audit's tasks
// 484/485). The central dispatch (src/api/tools.js) claims the caller's
// request_id here BEFORE the handler runs and completes the claim with the
// stored result afterwards:
//
//   claim   → no live row: the caller executes; complete() stores the result.
//   replay  → a completed row with the same args hash: return the stored
//             result (the dispatch flags it idempotent_replay); nothing runs.
//   conflict→ a live row with a DIFFERENT args hash: 409 request_id_conflict.
//   busy    → a claimed-but-unfinished row younger than the stale window:
//             409 request_in_progress. A claim older than the window with no
//             result is an abandoned crash remnant and is taken over.
//
// Refused/errored results are never stored (abandon): a refusal must not burn
// the key — the corrected retry executes for real. Rows live ≥24h; expired
// rows are pruned opportunistically on lookup. harness/delegate is exempt:
// delegation create has carried its own request_id since Wave 5 and keeps it.

import { createHash } from 'node:crypto';
import { q, one } from '../db.js';

export const IDEMPOTENCY_TTL_MS = 24 * 3600 * 1000;
const STALE_CLAIM_MS = 10 * 60 * 1000;
const MAX_STORED_BYTES = 512 * 1024;

// Canonical JSON (recursive key sort) so the args hash is stable across
// key-order differences between a call and its retry.
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
}

export function argsHashOf(args = {}) {
  const { request_id, brief_receipt, ...rest } = args || {};
  return createHash('sha256').update(canonical(rest)).digest('hex');
}

const rowOf = (workspaceId, toolKey, requestId) => one(
  'SELECT * FROM harness_idempotency_keys WHERE workspace_id = ? AND tool_key = ? AND request_id = ?',
  [Number(workspaceId), String(toolKey), String(requestId)]);

function classify(row, hash, now) {
  if (!row) return { state: 'claimed' };
  if (new Date(row.expires_at).getTime() <= now) return { state: 'expired' };
  if (row.args_hash !== hash) return { state: 'conflict' };
  if (row.result_json) {
    try { return { state: 'replay', status: Number(row.status_code) || 200, body: JSON.parse(row.result_json) }; }
    catch { return { state: 'expired' }; }
  }
  if (now - new Date(row.created_at).getTime() < STALE_CLAIM_MS) return { state: 'in_progress' };
  return { state: 'expired' }; // abandoned claim (crashed between claim and complete)
}

export async function claimIdempotency({ workspaceId, toolKey, requestId, args }) {
  const ws = Number(workspaceId), tool = String(toolKey), rid = String(requestId);
  const hash = argsHashOf(args);
  const now = Date.now();
  let verdict = classify(await rowOf(ws, tool, rid), hash, now);
  if (verdict.state === 'expired') {
    await q('DELETE FROM harness_idempotency_keys WHERE workspace_id = ? AND tool_key = ? AND request_id = ?', [ws, tool, rid]);
    verdict = { state: 'claimed' };
  }
  if (verdict.state !== 'claimed') return verdict;
  try {
    await q(`INSERT INTO harness_idempotency_keys (workspace_id, tool_key, request_id, args_hash, status_code, result_json, expires_at)
      VALUES (?,?,?,?,0,NULL,?)`, [ws, tool, rid, hash, new Date(now + IDEMPOTENCY_TTL_MS).toISOString().slice(0, 23).replace('T', ' ')]);
  } catch (e) {
    if (e?.code !== 'ER_DUP_ENTRY') throw e;
    // Lost a claim race: re-read and classify the winner's row.
    return classify(await rowOf(ws, tool, rid), hash, Date.now());
  }
  // No global prune here: every query on this table stays workspace-scoped
  // (the scope gate), and an expired row is reclaimed above the next time its
  // own key is reused. A periodic cross-workspace sweep, if ever wanted,
  // belongs in a cron with its own review, not in the request path.
  return { state: 'claimed', hash };
}

export async function completeIdempotency({ workspaceId, toolKey, requestId, status, body }) {
  let json = null;
  try { json = JSON.stringify(body ?? null); } catch { json = null; }
  if (!json || Buffer.byteLength(json) > MAX_STORED_BYTES) {
    // A result too large to store cannot be replayed; drop the claim so a
    // retry re-executes instead of answering request_in_progress for 24h.
    await abandonIdempotency({ workspaceId, toolKey, requestId });
    return false;
  }
  await q('UPDATE harness_idempotency_keys SET status_code = ?, result_json = ? WHERE workspace_id = ? AND tool_key = ? AND request_id = ?',
    [Number(status) || 200, json, Number(workspaceId), String(toolKey), String(requestId)]);
  return true;
}

export async function abandonIdempotency({ workspaceId, toolKey, requestId }) {
  await q('DELETE FROM harness_idempotency_keys WHERE workspace_id = ? AND tool_key = ? AND request_id = ? AND result_json IS NULL',
    [Number(workspaceId), String(toolKey), String(requestId)]);
}
