import { one } from '../db.js';
import { fail, idOf, tx } from '../crm/store.js';
import { requireJobAccess } from './job-access.js';
import { writeLog } from './store.js';
import { edgeLengthFt, enuFeet } from './geometry.js';
import { PDFDocument, StandardFonts, rgb } from '@cantoo/pdf-lib';
import { winAnsi } from './pdf.js';

const jobSql = 'SELECT id, job_code, address, lat, lng FROM field_jobs WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL AND merged_into_id IS NULL';
const fenceSql = 'SELECT runs, total_ft, revision FROM field_fence_measurements WHERE workspace_id=? AND project_id=? AND job_id=?';
const decode = value => typeof value === 'string' ? JSON.parse(value) : value;
const feet = run => run.slice(1).reduce((n, p, i) => n + edgeLengthFt(run[i], p), 0);

export async function readFence(scope, jobId) {
  const job = await one(jobSql, [idOf(jobId, 'Job'), scope.workspaceId, scope.projectId]);
  if (!job) fail(404, 'Job not found');
  await requireJobAccess(scope, job.id);
  const row = await one(fenceSql, [scope.workspaceId, scope.projectId, job.id]);
  return { job, runs: row ? decode(row.runs) : [], total_ft: Number(row?.total_ft || 0), revision: Number(row?.revision || 0) };
}

function parseRuns(raw) {
  let runs;
  try { runs = decode(raw); } catch { fail(400, 'Invalid fence drawing'); }
  if (!Array.isArray(runs) || runs.length > 50) fail(400, 'Use up to 50 fence runs.');
  let points = 0;
  for (const run of runs) {
    if (!Array.isArray(run) || run.length < 2) fail(400, 'Each fence run needs at least two points.');
    points += run.length;
    if (points > 500) fail(400, 'Use up to 500 points per job.');
    for (const [i, point] of run.entries()) {
      if (!Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite) || Math.abs(point[0]) > 180 || Math.abs(point[1]) > 85) fail(400, 'Choose valid points on the map.');
      if (i && (edgeLengthFt(run[i - 1], point) < 0.01 || edgeLengthFt(run[i - 1], point) > 100000)) fail(400, 'Each segment must measure between 0.01 and 100,000 feet.');
    }
  }
  return runs;
}

export async function saveFence(scope, input) {
  const runs = parseRuns(input.runs);
  const revision = Number(input.revision);
  if (!/^\d+$/.test(String(input.revision)) || !Number.isSafeInteger(revision)) fail(400, 'A fence revision is required.');
  return tx(async db => {
    const job = await db.get(jobSql + ' FOR UPDATE', [idOf(input.job_id, 'Job'), scope.workspaceId, scope.projectId]);
    if (!job) fail(404, 'Job not found');
    await requireJobAccess(scope, job.id, 'Job not found', db);
    const keys = [scope.workspaceId, scope.projectId, job.id];
    const saved = await db.get(fenceSql + ' FOR UPDATE', keys);
    const same = saved && JSON.stringify(decode(saved.runs)) === JSON.stringify(runs);
    if (same) return { job_id: job.id, revision: saved.revision, total_ft: Number(saved.total_ft) };
    if (revision !== Number(saved?.revision || 0)) fail(409, 'The fence was changed in another session. Reload before saving.');
    const total = Math.round(runs.reduce((sum, run) => sum + feet(run), 0) * 100) / 100;
    const encoded = JSON.stringify(runs);
    if (saved) await db.run('UPDATE field_fence_measurements SET runs=?, total_ft=?, revision=revision+1, updated_by=? WHERE workspace_id=? AND project_id=? AND job_id=?', [encoded, total, scope.userId, ...keys]);
    else await db.run('INSERT INTO field_fence_measurements (workspace_id,project_id,job_id,runs,total_ft,revision,updated_by) VALUES (?,?,?,?,?,1,?)', [...keys, encoded, total, scope.userId]);
    await writeLog(db, scope, job.id, 'measure', 'Fence measured: ' + total.toFixed(2) + ' linear ft');
    return { job_id: job.id, revision: revision + 1, total_ft: total };
  });
}

export async function fencePdf(fence) {
  if (!fence.runs.length) fail(404, 'No saved fence drawing for this job.');
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const ink = rgb(0.1, 0.25, 0.3);
  let page = doc.addPage([612, 792]);
  function label(text, x, y, size = 11) { page.drawText(winAnsi(String(text)).slice(0, 88), { x, y, size, font, color: ink }); }
  label('Fence measurement', 40, 740, 22);
  label(fence.job.job_code, 40, 715);
  label(fence.job.address || '', 40, 698);
  label('Map-traced horizontal length: ' + fence.total_ft.toFixed(2) + ' ft', 40, 667, 14);
  const origin = fence.runs[0][0];
  const runs = fence.runs.map(run => run.map(point => enuFeet(origin, point)));
  const points = runs.flat(), xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  const left = Math.min(...xs), bottom = Math.min(...ys);
  const width = Math.max(...xs) - left, height = Math.max(...ys) - bottom;
  const scale = Math.min(500 / Math.max(1, width), 380 / Math.max(1, height));
  const project = ([x, y]) => ({ x: 55 + (500 - width * scale) / 2 + (x - left) * scale, y: 240 + (380 - height * scale) / 2 + (y - bottom) * scale });
  runs.forEach((run, r) => {
    for (let i = 1; i < run.length; i++) page.drawLine({ start: project(run[i - 1]), end: project(run[i]), color: ink, thickness: 1.7 });
    const first = project(run[0]);
    label('R' + (r + 1), first.x + 2, first.y + 3, 9);
  });
  label('North is up. Lengths follow the drawn lines on the map.', 40, 210);
  let y = 176;
  fence.runs.forEach((run, i) => {
    if (y < 55) { page = doc.addPage([612, 792]); y = 725; }
    label('Run ' + (i + 1) + '     ' + (run.length - 1) + ' segments     ' + feet(run).toFixed(2) + ' ft', 40, y);
    y -= 18;
  });
  return Buffer.from(await doc.save());
}
