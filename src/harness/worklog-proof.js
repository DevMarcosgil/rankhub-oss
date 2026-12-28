// Portable chain verification shared by the server and the offline reader.
// No database driver, environment, app configuration or private key is loaded here.
import crypto from 'node:crypto';

// Canonical JSON: stable key order so the hash is reproducible by an outsider from the export.
export function canonical(value) {
  if (value == null || typeof value !== 'object') return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map((k) => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}
export const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// The hash covers the entry AS STORED, never the caller's in-memory values. Two storage
// channels provably change values between the write call and the read-back (both reproduced
// against MariaDB on 2026-12-15, the day the live chain failed verification at a paid
// traffic entry): (1) cost_usd is DECIMAL(12,4) — a cost with more precision (DataForSEO
// prices carry 5–6 decimal places) is rounded by the column; (2) integers beyond
// Number.MAX_SAFE_INTEGER inside the JSON payloads come back from the driver as strings
// (a 19-digit task id hashed as a number verifies as a string). writeEntry therefore
// finalises entry_hash from the committed row read back inside the write lock (below);
// entryHashFor itself is the pure recompute over a stored row's fields, used identically
// by the write path, verifyChain, the export bundle and the legacy-anchor recovery.
export function entryHashFor(fields) {
  return sha(canonical({
    workspace_id: Number(fields.workspace_id), project_id: fields.project_id ?? null,
    sequence_no: Number(fields.sequence_no), tool: fields.tool || '',
    actor: parseJson(fields.actor_json) ?? fields.actor_json ?? null,
    request: parseJson(fields.request_json) ?? fields.request_json ?? null,
    response: parseJson(fields.response_json) ?? fields.response_json ?? null,
    approver: parseJson(fields.approver_json) ?? fields.approver_json ?? null,
    result_state: parseJson(fields.result_state_json) ?? fields.result_state_json ?? null,
    state: fields.state || 'read', summary: fields.summary || '',
    role_id: fields.role_id ?? null, cost_usd: Number(fields.cost_usd || 0),
    verified: parseJson(fields.verified_json) ?? fields.verified_json ?? null,
    prev_hash: fields.prev_hash || '',
  }));
}

// Legacy anchors. Entries written before the 2026-12-15 chain fix were hashed over the
// caller's in-memory values, and the two storage channels above changed some of them in
// transit (a rounded cost, a big integer returned as a string) — those stored hashes can
// never be recomputed from the stored row alone. An anchor is a later chain entry (tool
// 'harness/chain-anchor', written by anchorLegacyEntries under owner/admin authority) that
// attests, per legacy entry: the recompute digest of the row as stored (so any later
// tampering with the row changes the digest and fails), and — where recoverable — the
// original write-time inputs (the unrounded cost and/or the big-integer repair) with which
// the stored hash recomputes EXACTLY. Verification discloses the mode per legacy entry in
// the bundle: 'anchor-recovered' (stored hash fully recomputed from attested inputs) or
// 'anchor-attested' (content frozen by the anchor digest; the original inputs are lost).
const BIGINT_STRING_RX = /^-?\d{16,}$/;
export function unstringBigInts(value) {
  if (typeof value === 'string') {
    if (BIGINT_STRING_RX.test(value)) { const n = Number(value); if (Number.isInteger(n) && String(n) === value) return n; }
    return value;
  }
  if (Array.isArray(value)) return value.map(unstringBigInts);
  if (value && typeof value === 'object') { const out = {}; for (const [k, v] of Object.entries(value)) out[k] = unstringBigInts(v); return out; }
  return value;
}
export const repairedFields = (row) => ({
  ...row,
  actor_json: unstringBigInts(parseJson(row.actor_json)), request_json: unstringBigInts(parseJson(row.request_json)),
  response_json: unstringBigInts(parseJson(row.response_json)), approver_json: unstringBigInts(parseJson(row.approver_json)),
  result_state_json: unstringBigInts(parseJson(row.result_state_json)), verified_json: unstringBigInts(parseJson(row.verified_json)),
});

export function anchorAttestations(rows) {
  const map = new Map();
  for (const r of rows) {
    if (r.tool !== 'harness/chain-anchor') continue;
    const legacy = parseJson(r.result_state_json)?.legacy;
    if (!legacy || typeof legacy !== 'object') continue;
    for (const [seq, att] of Object.entries(legacy)) {
      if (att && typeof att === 'object') map.set(Number(seq), { ...att, anchor_sequence_no: Number(r.sequence_no) });
    }
  }
  return map;
}

// Verify rows as one chain segment. With no opts this is the full-chain check
// (segment starts at sequence 1 with an empty prev_hash). A caller verifying a
// tail segment — the rows after a signed checkpoint — passes the segment's
// starting prev_hash / sequence and, when it fetched the segment in chunks, a
// precomputed anchors map (anchor rows for tail entries can only live in the
// tail themselves: an anchor attests earlier entries, so the light anchor scan
// over the segment is complete for the segment).
export function verifyWorkRows(rows, { prev: startPrev = '', startSequence = 1, anchors: givenAnchors = null } = {}) {
  const anchors = givenAnchors || anchorAttestations(rows);
  let prev = startPrev; const legacy = [];
  let expectedSequence = startSequence;
  for (const r of rows) {
    if (Number(r.sequence_no) !== expectedSequence++) return {ok:false,at_sequence_no:Number(r.sequence_no),reason:'sequence_gap'};
    if ((r.prev_hash || '') !== prev) return { ok: false, at_sequence_no: Number(r.sequence_no), reason: 'prev_hash_mismatch' };
    if (entryHashFor(r) === r.entry_hash) { prev = r.entry_hash; continue; }
    const att = anchors.get(Number(r.sequence_no));
    let mode = null;
    if (att && att.anchor_sequence_no > Number(r.sequence_no)) {
      const fields = att.bigint_repair ? repairedFields(r) : { ...r };
      if (att.cost_usd_original != null) fields.cost_usd = att.cost_usd_original;
      if (entryHashFor(fields) === r.entry_hash) mode = 'anchor-recovered';
      else if (att.recompute && att.recompute === entryHashFor(r)) mode = 'anchor-attested';
    }
    if (!mode) return { ok: false, at_sequence_no: Number(r.sequence_no), reason: 'entry_hash_mismatch' };
    legacy.push({ sequence_no: Number(r.sequence_no), mode });
    prev = r.entry_hash;
  }
  return { ok: true, entries: rows.length, head_hash: prev, ...(legacy.length ? { legacy } : {}) };
}
