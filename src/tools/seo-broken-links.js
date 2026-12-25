// SEO > Broken Links (OSS track, 2026-10-05). Linkinator in a guarded worker thread (src/engines/broken-links.js).
// GET shows the last report (or that one is running); only POST action=run (the Run button) queues a check. $0: our own
// fetches, no paid API. Running needs the workspace 'run' scope (owner, admin, member).
import { registerTool } from './registry.js';
import { can } from '../security.js';
import * as bl from '../engines/broken-links.js';

const source = (fetchedAt) => ({ name: 'Own crawler (Linkinator 7.6.1, RankHubBot)', fetchedAt: fetchedAt || new Date().toISOString(), cost: 0 });
const COMPUTED = `Starts at the project's home page plus the pages of the latest site audit, and checks pages in batches of ${bl.CHUNK.pagesPerPass} as a background job: every link, image and script on a page is checked once, and each same-site page it links to joins the queue (up to ${bl.CHUNK.maxPages} pages and ${bl.CHUNK.maxLinks} links, ${bl.LIMITS.perRequestMs / 1000} s per request). The job saves its progress and continues on the next run, so a large site is checked in full instead of stopping at a time limit. A link is broken when it answers 4xx/5xx or cannot be reached. Links to private, loopback or internal addresses are refused, not fetched. Cost: $0 (our own fetches).`;

// Live defect 2026-10-12: name the limit that actually stopped the check, never the current CHUNK constants by default.
const STOP_TEXT = {
  pages: () => `the queue reached the ${bl.CHUNK.maxPages}-page limit`,
  links: () => `a batch reached the ${bl.CHUNK.maxLinks}-link limit`,
  time: () => 'some links were skipped when a batch ran out of time',
  broken_cap: () => 'it stopped listing at 500 broken links',
};
export function partialNote(r) {
  if (r.passes == null) return `Partial: this report is from the older single-crawl check (${r.pages || 0} pages, ${r.checked || 0} links; it stopped at its 100-URL cap, which counted images and scripts too). Run the check again for a full batched check.`;
  const why = (r.truncated_reasons || []).filter((k) => STOP_TEXT[k]).map((k) => STOP_TEXT[k]());
  return `Partial: ${why.length ? why.join('; ') : 'the check did not reach every page'}. Fix these, then run again.`;
}

registerTool('seo/broken-links', async ({ req, workspace, project }) => {
  if (!project) return { state: 'empty', message: 'Create a project first. Broken Links crawls the project domain.', actions: [{ label: 'New project', href: '/projects/new' }] };
  const base = `/seo/broken-links?project=${project.id}`;
  const runAction = { label: 'Run check ($0)', href: `${base}&action=run&run=1`, method: 'post' };
  if (req.method === 'POST' && String(req.query.action || '') === 'run') {
    if (!can(req.auth, 'run')) return { state: 'error', statusCode: 403, message: 'Your role cannot start checks (run).' };
    let id;
    try { id = await bl.enqueueCheck(workspace.id, project); } catch (e) { return { state: 'error', statusCode: 400, message: e.message }; }
    return { state: 'collecting', message: `Check queued as job #${id}. The job runner picks it up within a minute; large sites take several runs (progress shows here). Refresh to see the report.`, actions: [{ label: 'Refresh', href: base }], source: source(), computed: COMPUTED, extra: { job_id: id } };
  }
  const { active, done } = await bl.latest(workspace.id, project.id);
  if (active) return { state: 'collecting', message: `Check job #${active.id} is ${active.state}${active.progress ? `: ${active.progress.pages} of ${active.progress.queued} pages checked so far` : ''}. It continues in the background; refresh in a minute.`, actions: [{ label: 'Refresh', href: base }], source: source(), computed: COMPUTED };
  if (!done) return { state: 'empty', message: `No check yet. Run one to crawl ${bl.startUrlFor(project)} for broken links. Cost: $0 (our own fetches).`, actions: [runAction], source: source(), computed: COMPUTED };
  if (done.state === 'failed' || !done.result) return { state: 'error', message: `The last check failed: ${String(done.last_error || 'unknown error').slice(0, 200)}`, actions: [runAction], source: source(), computed: COMPUTED };
  const r = done.result;
  if (r.error && !r.checked) return { state: 'error', message: `The last check could not run: ${r.error}`, actions: [runAction], source: source(r.finished_at), computed: COMPUTED };
  const rows = (r.broken || []).map(b => ({ url: b.url, status: b.status || null, reason: b.error || (b.status ? `HTTP ${b.status}` : 'unreachable'), found_on: b.parent }));
  return {
    state: 'ok',
    verdict: rows.length ? { label: `${rows.length} broken`, tone: rows.length > 10 ? 'bad' : 'warn', why: 'Fix or remove each one; a 404 on your own site is the first to fix.' } : { label: 'No broken links', tone: 'good' },
    kpis: [
      { label: 'Broken', value: rows.length },
      { label: 'Links checked', value: r.checked || 0 },
      { label: 'Pages crawled', value: r.pages || 0 },
      { label: 'Refused (private)', value: (r.refused || []).length },
      { label: 'Took', value: `${Math.round((r.duration_ms || 0) / 1000)} s` },
    ],
    tables: [{ title: 'Broken links', columns: [{ key: 'url', label: 'Link' }, { key: 'status', label: 'Status', kind: 'int' }, { key: 'reason', label: 'Why' }, { key: 'found_on', label: 'Found on' }], rows,
      note: r.truncated ? partialNote(r) : `Complete: ${r.pages || 0} pages checked${r.passes ? ` in ${r.passes} batch${r.passes === 1 ? '' : 'es'}` : ''}.` }],
    actions: [runAction],
    source: source(r.finished_at),
    computed: COMPUTED,
    extra: { report: { url: r.url, truncated: !!r.truncated, refused: r.refused || [], finished_at: r.finished_at || null } },
  };
}, { cost: 'local' });
