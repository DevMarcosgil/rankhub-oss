// Phase 6.4 — Native Change Packets (spec id 6, §3 Lane B, §8).
//
// Lane A agents build catalog tools end-to-end (define → bundle → gate →
// activation). Lane B is everything else — a change to a native tool, a
// tool page, any repo-built surface. A key can NEVER reach the repo, so
// Lane B work is filed, not built: a change packet on the factory work
// item carrying the spec delta, the patch description, the verification
// plan and the evidence, in a small state machine a repo-capable builder
// later works under the normal merge/deploy gates:
//
//   filed → accepted → built → verified
//   filed / accepted / built → rejected · superseded (terminal)
//
// Packets are project-scoped records in the harness store (migration
// 940); the item they hang on stays in the factory store (6.1's no-fork
// rule) — the packet names it by id, validated in the call's scope, and
// the board read (apps/factory listitems) carries each item's packet
// summary, which is the board wiring.
import { q, one } from '../db.js';
import { resolveFactoryItem } from './gate-bundles.js';

const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const fail = (code, message) => Object.assign(new Error(message), { code });

export const PACKET_STATES = ['filed', 'accepted', 'built', 'verified', 'rejected', 'superseded'];
export const PACKET_TRANSITIONS = {
  filed: ['accepted', 'rejected', 'superseded'],
  accepted: ['built', 'rejected', 'superseded'],
  built: ['verified', 'rejected', 'superseded'],
  verified: [], rejected: [], superseded: [],
};
const TERMINAL = new Set(['verified', 'rejected', 'superseded']);

const packetOut = (r) => (r ? {
  id: Number(r.id), workspace_id: Number(r.workspace_id), project_id: Number(r.project_id),
  item_id: Number(r.item_id), spec_id: r.spec_id == null ? null : Number(r.spec_id),
  spec_delta: r.spec_delta, patch_description: r.patch_description, verification_plan: r.verification_plan,
  evidence: parseJson(r.evidence_json) || [], state: r.state, state_note: r.state_note || null,
  created_by_user_id: r.created_by_user_id ?? null,
  created_by_api_key_id: r.created_by_api_key_id == null ? null : Number(r.created_by_api_key_id),
  via: r.via || null, session_label: r.session_label || null,
  created_at: r.created_at, updated_at: r.updated_at,
} : null);

function normalizeEvidence(evidence) {
  if (evidence == null) return [];
  // The runtime gate JSON-stringifies object-valued `evidence` args in
  // transit (runtime-gate.structuredArgs), so a string here is the same
  // array, encoded — parse it back rather than refusing the filing.
  if (typeof evidence === 'string') {
    try { evidence = JSON.parse(evidence); } catch { evidence = null; }
  }
  if (!Array.isArray(evidence)) throw fail('invalid_args', 'filepacket evidence must be an array of {kind, ref, note} entries (or plain strings)');
  return evidence.slice(0, 20).map((e) => {
    if (typeof e === 'string') return { kind: 'note', ref: null, note: e.slice(0, 1000) };
    if (e && typeof e === 'object') {
      return {
        kind: String(e.kind || 'note').slice(0, 40),
        ref: e.ref != null ? String(e.ref).slice(0, 300) : null,
        note: String(e.note || '').slice(0, 1000),
      };
    }
    throw fail('invalid_args', 'filepacket evidence entries must be strings or {kind, ref, note} objects');
  });
}

const reqText = (value, field, max = 20000) => {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) throw fail('invalid_args', `filepacket needs ${field} — a change packet is the spec delta, the patch description and the verification plan; a packet missing one is not buildable`);
  return s.slice(0, max);
};

