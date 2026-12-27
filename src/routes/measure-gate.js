// The measure accuracy gate, inside the app (owner only). Production MySQL is localhost-only, so scripts/measure-gate.mjs cannot
// reach it; this page runs the same runGate() from the signed-in owner's workspace.
//   GET  /field/measure/gate   the upload form
//   POST /field/measure/gate   multipart: `benchmarks` (JSON, max 256 KB) + `dry_run` (checked by default)
// The uploaded file lives in memory for the request and is never stored: not on disk, not in the database, not in a log (the
// request log keeps method and path only). The report shows benchmark ids, measure ids and numbers; the address is dropped at
// parse time. No docs/measure file is written from here (runGate writeReport:false). Gate rules are src/field/measure-gate.js.
import { q } from '../db.js';
import { consumeRateLimit } from '../security.js';
import { isUpload } from '../field/files.js';
import { parseBenchmarks, runGate, REQUIRED } from '../field/measure-gate.js';
import { recordGateRun } from '../field/estimator-gate.js';

export const MAX_BENCHMARK_BYTES = 256 * 1024;

export default async function measureGateRoutes(app) {
  const isOwner = req => req.auth?.kind === 'session' && req.auth.user?.role === 'owner';
  const deny = (req, reply) => {
    if (!req.auth) { reply.code(401).send({ error: 'authentication_required' }); return true; }
    if (isOwner(req)) return false;
    reply.code(403).send({ error: 'owner_required', message: 'Only the workspace owner can run the measure accuracy gate.' });
    return true;
  };
  const render = async (req, reply, extra = {}) => {
    const projects = await q('SELECT id, name, domain FROM projects WHERE workspace_id = ? ORDER BY id', [req.auth.workspace.id]);
    reply.header('Cache-Control', 'private, no-store');
    return reply.page('field/measure-gate.ejs', { title: 'Measure accuracy gate', auth: req.auth, projects, project: projects[0] || null, embed: false,
      required: REQUIRED, maxKb: MAX_BENCHMARK_BYTES / 1024, error: '', result: null, dryRun: true, ...extra });
  };

  app.get('/field/measure/gate', async (req, reply) => (deny(req, reply) ? reply : render(req, reply)));

  app.post('/field/measure/gate', async (req, reply) => {
    if (deny(req, reply)) return reply;
    if (!(await consumeRateLimit(`measure-gate:${req.auth.workspace.id}`, { limit: 20, seconds: 900 }))) {
      reply.code(429).header('Retry-After', '900');
      return render(req, reply, { error: 'Please wait a few minutes before running the gate again.' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const dryRun = body.dry_run !== undefined && body.dry_run !== '' && body.dry_run !== 'off' && body.dry_run !== '0' && body.dry_run !== 'false';
    const fail = (code, message) => { reply.code(code); return render(req, reply, { error: message, dryRun }); };
    const file = body.benchmarks;
    if (!isUpload(file) || !file.buffer.length) return fail(400, 'Choose the benchmarks JSON file to upload.');
    if (file.buffer.length > MAX_BENCHMARK_BYTES) return fail(413, `The benchmarks file is larger than ${MAX_BENCHMARK_BYTES / 1024} KB.`);
    let benchmarks;
    try { benchmarks = parseBenchmarks(file.buffer.toString('utf8')); } catch (e) { return fail(400, e.message); }
    const out = await runGate({ benchmarks, workspaceId: req.auth.workspace.id, dryRun, writeReport: false });
    // G-12 (migration 944): every run is recorded, so the gate's state and history are readable afterwards.
    await recordGateRun({ workspaceId: req.auth.workspace.id, runBy: req.auth.user?.id ?? null, source: 'upload', dryRun, result: out });
    return render(req, reply, { dryRun, result: { pass: out.pass, verified: out.verified, report: out.report, count: benchmarks.length } });
  });
}
