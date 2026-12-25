// Video Editor — the render engine (Dec 25, 2026): a timeline becomes one
// MP4 through ffmpeg, the same binary the fleet already shells out to.
// The plan builder is pure (timeline + resolved file paths → argv), so the
// composition is testable without touching a disk; the executor is a thin
// spawn. Renders run as jobs (registerJob 'video/render', src/jobs.js):
// queue_render writes the row + the job, the worker claims the row and
// walks it queued → running → done/failed. Nothing here publishes or
// posts — a finished render is a file in the project's pipeline, and the
// existing Shorts flow decides what happens to it next.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerJob } from '../jobs.js';
import * as files from '../field/files.js';
import * as store from './store.js';

const FONT_CANDIDATES = [
  // The hosted runtime has no system fonts; a font dropped in the storage
  // dir's .bin (or ~/bin) by the operator wins there — the storage dir is
  // the one path the app process is guaranteed to see (its media live
  // there), which a bare $HOME is not under the host's process isolation.
  path.join(files.storageDir(), '.bin', 'DejaVuSans-Bold.ttf'),
  path.join(files.storageDir(), '.bin', 'DejaVuSans.ttf'),
  path.join(os.homedir(), 'bin', 'DejaVuSans-Bold.ttf'),
  path.join(os.homedir(), 'bin', 'DejaVuSans.ttf'),
  '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
  '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  '/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf',
];
export function findFont() {
  for (const f of FONT_CANDIDATES) { try { fs.accessSync(f); return f; } catch { /* next */ } }
  return null;
}

const s3 = (ms) => (ms / 1000).toFixed(3);
const escText = (t) => String(t).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'").replace(/%/g, '\\%');

// buildRenderPlan({clips, texts, audios, aspect, outputPath, fontPath})
//   clips:  [{path, in_ms, out_ms}] in timeline order
//   texts:  [{start_ms, end_ms, text, style}]
//   audios: [{path, in_ms, out_ms, gain_db}] — when present, this track
//           replaces the clips' own audio; when absent, clip audio is
//           trimmed and concatenated alongside the video.
// Returns {args, durationMs}. Pure.
export function buildRenderPlan({ clips, texts = [], audios = [], aspect = '16:9', outputPath, fontPath = null } = {}) {
  if (!Array.isArray(clips) || !clips.length) throw new Error('a render needs at least one video clip');
  const dim = store.ASPECTS[aspect];
  if (!dim) throw new Error(`unknown aspect '${aspect}'`);
  const inputs = [];
  const filters = [];
  clips.forEach((c, i) => {
    inputs.push('-i', c.path);
    filters.push(`[${i}:v]trim=start=${s3(c.in_ms)}:end=${s3(c.out_ms)},setpts=PTS-STARTPTS,scale=${dim.w}:${dim.h}:force_original_aspect_ratio=decrease,pad=${dim.w}:${dim.h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30[v${i}]`);
  });
  const keepClipAudio = !audios.length;
  if (keepClipAudio) {
    clips.forEach((c, i) => {
      filters.push(`[${i}:a]atrim=start=${s3(c.in_ms)}:end=${s3(c.out_ms)},asetpts=PTS-STARTPTS[a${i}]`);
    });
  }
  const concatIn = clips.map((_, i) => `[v${i}]${keepClipAudio ? `[a${i}]` : ''}`).join('');
  filters.push(`${concatIn}concat=n=${clips.length}:v=1:a=${keepClipAudio ? 1 : 0}[vcat${keepClipAudio ? '][acat' : ''}]`);
  let audioOut = keepClipAudio ? '[acat]' : null;
  if (audios.length) {
    const base = clips.length;
    audios.forEach((a, j) => {
      inputs.push('-i', a.path);
      filters.push(`[${base + j}:a]atrim=start=${s3(a.in_ms)}:end=${s3(a.out_ms)},asetpts=PTS-STARTPTS,volume=${Number(a.gain_db || 0)}dB[au${j}]`);
    });
    const parts = audios.map((_, j) => `[au${j}]`).join('');
    if (audios.length > 1) { filters.push(`${parts}concat=n=${audios.length}:v=0:a=1[acat]`); audioOut = '[acat]'; }
    else audioOut = '[au0]';
  }
  let videoLabel = '[vcat]';
  if (texts.length && fontPath) {
    const draws = texts.map((t) => {
      const card = t.style === 'card';
      return `drawtext=fontfile='${fontPath}':text='${escText(t.text)}':fontsize=${card ? 44 : 34}:fontcolor=white:borderw=2:bordercolor=black@0.7:${card ? 'x=(w-text_w)/2:y=(h-text_h)/2' : 'x=(w-text_w)/2:y=h-(text_h*2)'}:enable='between(t,${s3(t.start_ms)},${s3(t.end_ms)})'`;
    });
    filters.push(`[vcat]${draws.join(',')}[vout]`);
    videoLabel = '[vout]';
  }
  const args = [...inputs, '-filter_complex', filters.join(';'), '-map', videoLabel];
  if (audioOut) args.push('-map', audioOut);
  // -threads 1 is load-bearing on the hosted runtime: its per-process
  // thread cap makes threaded libx264 fail with "Invalid argument" on
  // frames taller than ~1024px (proven on the production host, Dec 25,
  // 2026: 720x1280 and 1080x1080 fail threaded, pass single-threaded).
  // Renders are short and queued; correctness beats encode speed here.
  args.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', '-threads', '1', '-y', outputPath);
  let durationMs = 0;
  for (const c of clips) durationMs += c.out_ms - c.in_ms;
  for (const t of texts) durationMs = Math.max(durationMs, t.end_ms);
  return { args, durationMs };
}

