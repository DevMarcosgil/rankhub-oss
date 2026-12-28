// Harness Wave 2 — the AI Work Log (spec §3.4): the append-only employee activity record.
// Every API/MCP call through the central dispatch writes one row while HARNESS_WORKLOG is on:
// actor identity derived from the verified credential (never from model-supplied arguments),
// canonical request/response with secrets redacted before storage, the approver identity, the
// resulting resource state, a per-workspace monotonic sequence number, and a prev_hash/entry_hash
// chain so tampering is detectable. Daily checkpoints sign the chain head with the server harness
// signing key (env HARNESS_SIGNING_KEY, never committed); harness_activity_verify exports the
// entries + checkpoint an outsider needs to recompute the chain and verify the signature without
// trusting any RankHub screen.
//
// verified_json is REQUIRED (agent-telemetry discipline): every entry declares what was verified
// and — always — what was NOT checked. An entry without a not-checked list is rejected at write
// time: unverified is a recorded state, never a silent pass.
//
// Chain fix (2026-12-15): the first live go-live failed verification at a paid traffic entry —
// the hash had been computed over in-memory values that storage changed in transit (DECIMAL
// cost rounding; big integers returned as strings). entry_hash is now finalised from the
// committed row read back inside the write lock, and entries written before the fix are
// covered by signed-in-chain legacy anchors (see anchorLegacyEntries).

import crypto from 'node:crypto';
import { q, one, withAdvisoryLock } from '../db.js';
import { config } from '../config.js';
import { canonical, entryHashFor, parseJson, repairedFields, verifyWorkRows, anchorAttestations } from './worklog-proof.js';
import { anchorCheckpoint, archiveStatus } from './checkpoint-archive.js';
export { canonical, entryHashFor, unstringBigInts } from './worklog-proof.js';

export const worklogEnabled = () => !!config.harness?.worklog;

const SECRET_KEY_RX = /(password|passwd|secret|token|api[_-]?key|authorization|cookie|credential|private[_-]?key)/i;
export function redact(value, depth = 0) {
  if (value == null) return null;
  if (depth > 6) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 80)) out[k] = SECRET_KEY_RX.test(k) ? '[redacted]' : redact(v, depth + 1);
    return out;
  }
  if (typeof value === 'string' && value.length > 2000) return value.slice(0, 2000) + '…[truncated]';
  return value;
}

// cost_usd storage precision (DECIMAL(12,4)): the cost is normalised to it before insert,
// so the value the meter reported and the value the chain covers are the stored one.
export const storageCost = (x) => Number(Number(x || 0).toFixed(4));
// JSON payloads are stored as their canonical text, so the stored bytes are exactly the
// hashed representation's source; parsing them back is value-exact.
const storedJson = (v) => (v == null ? null : canonical(v));

export function validateVerified(verified) {
  if (!verified || typeof verified !== 'object' || !Array.isArray(verified.not_checked)) {
    throw Object.assign(new Error('verified_json with a not_checked list is required: unverified is a recorded state, never a silent pass'), { code: 'verified_required' });
  }
  return { verified: Array.isArray(verified.verified) ? verified.verified.map(String) : [], not_checked: verified.not_checked.map(String) };
}

