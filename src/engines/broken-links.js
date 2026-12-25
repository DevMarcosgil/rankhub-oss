// Broken Links (SEO > Broken Links, OSS track 2026-10-05). Runs Linkinator 7.6.1 (MIT, unmodified npm dependency) in a
// worker thread behind the SSRF guard in broken-links-guard.js, with hard caps: 100 same-site URLs, 2,000 other links,
// 90 s of crawling, 10 s per request, then the thread is terminated if it has not finished 20 s later. Free (our own
// fetches, $0) and only on an explicit Run: the page enqueues one `seo_broken_links` job per project (deduped) and the
// job runner does the work; the report is the job's result row. Nothing is sent anywhere else.
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { q, one } from '../db.js';
import { registerJob, enqueue } from '../jobs.js';
import { checkStartUrl } from './broken-links-guard.js';
import { USER_AGENT } from './crawler.js';

export const JOB = 'seo_broken_links';
export const LIMITS = { maxPages: 100, maxLinks: 2000, budgetMs: 90000, perRequestMs: 10000, concurrency: 8 };
const WORKER = fileURLToPath(new URL('./broken-links-worker.js', import.meta.url));

// Test fixture sites live on 127.0.0.1; that is allowed only inside the test runner, never from a request.
export const loopbackAllowed = () => process.env.NODE_ENV === 'test' && process.env.RANKHUB_LINKCHECK_ALLOW_LOOPBACK === '1';

export function runCheck(url, overrides = {}) {
  const opts = { ...LIMITS, ...overrides, url: checkStartUrl(url, { allowLoopback: loopbackAllowed() }).href, allowLoopback: loopbackAllowed(), userAgent: `${USER_AGENT} linkinator` };
  return new Promise((resolve, reject) => {
    const w = new Worker(WORKER, { workerData: opts });
    let settled = false;
    const kill = setTimeout(() => { if (settled) return; settled = true; w.terminate(); resolve({ url: opts.url, pages: 0, checked: 0, ok: 0, broken: [], refused: [], skipped_budget: 0, truncated: true, error: 'Stopped: the check ran past its time limit', duration_ms: opts.budgetMs + 20000 }); }, opts.budgetMs + 20000);
    kill.unref?.();
    w.once('message', (report) => { if (settled) return; settled = true; clearTimeout(kill); resolve(report); w.terminate(); });
    w.once('error', (e) => { if (settled) return; settled = true; clearTimeout(kill); reject(e); });
    w.once('exit', (code) => { if (settled) return; settled = true; clearTimeout(kill); reject(new Error(`link checker exited (${code})`)); });
  });
}

export const startUrlFor = (project) => `https://${String(project.domain || '').replace(/^https?:\/\//, '').replace(/\/+$/, '')}/`;

export async function enqueueCheck(workspaceId, project) {
  const url = checkStartUrl(startUrlFor(project)).href; // refuse before queueing
  return enqueue(JOB, { key: `broken-links:${project.id}`, projectId: project.id, url }, { workspaceId, dedupe: true });
}

export async function latest(workspaceId, projectId) {
  const active = await one('SELECT id, state, created_at, JSON_EXTRACT(payload, "$.progress") AS progress FROM jobs WHERE type=? AND workspace_id=? AND state IN ("queued","running") AND JSON_EXTRACT(payload, "$.projectId")=? ORDER BY id DESC LIMIT 1', [JOB, workspaceId, projectId]);
  const done = await one('SELECT id, state, result, last_error, updated_at FROM jobs WHERE type=? AND workspace_id=? AND state IN ("done","failed") AND JSON_EXTRACT(payload, "$.projectId")=? ORDER BY id DESC LIMIT 1', [JOB, workspaceId, projectId]);
  const parse = v => (v == null ? null : typeof v === 'object' ? v : JSON.parse(v));
  return { active: active ? { ...active, progress: parse(active.progress) } : null, done: done ? { ...done, result: parse(done.result) } : null };
}

// BUG-067: the check is a resumable background job instead of one 90-second crawl. Pages are checked in batches
// (non-recursive Linkinator passes); every same-site page a batch links to joins the queue, seeded with the pages of
// the project's latest site-audit crawl. Each job run works for up to LIMITS.budgetMs, saves its progress in the job
// payload and requeues itself; the report is written when the queue is empty (or CHUNK.maxPages is reached).
export const CHUNK = { pagesPerPass: 10, passBudgetMs: 45000, maxPages: 500, maxLinks: 5000 };