export async function filePacket(workspaceId, { projectId, itemId, specId = null, specDelta, patchDescription, verificationPlan, evidence = [], actor = {} } = {}) {
  if (!Number.isInteger(Number(itemId)) || Number(itemId) <= 0) throw fail('invalid_args', 'filepacket needs item_id — the board item the packet answers');
  const delta = reqText(specDelta, 'spec_delta');
  const patch = reqText(patchDescription, 'patch_description');
  const plan = reqText(verificationPlan, 'verification_plan');
  const ev = normalizeEvidence(evidence);
  // The item must resolve in THIS project scope — a packet filed against
  // another project's item (or a phantom id) is a 404, never a leak.
  const item = await resolveFactoryItem({ workspaceId, projectId }, itemId);
  if (!item) throw fail('not_found', `no factory work item #${itemId} in this project — a change packet files on a real board item`);
  const r = await q(`INSERT INTO harness_change_packets (workspace_id, project_id, item_id, spec_id, spec_delta, patch_description, verification_plan, evidence_json, state, created_by_user_id, created_by_api_key_id, via, session_label)
    VALUES (?,?,?,?,?,?,?,?, 'filed', ?,?,?,?)`,
    [Number(workspaceId), Number(projectId), Number(item.id), specId == null ? null : Number(specId) || null,
     delta, patch, plan, JSON.stringify(ev),
     actor.user_id ?? null, actor.api_key_id ?? null,
     actor.via === 'mcp' || actor.via === 'rest' ? actor.via : null,
     actor.session_label ? String(actor.session_label).slice(0, 120) : null]);
  const packet = packetOut(await one('SELECT * FROM harness_change_packets WHERE workspace_id = ? AND id = ?', [Number(workspaceId), Number(r.insertId)]));
  return { packet, item };
}

export async function getPacket(workspaceId, id) {
  if (!id) return null;
  return packetOut(await one('SELECT * FROM harness_change_packets WHERE workspace_id = ? AND id = ?', [Number(workspaceId), Number(id)]));
}

export async function listPackets(workspaceId, { projectId = null, itemId = null, state = null, limit = 100 } = {}) {
  const args = [Number(workspaceId)]; let where = 'workspace_id = ?';
  if (projectId != null) { where += ' AND project_id = ?'; args.push(Number(projectId)); }
  if (itemId != null) { where += ' AND item_id = ?'; args.push(Number(itemId)); }
  if (state) { where += ' AND state = ?'; args.push(String(state)); }
  const rows = await q(`SELECT * FROM harness_change_packets WHERE ${where} ORDER BY id DESC LIMIT ?`, [...args, Math.min(200, Math.max(1, Number(limit) || 100))]);
  return rows.map(packetOut);
}

export async function updatePacketState(workspaceId, id, { state, note = null } = {}) {
  const row = await one('SELECT * FROM harness_change_packets WHERE workspace_id = ? AND id = ?', [Number(workspaceId), Number(id)]);
  if (!row) throw fail('not_found', `no change packet #${id} in this workspace`);
  const next = String(state || '').toLowerCase();
  if (!PACKET_STATES.includes(next)) throw fail('invalid_args', `updatepacket needs a state of: ${PACKET_STATES.join(', ')}`);
  const legal = PACKET_TRANSITIONS[row.state] || [];
  if (!legal.includes(next)) {
    throw fail('invalid_packet_transition', `packet #${row.id} is '${row.state}'; it can move to: ${legal.length ? legal.join(', ') : 'nothing — the state is terminal'}`);
  }
  await q('UPDATE harness_change_packets SET state = ?, state_note = ? WHERE workspace_id = ? AND id = ?',
    [next, note ? String(note).slice(0, 500) : row.state_note, Number(workspaceId), Number(row.id)]);
  const packet = await getPacket(workspaceId, Number(row.id));
  const item = await resolveFactoryItem({ workspaceId, projectId: Number(row.project_id) }, Number(row.item_id)).catch(() => null);
  return { packet, item };
}

// Board wiring: per-item packet counts for the apps/factory board read.
// `open` counts packets still in flight (not in a terminal state).
export async function packetSummariesForItems(workspaceId, projectId, itemIds) {
  const map = new Map();
  const ids = [...new Set((itemIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return map;
  const rows = await q(`SELECT item_id, COUNT(*) AS c, SUM(CASE WHEN state IN ('verified','rejected','superseded') THEN 0 ELSE 1 END) AS open_count
    FROM harness_change_packets WHERE workspace_id = ? AND project_id = ? AND item_id IN (${ids.map(() => '?').join(',')}) GROUP BY item_id`,
    [Number(workspaceId), Number(projectId), ...ids]);
  for (const r of rows) map.set(Number(r.item_id), { count: Number(r.c), open: Number(r.open_count || 0) });
  return map;
}

export const packetIsTerminal = (state) => TERMINAL.has(state);