// Append one entry. Serialised per workspace by a MySQL advisory lock, so the hash chain
// never forks under concurrent dispatch. The entry_hash is FINALISED inside the lock from
// the row read back after insert (see entryHashFor's note: the hash covers the entry as
// stored, and two storage channels change values in transit). The placeholder written by
// the INSERT never escapes the lock — no other writer can chain onto it, and after the
// write returns, entry_hash never changes again.
export async function writeEntry(input) {
  const verified = validateVerified(input.verified);
  const workspaceId = Number(input.workspaceId);
  const lock = await withAdvisoryLock(`harness-worklog-write-${workspaceId}`, async (conn) => {
    await conn.beginTransaction();
    try {
      const cq = async (sql, params = []) => { const [rows] = await conn.query(sql, params); return rows; };
      const head = (await cq('SELECT sequence_no, entry_hash FROM harness_work_log WHERE workspace_id = ? ORDER BY sequence_no DESC LIMIT 1', [workspaceId]))[0] || null;
      const sequence_no = Number(head?.sequence_no || 0) + 1;
      const prev_hash = head?.entry_hash || '';
      const fields = {
        workspace_id: workspaceId, project_id: input.projectId ?? null, sequence_no,
        tool: String(input.tool || '').slice(0, 120),
        actor_json: redact(input.actor || {}), request_json: redact(input.request ?? null),
        response_json: redact(input.response ?? null), approver_json: redact(input.approver ?? null),
        result_state_json: redact(input.resultState ?? null), state: input.state || 'read',
        summary: String(input.summary || '').slice(0, 500), role_id: input.roleId ? String(input.roleId).slice(0, 80) : null,
        cost_usd: storageCost(input.costUsd), verified_json: verified, prev_hash,
      };
      const r = await cq(`INSERT INTO harness_work_log (workspace_id, project_id, sequence_no, tool, actor_json, request_json, response_json, approver_json, result_state_json, state, summary, role_id, cost_usd, token_count, call_count, verified_json, session_label, constitution_version, profile_name, prev_hash, entry_hash)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [fields.workspace_id, fields.project_id, sequence_no, fields.tool, storedJson(fields.actor_json), storedJson(fields.request_json), storedJson(fields.response_json),
         storedJson(fields.approver_json), storedJson(fields.result_state_json),
         fields.state, fields.summary, fields.role_id, fields.cost_usd, input.tokenCount ?? null, Number(input.callCount ?? 1),
         storedJson(verified), input.sessionLabel ? String(input.sessionLabel).slice(0, 120) : null,
         input.constitutionVersion ?? null, input.profileName ? String(input.profileName).slice(0, 40) : null, prev_hash, '']);
      const id = Number(r.insertId);
      const back = (await cq('SELECT * FROM harness_work_log WHERE workspace_id = ? AND id = ?', [workspaceId, id]))[0];
      const entry_hash = entryHashFor(back);
      await cq('UPDATE harness_work_log SET entry_hash = ? WHERE workspace_id = ? AND id = ?', [entry_hash, workspaceId, id]);
      await conn.commit();
      return { id, sequence_no, entry_hash, prev_hash };
    } catch (error) {
      await conn.rollback();
      throw error;
    }
  });
  if (!lock.acquired) throw new Error('work log write lock not acquired');
  return lock.value;
}

const rowOut = (r) => ({ ...r, id: Number(r.id), sequence_no: Number(r.sequence_no), cost_usd: Number(r.cost_usd || 0),
  actor: parseJson(r.actor_json), request: parseJson(r.request_json), response: parseJson(r.response_json),
  approver: parseJson(r.approver_json), result_state: parseJson(r.result_state_json), verified: parseJson(r.verified_json),
  actor_json: undefined, request_json: undefined, response_json: undefined, approver_json: undefined, result_state_json: undefined, verified_json: undefined });

export async function listEntries(workspaceId, { projectId = null, limit = 50, state = null } = {}) {
  const args = [Number(workspaceId)]; let where = 'workspace_id = ?';
  if (projectId != null) { where += ' AND project_id = ?'; args.push(Number(projectId)); }
  if (state) { where += ' AND state = ?'; args.push(String(state)); }
  const rows = await q(`SELECT * FROM harness_work_log WHERE ${where} ORDER BY sequence_no DESC LIMIT ?`, [...args, Math.min(200, Math.max(1, Number(limit) || 50))]);
  return rows.map(rowOut);
}

// Brief feed (§3.1): at most 5 high-signal entries — writes, spend, refusals, queued, reversals first.
export async function sinceLastHere(workspaceId, projectId, limit = 5) {
  const rows = await q(`SELECT * FROM harness_work_log WHERE workspace_id = ? AND project_id = ?
    ORDER BY (state IN ('refused','queued')) DESC, (state IN ('written','spent','sent')) DESC, sequence_no DESC LIMIT ?`,
    [Number(workspaceId), Number(projectId), Math.max(1, Number(limit) || 5)]);
  return rows.map(rowOut).map(({ request, response, ...rest }) => rest);
}

export async function searchEntries(workspaceId, { projectId = null, query = '', limit = 25 } = {}) {
  const term = String(query || '').trim(); if (!term) return [];
  const args = [Number(workspaceId), term]; let where = 'workspace_id = ? AND MATCH(summary) AGAINST (? IN NATURAL LANGUAGE MODE)';
  if (projectId != null) { where += ' AND project_id = ?'; args.push(Number(projectId)); }
  const rows = await q(`SELECT * FROM harness_work_log WHERE ${where} ORDER BY sequence_no DESC LIMIT ?`, [...args, Math.min(100, Number(limit) || 25)]).catch(() => []);
  return rows.map(rowOut);
}

// Per-role rollup (Paperclip amendment): entries, cost, last activity grouped by role_id;
// unroled entries are grouped honestly as "no role", never silently dropped.
export async function roleRollup(workspaceId, monthStart) {
  const rows = await q(`SELECT role_id, COUNT(*) AS entries, COALESCE(SUM(cost_usd),0) AS cost_usd, MAX(created_at) AS last_activity
    FROM harness_work_log WHERE workspace_id = ? AND created_at >= ? GROUP BY role_id ORDER BY cost_usd DESC`, [Number(workspaceId), monthStart]);
  return rows.map((r) => ({ role_id: r.role_id ?? null, role_label: r.role_id || 'no role', entries: Number(r.entries), cost_usd: Number(r.cost_usd || 0), last_activity: r.last_activity }));
}

// Meter split (V132/V138): the usage ledger (src/budgets.js) carries workspace +
// endpoint + cost only — no key/seat attribution. The work log's actor DOES name
// the key, with one wrinkle the rollup has to respect: actor.api_key_id is
// redacted at write time by the log's own secret screen (SECRET_KEY_RX matches
// "api_key"), so the surviving attribution is actor.key_id — the field the
// central dispatch stamps alongside it when HARNESS_KEYS is on (src/api/tools.js).
// The split is therefore a read-side rollup over the log itself: per key, per
// role, and agent (api-key/delegated actors) vs human (session actors) spend.
// No new writer, no migration; figures are the log's own, so a surface quoting
// them can name their source.
export async function meterRollup(workspaceId, { projectId = null, since = null } = {}) {
  const args = [Number(workspaceId)]; let where = 'workspace_id = ?';
  if (projectId != null) { where += ' AND project_id = ?'; args.push(Number(projectId)); }
  if (since) { where += ' AND created_at >= ?'; args.push(since); }
  const keyRows = await q(`SELECT CAST(kid_text AS UNSIGNED) AS key_id,
      COUNT(*) AS entries, COALESCE(SUM(cost_usd),0) AS cost_usd, COALESCE(SUM(token_count),0) AS token_count,
      COALESCE(SUM(call_count),0) AS call_count, MAX(created_at) AS last_activity
    FROM (SELECT cost_usd, token_count, call_count, created_at,
      COALESCE(JSON_UNQUOTE(JSON_EXTRACT(actor_json, '$.key_id')), JSON_UNQUOTE(JSON_EXTRACT(actor_json, '$.api_key_id'))) AS kid_text
      FROM harness_work_log WHERE ${where}) attributed
    WHERE kid_text REGEXP '^[0-9]+$'
    GROUP BY key_id ORDER BY cost_usd DESC`, args);
  const roleRows = await q(`SELECT role_id, COUNT(*) AS entries, COALESCE(SUM(cost_usd),0) AS cost_usd,
      COALESCE(SUM(token_count),0) AS token_count, MAX(created_at) AS last_activity
    FROM harness_work_log WHERE ${where} GROUP BY role_id ORDER BY cost_usd DESC`, args);
  const kindRows = await q(`SELECT COALESCE(JSON_UNQUOTE(JSON_EXTRACT(actor_json, '$.kind')), 'unknown') AS actor_kind,
      COUNT(*) AS entries, COALESCE(SUM(cost_usd),0) AS cost_usd, COALESCE(SUM(token_count),0) AS token_count
    FROM harness_work_log WHERE ${where} GROUP BY actor_kind`, args);
  const num = (v) => Number(v || 0);
  const by_key = keyRows.map((r) => ({ key_id: r.key_id == null ? null : Number(r.key_id), entries: num(r.entries), cost_usd: num(r.cost_usd), token_count: num(r.token_count), call_count: num(r.call_count), last_activity: r.last_activity }));
  const by_role = roleRows.map((r) => ({ role_id: r.role_id ?? null, role_label: r.role_id || 'no role', entries: num(r.entries), cost_usd: num(r.cost_usd), token_count: num(r.token_count), last_activity: r.last_activity }));
  let agent = 0, human = 0, total = 0, tokens = 0;
  for (const r of kindRows) {
    total += num(r.cost_usd); tokens += num(r.token_count);
    if (r.actor_kind === 'session') human += num(r.cost_usd); else agent += num(r.cost_usd);
  }
  return {
    by_key, by_role,
    by_actor_kind: kindRows.map((r) => ({ actor_kind: r.actor_kind, entries: num(r.entries), cost_usd: num(r.cost_usd), token_count: num(r.token_count) })),
    totals: { cost_usd: Number(total.toFixed(4)), agent_cost_usd: Number(agent.toFixed(4)), human_cost_usd: Number(human.toFixed(4)), token_count: tokens },
    source: 'harness_work_log (read-side rollup; usage_ledger carries no key/seat attribution)',
  };
}

// Try to recover a failing row's original write-time inputs. Every candidate is
// authenticated by the stored hash itself — a repair counts only if it recomputes it.
function recoverRepair(row) {
  const stored = Number(row.cost_usd || 0);
  const costCandidates = [null];
  for (const dp of [5, 6, 7]) {
    const scale = 10 ** dp;
    const lo = Math.ceil((stored - 0.00005) * scale - 1e-9);
    const hi = Math.floor((stored + 0.00005) * scale - 1e-6);
    for (let k = Math.max(0, lo); k <= hi; k++) { const c = k / scale; if (c !== stored) costCandidates.push(c); }
  }
  const repaired = repairedFields(row);
  for (const big of [false, true]) {
    for (const c of costCandidates) {
      if (!big && c === null) continue; // the plain recompute already failed before recovery is called
      const fields = big ? { ...repaired } : { ...row };
      if (c !== null) fields.cost_usd = c;
      if (entryHashFor(fields) === row.entry_hash) return { cost_usd_original: c, bigint_repair: big };
    }
  }
  return null;
}

function localProof(rows, checkpoint) {
  const result = verifyWorkRows(rows);
  if (!result.ok) return result;
  if (checkpoint) {
    const {signature, ...payload} = checkpoint;
    const n = payload.head_sequence_no;
    if (payload.entry_count !== n || (n === 0 ? '' : rows[n-1]?.entry_hash) !== payload.head_hash ||
        !verifyCheckpointSignature(payload,signature)) return {ok:false,at_sequence_no:n,reason:'checkpoint_mismatch'};
  }
  return result;
}

async function proofFor(bundle) {
  const external = process.env.HARNESS_ANCHOR === '1';
  const result = localProof(bundle.entries,config.harness.runtime || external ? bundle.checkpoint : null);
  if (!external) return result;
  if (!result.ok) return {...result,external:{state:'failed',code:'invalid_local_history'}};
  const status = await archiveStatus(bundle);
  return status.state === 'failed'
    ? {...result,ok:false,reason:'external_checkpoint_mismatch',external:status}
    : {...result,external:status};
}

export async function verifyChain(workspaceId) {
  return proofFor(await readExport(workspaceId));
}

// Checkpoint-anchored chain status for the Harness tab header (2026-12-27 fix).
// verifyChain recomputes the SHA-256 chain over EVERY work-log row on every
// call; at 359k rows that render took 21–23 s and the memory spike got the web
// process hard-killed mid-render (the /harness 503 of 2026-12-27). The daily
// checkpoint already signs the chain head, so the header only needs: the
// checkpoint's HMAC verified, its head bound to the stored head row, and the
// tail after the checkpoint re-verified — fetched in bounded keyset chunks.
// Anything that cannot be authenticated (no checkpoint, an unsigned
// checkpoint, or no signing key in this process to check it with) falls back
// to the full verifyChain: the shortcut is never taken on an unchecked
// anchor. Full-chain proof itself stays in exportBundle / verifyChain.
const CHAIN_STATUS_CHUNK = 5000;
export async function verifyChainStatus(workspaceId) {
  const ws = Number(workspaceId);
  const fullFallback = async () => {
    const r = await verifyChain(ws);
    return { ...r, verified_from: 0, verified_entries: r.entries ?? null };
  };
  const cp = await latestCheckpoint(ws);
  if (!cp) return fullFallback();
  const payload = { workspace_id: cp.workspace_id, checkpoint_date: cp.checkpoint_date, head_sequence_no: cp.head_sequence_no, head_hash: cp.head_hash, entry_count: cp.entry_count };
  if (!cp.signature) return fullFallback();
  if (!signCheckpointPayload(payload)) return fullFallback();
  if (!verifyCheckpointSignature(payload, cp.signature)) {
    return { ok: false, entries: null, at_sequence_no: cp.head_sequence_no, reason: 'checkpoint_signature_invalid', verified_from: cp.head_sequence_no, verified_entries: 0 };
  }
  const headSeq = cp.head_sequence_no;
  if (headSeq > 0) {
    const head = await one('SELECT entry_hash FROM harness_work_log WHERE workspace_id = ? AND sequence_no = ?', [ws, headSeq]);
    const counted = await one('SELECT COUNT(*) AS c FROM harness_work_log WHERE workspace_id = ? AND sequence_no <= ?', [ws, headSeq]);
    if (!head || head.entry_hash !== cp.head_hash || Number(counted?.c || 0) !== cp.entry_count || cp.entry_count !== headSeq) {
      return { ok: false, entries: null, at_sequence_no: headSeq, reason: 'checkpoint_mismatch', verified_from: headSeq, verified_entries: 0 };
    }
  } else if (cp.entry_count !== 0 || cp.head_hash !== '') {
    return { ok: false, entries: null, at_sequence_no: 0, reason: 'checkpoint_mismatch', verified_from: 0, verified_entries: 0 };
  }
  // Anchors attesting tail entries can only sit in the tail (an anchor is
  // written after the entries it attests), so this light scan is complete.
  const anchorRows = await q(`SELECT sequence_no, tool, result_state_json FROM harness_work_log
    WHERE workspace_id = ? AND sequence_no > ? AND tool = 'harness/chain-anchor' ORDER BY sequence_no ASC`, [ws, headSeq]);
  const anchors = anchorAttestations(anchorRows);
  let prev = cp.head_hash; let expected = headSeq + 1; let verified = 0; const legacy = [];
  for (;;) {
    const rows = await q('SELECT * FROM harness_work_log WHERE workspace_id = ? AND sequence_no >= ? ORDER BY sequence_no ASC LIMIT ?', [ws, expected, CHAIN_STATUS_CHUNK]);
    if (!rows.length) break;
    const r = verifyWorkRows(rows, { prev, startSequence: expected, anchors });
    if (!r.ok) return { ok: false, entries: null, at_sequence_no: r.at_sequence_no, reason: r.reason, verified_from: headSeq, verified_entries: verified };
    verified += rows.length; prev = r.head_hash; expected += rows.length;
    if (r.legacy) legacy.push(...r.legacy);
    if (rows.length < CHAIN_STATUS_CHUNK) break;
  }
  return { ok: true, entries: headSeq + verified, at_sequence_no: null, reason: null, head_hash: prev,
    verified_from: headSeq, verified_entries: verified, ...(legacy.length ? { legacy } : {}) };
}

// Append an anchor entry attesting every currently-failing entry in the workspace chain.
// Owner/admin authority is enforced by the calling tool; this function is the mechanism.
// Idempotent: a chain that already verifies gets no anchor.
export async function anchorLegacyEntries(workspaceId, { actor = {} } = {}) {
  const ws = Number(workspaceId);
  if ((await verifyChain(ws)).ok) return { anchored: 0, already_verified: true, anchor_sequence_no: null, recovered: {}, attested: [] };
  const rows = await q('SELECT * FROM harness_work_log WHERE workspace_id = ? ORDER BY sequence_no ASC', [ws]);
  const failing = rows.filter((r) => entryHashFor(r) !== r.entry_hash);
  if (!failing.length) return { anchored: 0, already_verified: false, anchor_sequence_no: null, recovered: {}, attested: [], reason: 'chain failure is not an entry-hash failure (e.g. a linkage break) — not anchorable' };
  const legacy = {}; const recovered = {}; const attested = [];
  for (const r of failing) {
    const repair = recoverRepair(r);
    legacy[Number(r.sequence_no)] = { recompute: entryHashFor(r), cost_usd_original: repair?.cost_usd_original ?? null, bigint_repair: !!repair?.bigint_repair };
    if (repair) recovered[Number(r.sequence_no)] = repair.cost_usd_original; else attested.push(Number(r.sequence_no));
  }
  const entry = await writeEntry({
    workspaceId: ws, projectId: null, tool: 'harness/chain-anchor', actor,
    request: { action: 'anchor-legacy', entries: failing.map((r) => Number(r.sequence_no)) },
    response: { anchored: failing.length },
    approver: { kind: 'owner', note: 'Legacy chain anchor: pre-fix entries hashed over in-memory values (DECIMAL cost rounding / big-integer stringification), fixed 2026-12-15' },
    resultState: { state: 'written', legacy }, state: 'written',
    summary: `Chain anchor: ${failing.length} pre-fix ${failing.length === 1 ? 'entry' : 'entries'} attested (hash computed over in-memory values before the 2026-12-15 storage-round-trip fix)`,
    verified: { verified: ['chain linkage intact', 'stored-content digests recorded for every attested entry', ...(Object.keys(recovered).length ? ['original cost recovered for the entries listed in the anchor'] : [])], not_checked: ['pre-rounding inputs of entries without a recovered value are not recomputable'] },
  });
  return { anchored: failing.length, anchor_sequence_no: entry.sequence_no, recovered, attested };
}

const signingKey = () => process.env.HARNESS_SIGNING_KEY || '';
export function signCheckpointPayload(payload) {
  const key = signingKey();
  if (!key) return '';
  return crypto.createHmac('sha256', key).update(canonical(payload)).digest('hex');
}
export function verifyCheckpointSignature(payload, signature) {
  const expected = signCheckpointPayload(payload);
  return !!expected && typeof signature === 'string' && /^[a-f0-9]{64}$/.test(signature) && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(String(signature)));
}

export async function createCheckpoint(workspaceId, date = new Date()) {
  const day = date.toISOString().slice(0, 10);
  const head = await one('SELECT sequence_no, entry_hash, (SELECT COUNT(*) FROM harness_work_log WHERE workspace_id = ?) AS c FROM harness_work_log WHERE workspace_id = ? ORDER BY sequence_no DESC LIMIT 1', [Number(workspaceId),Number(workspaceId)]);
  const payload = { workspace_id: Number(workspaceId), checkpoint_date: day, head_sequence_no: Number(head?.sequence_no || 0), head_hash: head?.entry_hash || '', entry_count: Number(head?.c || 0) };
  const signature = signCheckpointPayload(payload);
  if (config.harness.runtime && !signature) throw new Error('Checkpoint signing unavailable');
  await q(`INSERT INTO harness_checkpoints (workspace_id, checkpoint_date, head_sequence_no, head_hash, entry_count, signature) VALUES (?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE workspace_id = VALUES(workspace_id)`,
    [payload.workspace_id, day, payload.head_sequence_no, payload.head_hash, payload.entry_count, signature]);
  const saved = await one('SELECT head_sequence_no, head_hash, entry_count, signature FROM harness_checkpoints WHERE workspace_id=? AND checkpoint_date=?',[payload.workspace_id,day]);
  const pinned = {...payload,head_sequence_no:Number(saved.head_sequence_no),head_hash:saved.head_hash,entry_count:Number(saved.entry_count)};
  return { ...pinned, signature:saved.signature, signed:verifyCheckpointSignature(pinned,saved.signature) };
}

export async function latestCheckpoint(workspaceId) {
  const r = await one('SELECT * FROM harness_checkpoints WHERE workspace_id = ? ORDER BY checkpoint_date DESC LIMIT 1', [Number(workspaceId)]);
  if (!r) return null;
  return { workspace_id: Number(r.workspace_id), checkpoint_date: r.checkpoint_date instanceof Date ? r.checkpoint_date.toISOString().slice(0, 10) : String(r.checkpoint_date).slice(0, 10), head_sequence_no: Number(r.head_sequence_no), head_hash: r.head_hash, entry_count: Number(r.entry_count), signature: r.signature };
}

// Export bundle: everything an outsider needs to recompute the chain and verify the checkpoint
// signature without the ROS UI. Raw canonical fields are included (already secret-redacted at write).
async function readExport(workspaceId) {
  const checkpoint = await latestCheckpoint(workspaceId);
  const rows = await q('SELECT * FROM harness_work_log WHERE workspace_id = ? ORDER BY sequence_no ASC', [Number(workspaceId)]);
  return {
    workspace_id: Number(workspaceId), exported_at: new Date().toISOString(),
    entries: rows.map((r) => ({ workspace_id:Number(workspaceId), sequence_no: Number(r.sequence_no), project_id: r.project_id, tool: r.tool, state: r.state, summary: r.summary,
      role_id: r.role_id, cost_usd: Number(r.cost_usd || 0), actor_json: r.actor_json, request_json: r.request_json, response_json: r.response_json,
      approver_json: r.approver_json, result_state_json: r.result_state_json, verified_json: r.verified_json, prev_hash: r.prev_hash, entry_hash: r.entry_hash, created_at: r.created_at,
      token_count:r.token_count, call_count:r.call_count, constitution_version:r.constitution_version, profile_name:r.profile_name })),
    checkpoint,
    checkpoint_signature_valid: checkpoint ? verifyCheckpointSignature({ workspace_id: checkpoint.workspace_id, checkpoint_date: checkpoint.checkpoint_date, head_sequence_no: checkpoint.head_sequence_no, head_hash: checkpoint.head_hash, entry_count: checkpoint.entry_count }, checkpoint.signature) : null,
  };
}

export async function exportBundle(workspaceId) {
  const bundle = await readExport(workspaceId);
  return {...bundle,chain:await proofFor(bundle)};
}

// Only scheduled workers have the separate signing key. Web servers use the
// public key to check the archive. Never re-sign an invalid local checkpoint.
export async function archiveWorkspaceCheckpoint(workspaceId) {
  const bundle = await readExport(workspaceId);
  if (!bundle.checkpoint_signature_valid || !localProof(bundle.entries,bundle.checkpoint).ok) {
    throw Object.assign(new Error('Invalid local checkpoint'),{code:'invalid_local_checkpoint'});
  }
  return anchorCheckpoint(bundle);
}
