// Shared browser/server boundary for unfinished RoomPlan captures. Drafts are not
// sketch markups: no closure, joining, alignment, area or quote calculation occurs here.
import { roomFromScan, floorsFromScan } from './field-roomscan.js';
const MAX_WALLS = 256;
const MAX_OPENINGS = 1024;
const MAX_BYTES = 500000;
const numeric = v => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e6;
const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const safeId = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(v);

function surfaceId(v) {
  if (v == null) return undefined;
  if (typeof v === 'string' && v.length <= 256) return v;
  if (Number.isSafeInteger(v)) return String(v);
  throw new Error('A captured surface has an invalid identifier.');
}

function surface(raw) {
  if (!record(raw)) throw new Error('A captured surface is not a valid record.');
  const d = raw.dims ?? raw.dimensions;
  const dims = Array.isArray(d) ? d : record(d) ? [d.x, d.y, d.z] : null;
  const matrix = raw.t ?? raw.transform;
  const t = Array.isArray(matrix) && matrix.length === 4 && matrix.every(c => Array.isArray(c) && c.length === 4) ? matrix.flat() : matrix;
  if (!dims || dims.length !== 3 || !dims.every(numeric) || !Array.isArray(t) || t.length !== 16 || !t.every(numeric)) {
    throw new Error('A captured surface has invalid dimensions or transform data.');
  }
  const id = surfaceId(raw.id ?? raw.identifier);
  const parent = surfaceId(raw.parent ?? raw.parentIdentifier);
  // Preserve all finite measurements, even zero/negative sizes. Finalization is
  // stricter; keeping an incomplete record must not invent replacement dimensions.
  return { ...(id !== undefined ? { id } : {}), ...(parent !== undefined ? { parent } : {}), dims: [...dims], t: [...t] };
}

export function cleanScanDraft(raw) {
  try {
    if (!record(raw) || !safeId(raw.id)) throw new Error('Choose a valid scan draft identifier.');
    if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.trim().length > 120 || /[\u0000-\u001f\u007f]/.test(raw.name)) {
      throw new Error('Name the scan draft using 1 to 120 characters.');
    }
    const input = raw.scan;
    if (!record(input) || !Array.isArray(input.walls) || input.walls.length > MAX_WALLS) throw new Error('A scan draft needs a walls list with at most 256 walls.');
    const units = input.units ?? 'meters'; // Native RoomPlan contract is meters.
    if (typeof units !== 'string' || !units.length || units.length > 16 || /[\u0000-\u001f]/.test(units)) throw new Error('The scan units are invalid.');
    const lists = ['doors', 'windows', 'openings'];
    if (lists.some(k => input[k] != null && !Array.isArray(input[k])) || lists.reduce((sum, k) => sum + (input[k]?.length || 0), 0) > MAX_OPENINGS) {
      throw new Error('A scan draft can contain at most 1024 architectural openings.');
    }
    // Whitelist architecture only. Objects/furniture, thumbnails, arbitrary
    // properties and caller-supplied totals/status never enter saved/exported drafts.
    const scan = { units, walls: input.walls.map(surface) };
    for (const key of lists) scan[key] = (input[key] || []).map(surface);
    const draft = { id: raw.id, name: raw.name.trim(), status: 'incomplete', segment: 'separate', scan };
    if (new TextEncoder().encode(JSON.stringify(draft)).length > MAX_BYTES) throw new Error('This scan draft is too large to save. Download it and keep a smaller separate segment.');
    return { draft };
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'That capture could not be kept as a scan draft.' };
  }
}

export function architecturePreview(scan) {
  const segments = []; let omitted = 0;
  for (const [key, kind] of [['walls', 'wall'], ['doors', 'door'], ['windows', 'window'], ['openings', 'opening']]) {
    for (const raw of Array.isArray(scan?.[key]) ? scan[key].slice(0, key === 'walls' ? MAX_WALLS : MAX_OPENINGS) : []) {
      try {
        const s = surface(raw); const [w] = s.dims; const t = s.t;
        if (w <= 0 || Math.hypot(t[0], t[2]) < 1e-6) { omitted++; continue; }
        segments.push({ kind, a: [t[12] - t[0] * w / 2, t[14] - t[2] * w / 2], b: [t[12] + t[0] * w / 2, t[14] + t[2] * w / 2] });
      } catch { omitted++; }
    }
  }
  return { segments, omitted, units: typeof scan?.units === 'string' ? scan.units : 'meters' };
}

export function scanDraftExport(raw) {
  const out = cleanScanDraft(raw);
  if (out.error) throw new Error(out.error);
  return { version: 1, ...out.draft };
}

// A capture is one segment. This never joins it to another draft or invents a closed room.
export function nextDraftName(drafts, base = 'Incomplete scan') {
  const names = new Set((drafts || []).map((d) => (d && typeof d.name === 'string' ? d.name : '')));
  if (!names.has(base)) return base;
  for (let i = 2; i < 1000; i++) { const name = `${base} ${i}`; if (!names.has(name)) return name; }
  return base;
}

export function acceptScan(scan, { id = 'draft-pending', name = 'Incomplete scan' } = {}) {
  // A structure is several rooms. One closed room still uses the single-room result.
  if (record(scan) && Array.isArray(scan.rooms)) {
    const floor = floorsFromScan(scan);
    if (!floor.error && floor.rooms?.length) return { outcome: 'floor', floor };
    return { outcome: 'invalid', error: floor.error || 'That floor scan could not be placed.' };
  }
  const room = roomFromScan(scan, { id: 'preview', name: 'Scanned room' });
  if (!room.error) return { outcome: 'room', room };
  const cleaned = cleanScanDraft({ id, name, scan });
  if (!cleaned.error) return { outcome: 'draft', reason: room.error, draft: cleaned.draft };
  return { outcome: 'invalid', error: room.error };
}

// A failed save keeps the capture. Callers must not treat any of these as saved.
export function draftFailureCopy(status, message) {
  const text = String(message || 'The draft was not saved.');
  const base = { keep: true, export: true, retry: true };
  if (status === 409 && /locked/i.test(text)) return { ...base, kind: 'locked', text: `${text} The capture was not saved.` };
  if (status === 409) return { ...base, kind: 'conflict', text: 'This estimate changed somewhere else. This capture is still here and was not saved. Download it, reload the estimate, then retry.' };
  if (status === 403) return { ...base, kind: 'permission', text: `${text} The capture was not saved.` };
  if (status === 0 || status == null) return { ...base, kind: 'failed', text: `The draft was not saved. ${text}` };
  return { ...base, kind: 'failed', text: `The draft was not saved. ${text}` };
}

// Device copies are named only by these three ids. Anything else is refused before a native call.
export function snapshotScope(ids = {}) {
  const part = (v) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n > 0 && n < 1e15 ? String(n) : null;
  };
  const accountId = part(ids.accountId);
  const workspaceId = part(ids.workspaceId);
  const estimateId = part(ids.estimateId);
  if (!accountId || !workspaceId || !estimateId) return { error: 'Scan recovery needs this account, workspace and estimate.' };
  return { accountId, workspaceId, estimateId };
}
