// src/field/photo-reports.js
// Photo reports (Photo Report, Daily Log, Progress Recap, Walkthrough) and the text snippets library, table level
// only; lane 5 renders the pages and PDFs on top. A report is a draft until finalizeReport(), which stamps the PDF's
// Drive id and a public token; readReportPublic() only ever returns a final report.
// Hashed tokens (migration 253): the row keeps only the SHA-256 of the public token (public_token_hash) and its last 6
// characters (public_token_hint). finalizeReport / createReport(final) / newReportLink return the token once, as
// `public_token` on the result (it is never stored); the list shows `has_link` and the hint, not a working address.
import { q, one } from '../db.js';
import { tx, fail, str, idOf } from '../crm/store.js';
import { requireJobAccess, requirePhotoAccess, jobFilterSql } from './job-access.js'; // BUG-002
import { enqueue } from '../jobs.js';
import { driveMirrorOn } from './drive-gate.js';
import { logPhotoEvent } from './photos.js';
import { hashToken, tokenHint, newHexToken } from '../util/token-hash.js';
import { emitAfter, reportData } from './webhooks.js'; // r6 photoai: report.final webhook

export const REPORT_MIRROR_JOB = 'field/photo-report-mirror';
export async function queueReportCopy(scope, report) {
  if (report.status !== 'final' || !report.job_id || !await driveMirrorOn(scope.workspaceId, scope.projectId)) return null;
  return enqueue(REPORT_MIRROR_JOB, { key: 'report:' + report.id + ':' + report.revision,
    reportId: Number(report.id), revision: Number(report.revision), projectId: scope.projectId }, { workspaceId: scope.workspaceId, dedupe: true });
}

export const REPORT_KINDS = ['photo_report', 'daily_log', 'progress_recap', 'walkthrough'];
const LABEL = { photo_report: 'Photo Report', daily_log: 'Daily Log', progress_recap: 'Progress Recap', walkthrough: 'Walkthrough Note' };
const jsonOf = v => { if (v == null) return null; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
// public_token / public_token_hash never come out of the database: public_token is only set by the call that minted it.
const out = (r, token = null) => { if (!r) return r; const { public_token: _t, public_token_hash: h, ...rest } = r; return { ...rest, photo_ids: jsonOf(r.photo_ids) || [], has_link: !!h, public_token: token }; };
const scoped = s => [s.workspaceId, s.projectId];

function kindOf(v) {
  const k = String(v ?? 'photo_report').trim().toLowerCase();
  if (!REPORT_KINDS.includes(k)) fail(400, `Kind must be one of: ${REPORT_KINDS.join(', ')}`);
  return k;
}
function dateOf(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(new Date(`${s}T00:00:00Z`).getTime())) fail(400, 'Date must look like 2026-10-04');
  return s;
}
function idsOf(v) {
  if (v == null || v === '') return [];
  const list = [].concat(typeof v === 'string' ? (jsonOf(v) ?? v.split(',')) : v).map(x => idOf(String(x).trim(), 'Photo'));
  if (list.length > 500) fail(400, 'At most 500 photos in a report');
  return list; // order is the report order; duplicates kept out
}
const intOrNull = (v, label) => { if (v == null || v === '') return null; const n = Number(v); if (!Number.isSafeInteger(n) || n < 0) fail(400, `${label} is invalid`); return n; };
async function checkPhotos(db, scope, ids) {
  const uniq = [...new Set(ids)];
  if (!uniq.length) return [];
  const n = await db.get(`SELECT COUNT(*) AS n FROM field_photos WHERE workspace_id=? AND project_id=? AND id IN (${uniq.map(() => '?').join(',')})`, [...scoped(scope), ...uniq]);
  if (Number(n.n) !== uniq.length) fail(404, 'Photo not found');
  for (const id of uniq) await requirePhotoAccess(scope, id); // r11: assigned-only roles
  return uniq;
}
async function checkJob(db, scope, jobId) {
  if (jobId == null || jobId === '') return null;
  const job = await db.get('SELECT id FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=?', [idOf(jobId, 'Job'), ...scoped(scope)]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id); // BUG-002: assigned-only roles
  return job.id;
}

