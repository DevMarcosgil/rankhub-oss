// Harness Stage 6 — offline-first field capture sync (ladder V67).
// A crew device captures work offline — photos, notes, and SMS lead threads —
// each stamped with a device-minted client_uuid and the moment it was
// captured, then syncs the batch when it has signal. Sync applies each
// capture through the EXISTING field paths, never a parallel store:
//   photo → src/field/photos.js insertPhoto (idempotent on client_uuid,
//           writes its own Job Log photo event);
//   note  → a Job Log line on the job (field_log, kind 'note');
//   sms   → src/field/store.js createJobTx — a real lead job in Needs Bid
//           with the thread text as its first log line (the standing
//           lead-intake rule: every lead becomes a job).
// The harness_field_captures ledger (migration 907) is the exactly-once
// record: an applied capture is ledgered with its receipt, and a replayed
// sync returns the stored receipt instead of applying twice. A refused
// capture is NOT ledgered — the device can fix it and retry the same uuid.
// Receipts are bilingual: the summary and per-kind labels carry Spanish for
// crew devices (lang='es'), English otherwise; both summaries always ride
// the response so the device renders its own language.

import { q, one } from '../db.js';
import { config } from '../config.js';

export const fieldCaptureEnabled = () => !!config.harness?.fieldCapture;

const UUID_RX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BATCH = 50;
const err = (code, message) => Object.assign(new Error(message), { code });
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };

const LABELS_ES = { photo: 'foto', note: 'nota', sms: 'mensaje' };

async function ledgerGet(workspaceId, clientUuid) {
  return one('SELECT * FROM harness_field_captures WHERE workspace_id = ? AND client_uuid = ?', [Number(workspaceId), clientUuid]);
}

async function ledgerPut(workspaceId, projectId, { clientUuid, kind, jobId, capturedAt, receipt, userId }) {
  await q(`INSERT INTO harness_field_captures (workspace_id, project_id, client_uuid, kind, job_id, captured_at, receipt_json, created_by)
    VALUES (?,?,?,?,?,?,?,?)`,
    [Number(workspaceId), Number(projectId), clientUuid, kind, jobId ?? null,
     capturedAt ? new Date(capturedAt) : null, JSON.stringify(receipt), userId ?? null]);
}

async function applyPhoto(ws, pid, scope, item) {
  const { insertPhoto } = await import('../field/photos.js');
  const photo = await insertPhoto(scope, {
    client_uuid: item.client_uuid,
    job_id: item.job_id ?? null,
    stage: item.stage || 'other',
    caption: item.caption || item.text || null,
    taken_at: item.captured_at || null,
    sha256: item.sha256 || null,
    mime: item.mime || null,
    bytes: item.bytes ?? null,
    original_name: item.original_name || null,
  });
  return { status: photo.duplicate ? 'duplicate' : 'applied', photo_id: Number(photo.id), job_id: item.job_id ?? null };
}

async function applyNote(ws, pid, item) {
  const jobId = Number(item.job_id || 0);
  if (!jobId) throw err('job_required', 'A note capture needs params job_id.');
  const job = await one('SELECT id FROM field_jobs WHERE id = ? AND workspace_id = ? AND project_id = ?', [jobId, ws, pid]);
  if (!job) throw err('not_found', 'Job not found in this project.');
  const said = String(item.text || item.caption || '').slice(0, 2000);
  if (!said) throw err('text_required', 'A note capture needs text.');
  await q(`INSERT INTO field_log (workspace_id, project_id, job_id, kind, said, source) VALUES (?,?,?, 'note', ?, 'capture')`,
    [ws, pid, jobId, said]);
  return { status: 'applied', job_id: jobId };
}

async function applySms(ws, pid, scope, item) {
  const thread = String(item.thread_text || item.text || '').slice(0, 2000);
  if (!thread) throw err('text_required', 'An SMS capture needs the thread text.');
  const { createJobTx } = await import('../field/store.js');
  const name = String(item.from_name || item.from_number || 'Field lead').slice(0, 120);
  const job = await createJobTx(scope, {
    customer_name: name, name,
    customer_phone: item.from_number || null, phone: item.from_number || null,
    type: item.type || 'Repair',
    said: `SMS lead captured in the field from ${item.from_number || 'unknown number'}: ${thread}`,
  });
  return { status: 'applied', job_id: Number(job.id), job_code: job.job_code };
}

export async function syncCaptures(workspaceId, projectId, { userId = null, lang = 'en', items = [] } = {}) {
  if (!fieldCaptureEnabled()) throw err('field_capture_disabled', 'Field capture sync rides HARNESS_FIELD_CAPTURE, which is off.');
  const ws = Number(workspaceId); const pid = Number(projectId);
  if (!Array.isArray(items) || items.length === 0) throw err('items_required', 'sync needs a non-empty items array.');
  if (items.length > MAX_BATCH) throw err('batch_too_large', `A sync batch is at most ${MAX_BATCH} captures.`);
  const scope = { workspaceId: ws, projectId: pid, userId };
  const receipts = [];
  let applied = 0; let duplicates = 0; let refused = 0;
  for (const raw of items) {
    const item = raw || {};
    const clientUuid = String(item.client_uuid || '').trim().toLowerCase();
    const kind = String(item.kind || '');
    const base = { client_uuid: clientUuid || null, kind, label_es: LABELS_ES[kind] || kind };
    if (!UUID_RX.test(clientUuid)) { receipts.push({ ...base, status: 'refused', code: 'client_uuid_invalid', message: 'client_uuid must be a UUID' }); refused += 1; continue; }
    if (!['photo', 'note', 'sms'].includes(kind)) { receipts.push({ ...base, status: 'refused', code: 'kind_unknown', message: `Unknown capture kind '${kind}'.` }); refused += 1; continue; }
    const prior = await ledgerGet(ws, clientUuid);
    if (prior) {
      const stored = parseJson(prior.receipt_json) || {};
      receipts.push({ ...base, ...stored, status: 'duplicate' });
      duplicates += 1;
      continue;
    }
    try {
      const out = kind === 'photo' ? await applyPhoto(ws, pid, scope, item)
        : kind === 'note' ? await applyNote(ws, pid, item)
        : await applySms(ws, pid, scope, item);
      const receipt = { ...base, ...out };
      await ledgerPut(ws, pid, { clientUuid, kind, jobId: out.job_id ?? null, capturedAt: item.captured_at || null, receipt, userId });
      receipts.push(receipt);
      if (out.status === 'duplicate') duplicates += 1; else applied += 1;
    } catch (e) {
      receipts.push({ ...base, status: 'refused', code: e.code || 'capture_failed', message: e.message });
      refused += 1;
    }
  }
  return {
    applied, duplicates, refused, receipts,
    summary: `${applied} applied · ${duplicates} duplicates · ${refused} refused`,
    summary_es: `${applied} aplicadas · ${duplicates} duplicadas · ${refused} rechazadas`,
    lang: lang === 'es' ? 'es' : 'en',
  };
}

export async function listCaptures(workspaceId, projectId, { limit = 50 } = {}) {
  const rows = await q(`SELECT id, client_uuid, kind, job_id, captured_at, receipt_json, created_by, created_at
    FROM harness_field_captures WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT ?`,
    [Number(workspaceId), Number(projectId), Math.min(200, Math.max(1, Number(limit) || 50))]);
  return rows.map((r) => ({
    id: Number(r.id), client_uuid: r.client_uuid, kind: r.kind,
    job_id: r.job_id == null ? null : Number(r.job_id),
    captured_at: r.captured_at, receipt: parseJson(r.receipt_json), created_at: r.created_at,
  }));
}
