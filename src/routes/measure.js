// src/routes/measure.js — the Field measure lane's two plain routes (contracts §2 "Imagery", §4 "Routes"):
//   GET /field/imagery/:z/:x/:y.jpg  — XYZ tile proxy over the state's public ArcGIS ImageServer (KyFromAbove Phase 3, 3-inch,
//                                      Web Mercator). The browser never talks to kyraster.ky.gov: our proxy converts the tile to
//                                      an EPSG:3857 bbox, calls exportImage once, caches the JPEG under FILE_STORAGE_DIR/imagery
//                                      and evicts least-recently-used tiles past IMAGERY_CACHE_MB. Google tiles never appear here.
//   GET /field/measure/:id.pdf       — the report PDF (added by the PDF task; renders when missing).
//   GET /field/measure/:id.csv       — the measure as CSV (MEASURE_KEYS header + totals, then one line per facet).
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { one } from '../db.js';
import { ownedProject } from '../connections.js';
import * as team from '../field/team.js';
import { measurePdfFile, measureCsv, measureImage, listAllMeasures } from '../field/measure.js';
import { pageFile } from '../field/plan.js';
import { readFence, fencePdf } from '../field/fences.js';
import { listCsv, TYPE_KEYS } from '../field/measure-pages.js';
import { SOURCES, sourceFor, upstreamUrl } from '../field/imagery-sources.js';

export const IMAGE_SERVER = 'https://kyraster.ky.gov/arcgis/rest/services/ImageServices/Ky_KYAPED_Phase3_3IN_WGS84WM/ImageServer/exportImage';
// The service's own extent (ImageServer ?f=json, 2026-10-04): tiles outside it are refused before any upstream call.
export const SERVICE_EXTENT = [-9985851.511, 4363684.100, -9115311.252, 4743456.515];
export const MIN_Z = 15, MAX_Z = 21; // z21 ≈ 7.5 cm/px, the native 3-inch resolution; z15 is the whole neighbourhood
const APP_UA_URL = (() => {
  try { return new URL(config.appUrl || 'https://verticalagent.app').origin; }
  catch { return 'https://verticalagent.app'; }
})();
export const USER_AGENT = `Mozilla/5.0 (X11; Linux x86_64) RankHub/1.0 (+${APP_UA_URL})`;
const R = 6378137, HALF = Math.PI * R;

export function tileBbox(z, x, y) {
  const w = (2 * HALF) / 2 ** z;
  return [-HALF + x * w, HALF - (y + 1) * w, -HALF + (x + 1) * w, HALF - y * w];
}
export function validTile(z, x, y) {
  const Z = Number(z), X = Number(x), Y = Number(y);
  if (![Z, X, Y].every(Number.isInteger) || Z < MIN_Z || Z > MAX_Z) return null;
  const n = 2 ** Z;
  if (X < 0 || X >= n || Y < 0 || Y >= n) return null;
  return { z: Z, x: X, y: Y };
}
export function inExtent(b) { return b[0] <= SERVICE_EXTENT[2] && b[2] >= SERVICE_EXTENT[0] && b[1] <= SERVICE_EXTENT[3] && b[3] >= SERVICE_EXTENT[1]; }
// Tile centre in lng/lat (inverse Web Mercator) so sourceFor() can pick the state service under the tile.
export function tileCenter(bbox) {
  const cx = (bbox[0] + bbox[2]) / 2, cy = (bbox[1] + bbox[3]) / 2;
  return [(cx / R) * 180 / Math.PI, (2 * Math.atan(Math.exp(cy / R)) - Math.PI / 2) * 180 / Math.PI];
}
// Quality 90 and the server's 3x3 sharpening kernel when the source asks for it (`sharpen`): the 2026-10-31 side-by-side of one
// Richmond roof at z21 showed the default (quality 75, bilinear only) visibly softer than the same pixels sharpened. The tile
// is 18 KB instead of 7 KB; the 3-inch source is still the ceiling (7.6 cm a pixel), nothing is invented.
export const SHARPEN_RULE = JSON.stringify({ rasterFunction: 'Convolution', rasterFunctionArguments: { Type: 13 } });
export function exportUrl(bbox, source = SOURCES.ky) {
  const extra = source.sharpen ? `&compressionQuality=90&renderingRule=${encodeURIComponent(SHARPEN_RULE)}` : '';
  return `${source.exportImage}?bbox=${bbox.map(v => v.toFixed(3)).join(',')}&bboxSR=3857&imageSR=3857&size=256,256&format=jpg${extra}&f=image`;
}