// Binary resolution: FFMPEG_PATH / FFPROBE_PATH env first, then a static
// binary in the storage dir's .bin, then ~/bin, then the bare name on
// PATH. The hosted runtime ships no ffmpeg on PATH — production carries a
// static build in <storage>/.bin (the storage dir is the one path the app
// process is guaranteed to see; $HOME is not, under the host's isolation).
const resolvedBins = {};
export function resolveBin(name) {
  if (resolvedBins[name]) return resolvedBins[name];
  const envPath = process.env[name === 'ffmpeg' ? 'FFMPEG_PATH' : 'FFPROBE_PATH'];
  const candidates = [envPath, path.join(files.storageDir(), '.bin', name), path.join(os.homedir(), 'bin', name), name].filter(Boolean);
  resolvedBins[name] = candidates.find((c) => c === name || fs.existsSync(c)) || name;
  return resolvedBins[name];
}

function run(cmd, args, { timeoutMs = 600000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => { err = (err + d.toString()).slice(-4000); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${cmd} timed out after ${timeoutMs}ms`)); }, timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(err);
      else reject(new Error(`${cmd} exited ${code}: ${err.split('\n').filter(Boolean).slice(-3).join(' | ')}`));
    });
  });
}

export async function probeDurationMs(filePath) {
  try {
    const out = await new Promise((resolve, reject) => {
      const child = spawn(resolveBin('ffprobe'), ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath], { stdio: ['ignore', 'pipe', 'pipe'] });
      let buf = '';
      child.stdout.on('data', (d) => { buf += d.toString(); });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve(buf) : reject(new Error(`ffprobe exited ${code}`))));
    });
    const sec = Number(out.trim());
    return Number.isFinite(sec) && sec > 0 ? Math.round(sec * 1000) : null;
  } catch { return null; }
}

// One render, end to end. Throws with the reason on any failure; the job
// handler turns that into the failed row.
export async function processRender(renderId, { ffmpeg, scope } = {}) {
  if (!scope?.workspaceId || !scope?.projectId) throw new Error('processRender needs the render scope (the job carries it)');
  const claimed = await store.claimRender(scope, renderId);
  if (!claimed) return { skipped: 'not queued (already claimed or finished)' };
  try {
    const project = await store.getProject(scope, claimed.video_project_id);
    if (!project) throw new Error('the video project no longer exists');
    if (!project.timeline || !project.timeline.tracks?.length) throw new Error('the project has no timeline to render');
    const byId = new Map(project.media.map((m) => [m.id, m]));
    const resolve = (mediaId) => {
      const media = byId.get(mediaId);
      if (!media) throw new Error(`timeline references media ${mediaId}, which is not in the project bin`);
      const p = store.resolveMediaPath(media);
      if (!p) throw new Error(`media '${media.name || media.id}' has no file on this host (source: ${media.source_type})`);
      return p;
    };
    const tracks = Object.fromEntries(project.timeline.tracks.map((t) => [t.type, t.clips]));
    const clips = (tracks.video || []).map((c) => ({ path: resolve(c.media_id), in_ms: c.in_ms, out_ms: c.out_ms }));
    const audios = (tracks.audio || []).map((c) => ({ path: resolve(c.media_id), in_ms: c.in_ms, out_ms: c.out_ms, gain_db: c.gain_db || 0 }));
    const texts = tracks.text || [];
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'rh-video-render-'));
    try {
      const outputPath = path.join(tmp, 'render.mp4');
      const fontPath = findFont();
      if (texts.length && !fontPath) throw new Error('the timeline has text clips but no font is available on this host to burn them with');
      const plan = buildRenderPlan({ clips, texts, audios, aspect: project.aspect, outputPath, fontPath });
      await run(ffmpeg || resolveBin('ffmpeg'), plan.args);
      const buffer = await fsp.readFile(outputPath);
      if (!buffer.length) throw new Error('ffmpeg produced an empty file');
      const stored = await files.putBytes({ workspaceId: scope.workspaceId, projectId: scope.projectId }, buffer);
      const probed = await probeDurationMs(outputPath);
      const done = await store.completeRender(scope, renderId, { output_key: stored.storage_key, duration_ms: probed ?? plan.durationMs });
      return { done: true, result: { render_id: renderId, output_key: stored.storage_key, duration_ms: done?.duration_ms ?? plan.durationMs } };
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  } catch (e) {
    await store.failRender(scope, renderId, e.message).catch(() => {});
    throw e;
  }
}

let registered = false;
export function registerVideoRenderJob() {
  if (registered) return;
  registered = true;
  registerJob('video/render', async (job) => {
    const renderId = Number(job.payload?.renderId);
    if (!renderId) return { done: true, result: { skipped: 'no renderId in payload' } };
    // The job itself carries the scope: jobs.workspace_id + payload.projectId.
    const scope = { workspaceId: Number(job.workspace_id), projectId: Number(job.payload?.projectId) };
    const out = await processRender(renderId, { scope });
    return out?.done ? out : { done: true, result: out };
  });
}
