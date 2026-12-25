// src/field/signatures.js — the one signature store for the Field app (migration 093). Proposals, change orders,
// work orders and the documents lane's Fill & Sign all call signDocument instead of keeping their own signer. A
// signature is the drawn PNG, the typed name, where it came from, when, and the sha256 of the artifact the signer saw.
// Validate the image before storing the original signature bytes for the audit trail.
import { q, one } from '../db.js';
import { tx, fail, str } from '../crm/store.js';
import { guardPng, PngGuardError, SMALL_PNG_PIXELS } from '../util/png-guard.js';

export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const MAX_PNG_BYTES = 512 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;

function checkPng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < PNG_MAGIC.length || !buf.subarray(0, 8).equals(PNG_MAGIC)) fail(400, 'Signature must be a PNG image');
  if (buf.length > MAX_PNG_BYTES) fail(400, 'Signature image is too large (512 KB max)');
  try {
    guardPng(buf, { maxPixels: SMALL_PNG_PIXELS });
  } catch (error) {
    if (!(error instanceof PngGuardError)) throw error;
    fail(413, `The signature image could not be used (${error.message}). Clear the box and draw your signature again.`);
  }
  return buf;
}

// 'data:image/png;base64,…' → Buffer. Anything else is a 400.
export function parseSignaturePng(dataUrl) {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!m) fail(400, 'Signature must be a PNG data URL');
  return checkPng(Buffer.from(m[1].replace(/\s+/g, ''), 'base64'));
}

// OSS track (migration 117): the pen strokes signature_pad 5.1.4 drew, kept beside the PNG for the audit trail.
// Input: signature_pad's toData() array (or its JSON string): [{ points: [{ x, y, time, pressure }], penColor?, ... }].
// Output: a normalised JSON string with numbers only (x, y rounded to 0.1 px, time in ms, pressure 0..1), or null when
// nothing was sent (older clients, typed-only flows). Shape is checked hard: a malformed or oversized payload is a 400,
// never silently dropped, so a stored row's strokes are always what the signer's device produced.
export const MAX_STROKES = 200;
export const MAX_POINTS = 20000;
export const MAX_STROKES_BYTES = 256 * 1024;
// r11 BUG-051 (2026-10-05): every refusal names what was wrong and what to do, on the sign page and over JSON:
// "The drawn signature could not be read (<reason>). Clear the box and draw your signature again."
export const STROKES_HELP = 'Clear the box and draw your signature again.';
export function parseStrokes(raw) {
  try { return readStrokes(raw); }
  catch (e) { if (e.crm && e.statusCode === 400) fail(400, `The drawn signature could not be read (${e.message.replace(/\.$/, '')}). ${STROKES_HELP}`); throw e; }
}
function readStrokes(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'string' && raw.length > MAX_STROKES_BYTES * 2) fail(400, 'Signature stroke data is too large');
  let data = raw;
  if (typeof raw === 'string') { try { data = JSON.parse(raw); } catch { fail(400, 'Signature stroke data is not valid JSON'); } }
  if (!Array.isArray(data)) fail(400, 'Signature stroke data must be a list of strokes');
  if (!data.length) return null;
  if (data.length > MAX_STROKES) fail(400, `A signature has at most ${MAX_STROKES} strokes`);
  const num = (v, label) => { const n = Number(v); if (!Number.isFinite(n)) fail(400, `Signature stroke ${label} must be a number`); return n; };
  let total = 0;
  const out = data.map((st) => {
    const pts = st && Array.isArray(st.points) ? st.points : fail(400, 'Each signature stroke needs its points');
    total += pts.length;
    if (total > MAX_POINTS) fail(400, `A signature has at most ${MAX_POINTS} points`);
    return { points: pts.map(p => ({ x: Math.round(num(p?.x, 'x') * 10) / 10, y: Math.round(num(p?.y, 'y') * 10) / 10, t: Math.round(num(p?.time ?? 0, 'time')), p: Math.min(1, Math.max(0, Math.round(num(p?.pressure ?? 0.5, 'pressure') * 1000) / 1000)) })) };
  });
  const json = JSON.stringify({ v: 1, lib: 'signature_pad@5.1.4', strokes: out });
  if (Buffer.byteLength(json) > MAX_STROKES_BYTES) fail(400, 'Signature stroke data is too large (256 KB max)');
  return json;
}

function target(input) {
  const doc = input.document_id == null || input.document_id === '' ? null : Number(input.document_id);
  const file = input.file_id == null || input.file_id === '' ? null : Number(input.file_id);
  if ((doc == null) === (file == null)) fail(400, 'Give exactly one of document_id or file_id');
  if (doc != null && !(Number.isInteger(doc) && doc > 0)) fail(400, 'document_id must be a positive integer');
  if (file != null && !(Number.isInteger(file) && file > 0)) fail(400, 'file_id must be a positive integer');
  return { doc, file };
}

export async function signDocument(scope, input, db = null) {
  const kind = str(input.kind, { max: 20, min: 1, label: 'kind' });
  const { doc, file } = target(input);
  const s = input.signer || {};
  const name = str(s.name, { max: 120, min: 2, label: 'Signer name' });
  const email = s.email ? str(s.email, { max: 190, label: 'Signer email' }) : null;
  const ip = s.ip ? str(s.ip, { max: 45, label: 'IP' }) : null;
  const ua = s.user_agent ? String(s.user_agent).slice(0, 255) : null;
  const png = checkPng(input.png);
  const hash = String(input.hash || '');
  if (!HEX64.test(hash)) fail(400, 'hash must be 64 lowercase hex characters (sha256)');
  const strokes = parseStrokes(input.strokes); // 117: null when the client sent none
  const run = async (d) => {
    const r = await d.run('INSERT INTO field_signatures (workspace_id, project_id, kind, document_id, file_id, signer_name, signer_email, signer_ip, user_agent, png, sha256, strokes, signed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NOW(3))',
      [scope.workspaceId, scope.projectId, kind, doc, file, name, email, ip, ua, png, hash, strokes]);
    const row = await d.get('SELECT id, signed_at FROM field_signatures WHERE id=?', [r.insertId]);
    return { id: Number(row.id), signed_at: row.signed_at };
  };
  return db ? run(db) : tx(run);
}

export async function listSignatures(scope, { kind, document_id, file_id } = {}) {
  const k = str(kind, { max: 20, min: 1, label: 'kind' });
  const { doc, file } = target({ document_id, file_id });
  const col = doc != null ? 'document_id' : 'file_id';
  return q(`SELECT id, kind, document_id, file_id, signer_name, signer_email, signer_ip, user_agent, sha256, signed_at, created_at
    FROM field_signatures WHERE workspace_id=? AND project_id=? AND kind=? AND ${col}=? ORDER BY id`, [scope.workspaceId, scope.projectId, k, doc ?? file]);
}

export async function readSignaturePng(scope, id) {
  const row = await one('SELECT png FROM field_signatures WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  return row ? Buffer.from(row.png) : null;
}

// 117: the stored stroke JSON for one signature (null when none was captured). Same tenant check as the PNG.
export async function readSignatureStrokes(scope, id) {
  const row = await one('SELECT strokes FROM field_signatures WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!row || row.strokes == null) return null;
  return JSON.parse(String(row.strokes));
}