export function initState(url, seed = []) {
  const start = String(url).split('#')[0];
  let origin = null;
  try { origin = new URL(start).origin; } catch { /* checked by the guard */ }
  const queue = [start];
  for (const s of seed) { const u = String(s).split('#')[0]; if (origin && u.startsWith(origin) && !queue.includes(u) && queue.length < CHUNK.maxPages) queue.push(u); }
  return { url: start, queue, cursor: 0, checked: 0, ok: 0, broken: [], refused: [], checkedLinks: [], passes: 0, duration_ms: 0, truncated: false, truncated_reasons: [], error: null, startedAt: new Date().toISOString() };
}

export function mergePass(state, pages, r) {
  const st = { ...state };
  st.cursor = state.cursor + pages.length;
  st.passes = state.passes + 1;
  st.checked = state.checked + (r.checked || 0);
  st.ok = state.ok + (r.ok || 0);
  st.duration_ms = state.duration_ms + (r.duration_ms || 0);
  const seenBroken = new Set(state.broken.map((b) => b.url));
  st.broken = [...state.broken, ...(r.broken || []).filter((b) => !seenBroken.has(b.url) && (seenBroken.add(b.url), true))].slice(0, 500);
  st.refused = [...new Set([...state.refused, ...(r.refused || [])])].slice(0, 100);
  st.checkedLinks = [...new Set([...state.checkedLinks, ...(r.checkedUrls || [])])].slice(0, CHUNK.maxLinks);
  // Live defect 2026-10-12: record WHY the check is partial, so the page names the limit that actually stopped it.
  const reasons = new Set(state.truncated_reasons || []);
  const queued = new Set(state.queue);
  const queue = state.queue.slice();
  for (const f of r.found || []) { if (queued.has(f)) continue; if (queue.length >= CHUNK.maxPages) { st.truncated = true; reasons.add('pages'); break; } queued.add(f); queue.push(f); }
  st.queue = queue;
  if ((r.skipped_budget || 0) > 0 || (r.broken || []).length >= 500) st.truncated = true; // a batch ran out of time or hit the broken-row cap
  for (const why of r.stop || []) reasons.add(why);
  if ((r.skipped_budget || 0) > 0 && !(r.stop || []).length) reasons.add('time'); // an older worker without stop reasons
  if ((r.broken || []).length >= 500 || st.broken.length >= 500) reasons.add('broken_cap');
  st.truncated_reasons = [...reasons];
  if (r.error && !r.checked) st.error = r.error;
  return st;
}

export function reportOf(state) {
  return { url: state.url, pages: state.cursor, checked: state.checked, ok: state.ok, broken: state.broken, refused: state.refused, skipped_budget: 0, truncated: !!state.truncated, truncated_reasons: state.truncated_reasons || [], error: state.error, duration_ms: state.duration_ms, passes: state.passes, queued: state.queue.length, finished_at: new Date().toISOString() };
}

// One job run: batches until the queue is empty or the run's time is used up. `run` is injectable for tests.
export async function runChunk(state, { run = runCheck, untilMs = Date.now() + LIMITS.budgetMs, overrides = {} } = {}) {
  let st = state;
  while (st.cursor < st.queue.length) {
    const left = untilMs - Date.now();
    if (st.passes > state.passes && left < 5000) break; // at least one batch per run, then stop near the limit
    const pages = st.queue.slice(st.cursor, st.cursor + CHUNK.pagesPerPass);
    const r = await run(st.url, { ...overrides, paths: pages, skip: st.checkedLinks, budgetMs: Math.max(5000, Math.min(CHUNK.passBudgetMs, left)), maxLinks: CHUNK.maxLinks });
    st = mergePass(st, pages, r);
    if (st.error) break;
  }
  return { state: st, done: st.cursor >= st.queue.length || !!st.error };
}

async function seedPages(projectId) {
  if (!projectId) return [];
  const crawl = await one('SELECT id FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [projectId]).catch(() => null);
  if (!crawl) return [];
  return (await q('SELECT url FROM crawl_pages WHERE crawl_id = ? AND (status IS NULL OR status < 400) ORDER BY depth, id LIMIT ?', [crawl.id, CHUNK.maxPages]).catch(() => [])).map((r) => r.url);
}

registerJob(JOB, async (job) => {
  const state = job.payload.state || initState(job.payload.url, await seedPages(job.payload.projectId));
  const out = await runChunk(state, { untilMs: Date.now() + LIMITS.budgetMs }); // about one old-style check per run, then requeue
  if (out.done) return { done: true, result: reportOf(out.state), payload: { ...job.payload, state: undefined, progress: { pages: out.state.cursor, queued: out.state.queue.length, passes: out.state.passes } } };
  return { done: false, payload: { ...job.payload, state: out.state, progress: { pages: out.state.cursor, queued: out.state.queue.length, passes: out.state.passes } } };
});