export async function createReport(scope, { job_id, kind, title, for_date, body_md, photo_ids, ai_model, ai_input_tokens, ai_output_tokens, status = 'draft', created_by } = {}) {
  const k = kindOf(kind);
  const st = String(status ?? 'draft').toLowerCase();
  if (!['draft', 'final'].includes(st)) fail(400, 'Status must be draft or final');
  return tx(async db => {
    const jobId = await checkJob(db, scope, job_id);
    const ids = await checkPhotos(db, scope, idsOf(photo_ids));
    const r = await db.run(`INSERT INTO field_photo_reports (workspace_id, project_id, job_id, kind, title, for_date, body_md, photo_ids, ai_model, ai_input_tokens, ai_output_tokens, status, public_token, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [...scoped(scope), jobId, k, str(title, { max: 200, label: 'Title' }) || LABEL[k], dateOf(for_date), body_md == null ? null : String(body_md).slice(0, 4000000),
      JSON.stringify(ids), ai_model ? str(ai_model, { max: 80, label: 'Model' }) : null, intOrNull(ai_input_tokens, 'Input tokens'), intOrNull(ai_output_tokens, 'Output tokens'),
      st, null, created_by == null || created_by === '' ? (scope.userId ?? null) : idOf(created_by, 'User')]);
    await logPhotoEvent(db, scope, jobId, 'photo', `${LABEL[k]} ${st === 'final' ? 'made' : 'drafted'}${ids.length ? ` with ${ids.length} photo${ids.length === 1 ? '' : 's'}` : ''}`);
    const token = st === 'final' ? await setReportToken(db, scope, r.insertId) : null;
    const report = out(await db.get('SELECT * FROM field_photo_reports WHERE id=? AND workspace_id=? AND project_id=?', [r.insertId, ...scoped(scope)]), token);
    if (st === 'final') db.after(() => queueReportCopy(scope, report));
    return report;
  });
}

// Mints a fresh public token for a report row, stores only its hash and hint, and returns the token (the one time).
async function setReportToken(db, scope, id) {
  const token = newHexToken();
  await db.run('UPDATE field_photo_reports SET public_token=NULL, public_token_hash=?, public_token_hint=? WHERE id=? AND workspace_id=? AND project_id=?', [hashToken(token), tokenHint(token), id, ...scoped(scope)]);
  return token;
}

export async function listReports(scope, { job_id, kind } = {}) {
  let where = 'workspace_id=? AND project_id=?';
  const args = scoped(scope);
  if (job_id != null && job_id !== '') { where += ' AND job_id=?'; args.push(idOf(job_id, 'Job')); }
  if (kind) { where += ' AND kind=?'; args.push(kindOf(kind)); }
  const only = await jobFilterSql(scope, 'job_id', { nullable: true }); where += only.sql; args.push(...only.args); // r11: assigned-only roles
  return (await q(`SELECT id, job_id, kind, title, for_date, status, (public_token_hash IS NOT NULL) AS has_link, public_token_hint, pdf_drive_id, revision, created_by, created_at, updated_at FROM field_photo_reports WHERE ${where} ORDER BY id DESC LIMIT 500`, args)).map(r => ({ ...r, has_link: !!r.has_link }));
}
export async function readReport(scope, id) {
  const r = await one('SELECT * FROM field_photo_reports WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Report'), ...scoped(scope)]);
  if (!r) fail(404, 'Report not found');
  if (r.job_id != null) await requireJobAccess(scope, r.job_id, 'Report not found'); // r11
  return out(r);
}

// Only the keys sent change; revision must match (409). A final report can still be edited (the PDF is re-rendered by lane 5).
export async function updateReport(scope, input = {}) {
  return tx(async db => {
    const row = await db.get('SELECT * FROM field_photo_reports WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.id, 'Report'), ...scoped(scope)]);
    if (!row) fail(404, 'Report not found');
    if (row.job_id != null) await requireJobAccess(scope, row.job_id, 'Report not found'); // r11
    if (row.revision !== Number(input.revision)) fail(409, 'This report changed. Refresh before saving.');
    const set = {};
    if (input.title !== undefined) set.title = str(input.title, { max: 200, label: 'Title' });
    if (input.for_date !== undefined) set.for_date = dateOf(input.for_date);
    if (input.body_md !== undefined) set.body_md = input.body_md == null ? null : String(input.body_md).slice(0, 4000000);
    if (input.photo_ids !== undefined) set.photo_ids = JSON.stringify(await checkPhotos(db, scope, idsOf(input.photo_ids)));
    if (input.job_id !== undefined) set.job_id = await checkJob(db, scope, input.job_id);
    if (input.kind !== undefined) set.kind = kindOf(input.kind);
    if (input.ai_model !== undefined) set.ai_model = input.ai_model ? str(input.ai_model, { max: 80, label: 'Model' }) : null;
    if (input.ai_input_tokens !== undefined) set.ai_input_tokens = intOrNull(input.ai_input_tokens, 'Input tokens');
    if (input.ai_output_tokens !== undefined) set.ai_output_tokens = intOrNull(input.ai_output_tokens, 'Output tokens');
    const cols = Object.keys(set);
    if (!cols.length) return out(row);
    await db.run(`UPDATE field_photo_reports SET ${cols.map(c => `${c}=?`).join(', ')}, revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?`, [...cols.map(c => set[c]), row.id, ...scoped(scope)]);
    const saved = out(await db.get('SELECT * FROM field_photo_reports WHERE id=? AND workspace_id=? AND project_id=?', [row.id, ...scoped(scope)]));
    if (saved.status === 'final') db.after(() => queueReportCopy(scope, saved));
    return saved;
  });
}

// Marks the report final, keeps (or makes) its public token and stores the PDF's Drive id (null when none yet).
export async function finalizeReport(scope, { id, pdf_drive_id } = {}) {
  return tx(async db => {
    const row = await db.get('SELECT * FROM field_photo_reports WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Report'), ...scoped(scope)]);
    if (!row) fail(404, 'Report not found');
    if (row.job_id != null) await requireJobAccess(scope, row.job_id, 'Report not found'); // r11
    // An existing link is kept (it may already be sent), so a second finalize returns no token; a first one mints it.
    if (row.status === 'final' && row.public_token_hash && (!pdf_drive_id || pdf_drive_id === row.pdf_drive_id)) {
      const saved = out(row);
      if (!saved.pdf_drive_id) db.after(() => queueReportCopy(scope, saved));
      return saved;
    }
    const token = row.public_token_hash ? null : await setReportToken(db, scope, row.id);
    await db.run('UPDATE field_photo_reports SET status=\'final\', pdf_drive_id=COALESCE(?, pdf_drive_id), revision=revision+1 WHERE id=? AND workspace_id=? AND project_id=?',
      [pdf_drive_id ? str(pdf_drive_id, { max: 128, label: 'Drive file' }) : null, row.id, ...scoped(scope)]);
    if (row.status !== 'final') await logPhotoEvent(db, scope, row.job_id, 'photo', `${LABEL[row.kind] || 'Report'} finalized: ${row.title}`);
    const fin = out(await db.get('SELECT * FROM field_photo_reports WHERE id=? AND workspace_id=? AND project_id=?', [row.id, ...scoped(scope)]), token);
    if (row.status !== 'final') emitAfter(db, scope, 'report.final', reportData(fin));
    db.after(() => queueReportCopy(scope, fin));
    return fin;
  });
}

// A final report's public address is shown once, so a lost one is replaced, not looked up: this turns the old address
// off and returns the new token (once). Needs the same job access as finalizing.
export async function newReportLink(scope, { id } = {}) {
  return tx(async db => {
    const row = await db.get('SELECT * FROM field_photo_reports WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(id, 'Report'), ...scoped(scope)]);
    if (!row) fail(404, 'Report not found');
    if (row.job_id != null) await requireJobAccess(scope, row.job_id, 'Report not found');
    if (row.status !== 'final') fail(409, 'Only a final report has a public address. Finalize it first.');
    const token = await setReportToken(db, scope, row.id);
    await logPhotoEvent(db, scope, row.job_id, 'photo', `${LABEL[row.kind] || 'Report'} public address replaced: ${row.title}`);
    return out(await db.get('SELECT * FROM field_photo_reports WHERE id=? AND workspace_id=? AND project_id=?', [row.id, ...scoped(scope)]), token);
  });
}

// Public: a final report by its token, or null.
export async function readReportPublic(token) {
  const t = String(token ?? '');
  if (!/^[a-f0-9]{32}$/.test(t)) return null;
  const row = await one('SELECT * FROM field_photo_reports WHERE public_token_hash=? AND status=\'final\'', [hashToken(t)]);
  return row ? out(row, t) : null; // the visitor's own token, so the page can build its /r/<token>/thumb/... addresses
}

// ---------- text snippets ----------
export async function listSnippets(scope) {
  return q('SELECT id, name, body, created_at, updated_at FROM field_text_snippets WHERE workspace_id=? AND project_id=? ORDER BY name, id', scoped(scope));
}
// id given = update that snippet; no id = new snippet.
export async function upsertSnippet(scope, { id, name, body } = {}) {
  const n = str(name, { max: 120, min: 1, label: 'Name' });
  const b = str(body, { max: 20000, min: 1, label: 'Text' });
  if (id) {
    const r = await q('UPDATE field_text_snippets SET name=?, body=? WHERE id=? AND workspace_id=? AND project_id=?', [n, b, idOf(id, 'Snippet'), ...scoped(scope)]);
    if (!r.affectedRows) fail(404, 'Snippet not found');
    return one('SELECT id, name, body, created_at, updated_at FROM field_text_snippets WHERE id=?', [Number(id)]);
  }
  const r = await q('INSERT INTO field_text_snippets (workspace_id, project_id, name, body) VALUES (?,?,?,?)', [...scoped(scope), n, b]);
  return one('SELECT id, name, body, created_at, updated_at FROM field_text_snippets WHERE id=?', [r.insertId]);
}
export async function removeSnippet(scope, { id } = {}) {
  const r = await q('DELETE FROM field_text_snippets WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Snippet'), ...scoped(scope)]);
  if (!r.affectedRows) fail(404, 'Snippet not found');
  return { id: Number(id) };
}