// Injection seams for tests (fake fetch, temp dir). Read at request time so a test can swap them per test.
export const measureRouteDeps = { fetch: (...a) => globalThis.fetch(...a), dir: () => config.fileStorageDir, capMb: () => config.imageryCacheMb };

export function createImageryProxy({ fetch, dir, capMb = 500, now = () => Date.now(), timeoutMs = 15000 } = {}) {
  const root = path.join(dir, 'imagery');
  const capBytes = capMb * 1048576;
  const calls = { fetch: 0 };
  let lastSweep = 0;
  // Ohio's cache is format MIXED (PNG where a tile has transparency); the type comes from the bytes, on a miss and on a hit.
  const typeOf = buf => (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 ? 'image/png' : 'image/jpeg');
  const okHeaders = (source, buf) => ({ 'Content-Type': typeOf(buf), 'Cache-Control': 'private, max-age=86400', 'X-Imagery-Source': source.label });
  const unavailable = reason => ({ status: 502, body: { error: 'imagery_unavailable', reason }, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  const cachePath = (z, x, y, source = SOURCES.ky) => path.join(root, ...(source.cacheDir ? [source.cacheDir] : []), String(z), String(x), `${y}.jpg`);

  async function listFiles(d, out = []) {
    let entries = [];
    try { entries = await fs.promises.readdir(d, { withFileTypes: true }); } catch { return out; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await listFiles(p, out);
      else if (e.name.endsWith('.jpg')) { try { const st = await fs.promises.stat(p); out.push({ p, size: st.size, mtime: st.mtimeMs }); } catch { /* removed meanwhile */ } }
    }
    return out;
  }
  // LRU by mtime: when the cache passes the cap, delete the least recently touched tiles until it is at 90 % of the cap.
  // Runs at most once a minute (or when forced) because it stats every cached file.
  async function enforceCap(force = false) {
    if (!force && now() - lastSweep < 60000) return { swept: false };
    lastSweep = now();
    const files = await listFiles(root);
    let total = files.reduce((a, f) => a + f.size, 0);
    if (total <= capBytes) return { swept: true, removed: 0, bytes: total };
    files.sort((a, b) => a.mtime - b.mtime);
    let removed = 0;
    for (const f of files) {
      if (total <= capBytes * 0.9) break;
      try { await fs.promises.unlink(f.p); total -= f.size; removed++; } catch { /* already gone */ }
    }
    return { swept: true, removed, bytes: total };
  }

  async function tile(z, x, y) {
    const t = validTile(z, x, y);
    if (!t) return { status: 400, body: { error: 'bad_tile', hint: `z ${MIN_Z}–${MAX_Z}, x and y within 2^z` }, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } };
    const bbox = tileBbox(t.z, t.x, t.y);
    // The source under the tile's centre: Kentucky by its real footprint (the state's bounding rectangle reaches into Ohio,
    // where the server answers a solid black JPEG), Ohio by its bbox, else nothing: a 502 the page turns into a message.
    const source = sourceFor(...tileCenter(bbox));
    if (!source) return unavailable('outside_coverage');
    if (source === SOURCES.ky && !inExtent(bbox)) return unavailable('outside_coverage');
    if (t.z > source.maxZ) return unavailable('above_max_zoom'); // the page's max_z keeps MapLibre below this; it overzooms
    const file = cachePath(t.z, t.x, t.y, source);
    try {
      const buf = await fs.promises.readFile(file);
      const touched = new Date(now());
      await fs.promises.utimes(file, touched, touched).catch(() => {});
      return { status: 200, body: buf, headers: { ...okHeaders(source, buf), 'X-Cache': 'hit' } };
    } catch { /* miss */ }
    calls.fetch++;
    let res;
    try { res = await fetch(upstreamUrl(source, t, bbox, exportUrl), { headers: { 'User-Agent': USER_AGENT, Accept: 'image/jpeg, image/png' }, signal: AbortSignal.timeout(timeoutMs) }); }
    catch (e) { return unavailable(`fetch_failed: ${String(e.message || e).slice(0, 80)}`); }
    if (!res.ok) return unavailable(`upstream_${res.status}`);
    const type = String(res.headers.get('content-type') || '').split(';')[0].trim();
    if (type !== 'image/jpeg' && type !== 'image/png') return unavailable(`upstream_type_${type || 'unknown'}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 100) return unavailable('upstream_empty');
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    await fs.promises.writeFile(tmp, buf);
    await fs.promises.rename(tmp, file);
    const touched = new Date(now());
    await fs.promises.utimes(file, touched, touched).catch(() => {});
    await enforceCap();
    return { status: 200, body: buf, headers: { ...okHeaders(source, buf), 'X-Cache': 'miss' } };
  }
  return { tile, tileBbox, cachePath, enforceCap, calls, root };
}

export default async function measureRoutes(app) {
  const auth = async (req, reply) => { if (!req.auth) return reply.code(401).send({ error: 'authentication_required' }); };
  // The active project, the way the other plain routes derive it (src/routes/crm.js): ?project, else the rh_project cookie,
  // else the workspace's first project. A measure is served only inside that project (same workspace, other project → 404).
  const measureRow = async (req) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) return null;
    const project = await ownedProject(req.auth.workspace.id, Number(req.query.project || req.cookies?.rh_project) || null).catch(() => null);
    if (!project) return null;
    const row = await one('SELECT id, workspace_id, project_id, job_id, source FROM field_measures WHERE id=? AND workspace_id=? AND project_id=?', [id, req.auth.workspace.id, project.id]);
    // r11: a measure on a job an assigned-only role may not see is a 404 like a missing one (src/field/job-access.js).
    if (row && !(await team.canSeeJob({ workspaceId: row.workspace_id, projectId: row.project_id, userId: req.auth.user.id }, row.job_id))) return null;
    return row;
  };
  let proxy = null, proxyKey = '';
  const getProxy = () => {
    const key = `${measureRouteDeps.dir()}|${measureRouteDeps.capMb()}`;
    if (!proxy || proxyKey !== key) { proxy = createImageryProxy({ fetch: (...a) => measureRouteDeps.fetch(...a), dir: measureRouteDeps.dir(), capMb: measureRouteDeps.capMb() }); proxyKey = key; }
    return proxy;
  };
  app.get('/field/imagery/:z/:x/:y.jpg', { preHandler: auth }, async (req, reply) => {
    const out = await getProxy().tile(req.params.z, req.params.x, req.params.y);
    reply.code(out.status);
    for (const [k, v] of Object.entries(out.headers)) reply.header(k, v);
    return out.body;
  });
  // The report PDF: rendered on first request (or by finalize), re-rendered after any save. Visible inside the measure's own project only.
  app.get('/field/fence/:id.pdf', { preHandler: auth }, async (req, reply) => {
    const project = await ownedProject(req.auth.workspace.id, Number(req.query.project || req.cookies?.rh_project) || null).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'not_found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await team.can(scope, 'jobs.view'))) return reply.code(403).send(team.denied('jobs.view', 'Fence measurement'));
    const fence = await readFence(scope, req.params.id);
    const bytes = await fencePdf(fence);
    return reply.type('application/pdf').header('Cache-Control', 'private, no-store').header('Content-Disposition', `attachment; filename="Fence-${fence.job.id}.pdf"`).send(bytes);
  });
  app.get('/field/measure/:id.pdf', { preHandler: auth }, async (req, reply) => {
    const row = await measureRow(req);
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const id = Number(row.id);
    if (!(await team.can({ workspaceId: row.workspace_id, projectId: row.project_id, userId: req.auth.user.id }, 'jobs.view'))) return reply.code(403).send(team.denied('jobs.view', 'Roof measure'));
    if (row.source === 'plan') return reply.code(400).send({ error: 'plan_takeoff', message: 'A plan takeoff has no roof report; export its CSV.' });
    const f = await measurePdfFile({ workspaceId: row.workspace_id, projectId: row.project_id, userId: req.auth.user.id }, id);
    reply.header('Content-Type', 'application/pdf').header('Content-Disposition', `inline; filename="Measure-${id}.pdf"`).header('Cache-Control', 'private, no-store').header('X-Cache', f.cached ? 'hit' : 'miss');
    return reply.send(fs.createReadStream(f.abs));
  });
  // ---- r13-sales ----
  // Roofr #22: the uploaded plan or aerial of a self-measured measure, for the tracer page. Same scope rule as the PDF.
  app.get('/field/measure/:id/image', { preHandler: auth }, async (req, reply) => {
    const row = await measureRow(req);
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const scope = { workspaceId: row.workspace_id, projectId: row.project_id, userId: req.auth.user.id };
    if (!(await team.can(scope, 'jobs.view'))) return reply.code(403).send(team.denied('jobs.view', 'Roof measure'));
    const img = await measureImage(scope, Number(row.id));
    if (!img) return reply.code(404).send({ error: 'no_image' });
    return reply.header('Content-Type', img.mime).header('Cache-Control', 'private, max-age=3600').header('X-Content-Type-Options', 'nosniff').send(img.bytes);
  });
  // ---- end r13-sales ----
  // 2026-10-31 plan takeoff: the sheet JPEG and its thumbnail. The page row names its workspace and project, so the scope is
  // built from the row (like the image route does from the measure) and pageFile applies the job and document rules.
  for (const kind of ['raster', 'thumb']) {
    app.get(`/field/plan/page/:page_id/${kind}.jpg`, { preHandler: auth }, async (req, reply) => {
      const pid = Number(req.params.page_id);
      const row = Number.isInteger(pid) && pid > 0 ? await one('SELECT workspace_id, project_id FROM field_plan_pages WHERE id=? AND workspace_id=?', [pid, req.auth.workspace.id]) : null;
      if (!row) return reply.code(404).send({ error: 'not_found' });
      const scope = { workspaceId: row.workspace_id, projectId: row.project_id, userId: req.auth.user.id, role: req.auth.user.role };
      if (!(await team.can(scope, 'jobs.view'))) return reply.code(403).send(team.denied('jobs.view', 'Plan takeoff'));
      const f = await pageFile(scope, { page_id: pid, kind });
      if (!f) return reply.code(404).send({ error: 'not_found' });
      return reply.header('Content-Type', f.mime).header('Cache-Control', 'private, max-age=3600').header('X-Content-Type-Options', 'nosniff').send(fs.createReadStream(f.abs));
    });
  }
  // The measure as CSV (store measureCsv: MEASURE_KEYS header + totals, then one line per facet). Same scope rule as the PDF.
  app.get('/field/measure/:id.csv', { preHandler: auth }, async (req, reply) => {
    const row = await measureRow(req);
    if (!row) return reply.code(404).send({ error: 'not_found' });
    const id = Number(row.id);
    if (!(await team.can({ workspaceId: row.workspace_id, projectId: row.project_id, userId: req.auth.user.id }, 'jobs.view'))) return reply.code(403).send(team.denied('jobs.view', 'Roof measure'));
    const csv = await measureCsv({ workspaceId: row.workspace_id, projectId: row.project_id, userId: req.auth.user.id }, id);
    return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', `attachment; filename="Measure-${id}.csv"`).header('Cache-Control', 'private, no-store').send(csv);
  });
  // Lane G (RX-w7-24): the Measurements list as one CSV, with the same filters as the page. Same scope rule as the PDF; an
  // assigned-only login gets only the measures of the jobs it may see (listAllMeasures applies that filter).
  app.get('/field/measures.csv', { preHandler: auth }, async (req, reply) => {
    const project = await ownedProject(req.auth.workspace.id, Number(req.query.project || req.cookies?.rh_project) || null).catch(() => null);
    if (!project) return reply.code(404).send({ error: 'not_found' });
    const scope = { workspaceId: req.auth.workspace.id, projectId: project.id, userId: req.auth.user.id };
    if (!(await team.can(scope, 'jobs.view'))) return reply.code(403).send(team.denied('jobs.view', 'Roof measures'));
    const rows = await listAllMeasures(scope, { status: req.query.status, type: TYPE_KEYS.includes(req.query.type) ? req.query.type : '', q: req.query.q, limit: 200 });
    return reply.header('Content-Type', 'text/csv; charset=utf-8').header('Content-Disposition', 'attachment; filename="Measurements.csv"').header('Cache-Control', 'private, no-store').send(listCsv(rows));
  });
}
