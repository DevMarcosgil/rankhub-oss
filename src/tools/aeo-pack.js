// G-05 GBP-first AEO measurement pack (Dec 27, 2026): ai/aeo-pack — the per-project AEO
// report that replaces generic "AI visibility" scoring with the four sources AI local
// answers are actually built from: GBP completeness, review velocity, citation consistency,
// and Search Console generative-AI performance (engine: src/seo/aeo-pack.js).
//
// Everything reads stored first-party data ($0): the GBP snapshot + rubric (Local), the
// reviews table, the latest listing check + directory tracker, and aeo_gsc_snapshots
// (migration 947). The one write is the GSC import: POST ?run=1&action=import-gsc with the
// gsc-generative-ai script's JSON in the `draft` field — the seam where a pull made under
// the owner's Google sign-in lands. No live Google call happens here: GBP consent and the
// Search Console pull are OWNER STEPS (see the G-05 gate pack).
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { latestSnapshot, gbpScoreForProject } from './local.js';
import { buildAeoPack, normalizeGscImport } from '../seo/aeo-pack.js';

function parseJson(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
}

export async function latestGscSnapshot(workspaceId, projectId) {
  try {
    return await one('SELECT * FROM aeo_gsc_snapshots WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT 1', [workspaceId, projectId]);
  } catch { return null; } // table lands with migration 947; pre-migration the pillar is unmeasured, not an error
}

export async function importGscSnapshot(workspaceId, projectId, userId, payload, domain) {
  const n = normalizeGscImport(payload, domain);
  const r = await q(
    'INSERT INTO aeo_gsc_snapshots (workspace_id, project_id, site_url, window_start, window_end, ai_clicks, ai_impressions, overall_clicks, overall_impressions, share_clicks, share_impressions, pages, baseline, imported_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    [workspaceId, projectId, n.siteUrl, n.windowStart, n.windowEnd, n.aiClicks, n.aiImpressions, n.overallClicks, n.overallImpressions, n.shareClicks, n.shareImpressions, JSON.stringify(n.pages), n.baseline ? JSON.stringify(n.baseline) : null, userId ?? null],
  );
  return { id: Number(r.insertId), ...n };
}

registerTool('ai/aeo-pack', async ({ req, workspace, project, user, input }) => {
  if (!project) return { state: 'empty', message: 'Create a project first. The AEO pack is measured per business (project).', actions: [{ label: 'New project', href: '/projects/new' }] };
  const query = req?.query || {};
  let notice = null;

  if (input?.run && String(query.action || '') === 'import-gsc') {
    if (!input.draft) notice = 'Nothing to import: paste the gsc-generative-ai JSON output into the import field.';
    else {
      try {
        const saved = await importGscSnapshot(workspace.id, project.id, user?.id, input.draft, project.domain);
        notice = `Imported the generative-AI pull for ${saved.siteUrl || project.domain} (${saved.windowStart || '?'}..${saved.windowEnd || '?'}): ${saved.aiImpressions} AI impressions, ${saved.aiClicks} AI clicks.`;
      } catch (e) { notice = `GSC import failed: ${e.message}`; }
    }
  }

  const snap = await latestSnapshot(project.id);
  const gbp = snap?.data?.profile ? await gbpScoreForProject(workspace, project, snap) : null;
  const reviews = await q('SELECT rating, review_time, owner_answer, replied FROM reviews WHERE project_id = ? ORDER BY review_time DESC LIMIT 500', [project.id]).catch(() => []);
  const lastCheck = await one('SELECT run_at, results FROM listing_checks WHERE project_id = ? ORDER BY id DESC LIMIT 1', [project.id]).catch(() => null);
  const listingSummary = lastCheck ? (parseJson(lastCheck.results)?.summary || null) : null;
  const trackerRows = await q('SELECT status, COUNT(*) AS n FROM directory_tracker WHERE workspace_id = ? AND project_id = ? GROUP BY status', [workspace.id, project.id]).catch(() => []);
  const tracker = trackerRows.length ? {
    tracked: trackerRows.reduce((s, r) => s + Number(r.n || 0), 0),
    live: Number(trackerRows.find((r) => r.status === 'live')?.n || 0),
  } : null;
  const gscRow = await latestGscSnapshot(workspace.id, project.id);
  const pack = buildAeoPack({ gbp, reviews, citations: { listingSummary, tracker }, gsc: gscRow });

  const tables = pack.pillars.map((p) => ({
    title: `${p.title} — ${p.status}`,
    columns: [{ key: 'label', label: 'Metric' }, { key: 'value', label: 'Value', align: 'right' }],
    rows: p.metrics.length ? p.metrics : [{ label: 'Status', value: 'unmeasured' }],
    note: p.headline,
  }));
  const gscPillar = pack.pillars.find((p) => p.key === 'gsc');
  if (gscPillar?.pages?.length) {
    tables.push({
      title: 'Pages appearing in generative-AI results (28d window of the imported pull)',
      columns: [{ key: 'page', label: 'Page' }, { key: 'clicks', label: 'Clicks', align: 'right' }, { key: 'impressions', label: 'Impressions', align: 'right' }, { key: 'ctr', label: 'CTR', align: 'right' }],
      rows: gscPillar.pages.map((p) => ({ page: p.page, clicks: p.clicks, impressions: p.impressions, ctr: p.ctr == null ? '—' : `${Math.round(p.ctr * 1000) / 10}%` })),
      note: 'The generative-AI scope returns no query dimension and no position — Google does not offer them. AI figures are a subset of overall Search Console totals, never added to them.',
    });
  }
  if (pack.nextActions.length) {
    tables.push({
      title: 'Next actions (in pillar order — GBP first, it is the #1 AI citation source)',
      columns: [{ key: 'pillar', label: 'Pillar' }, { key: 'fix', label: 'Fix' }],
      rows: pack.nextActions,
    });
  }

  return {
    state: pack.measuredCount ? 'ok' : 'empty',
    message: notice || (pack.measuredCount ? undefined : 'Nothing measured yet for this project. Fetch the GBP profile and reviews, run a listing check, and import a Search Console generative-AI pull — each pillar below names its own first step.'),
    kpis: pack.pillars.map((p) => ({ label: p.title, value: p.status === 'measured' ? p.metrics[0]?.value ?? 'measured' : '—', sub: p.headline })),
    tables,
    view: 'ai-aeo-pack',
    extra: { pack },
    source: { name: 'RankHub database (gbp_snapshots + rubric, reviews, listing_checks, directory_tracker, aeo_gsc_snapshots)', fetchedAt: new Date(), cost: 0, cached: true },
    computed: 'Four pillars, four sources, no blended score. GBP completeness = the Local rubric over the latest profile snapshot (unknown checks excluded). Review velocity = reviews fetched for this project: counts in the last 28 / prior 28 days, average rating, owner reply rate; alerts at the 4.5-star consumer floor and under one review a week (BrightLocal LCRS 2026). Citation consistency = matching / found in the latest listing check plus live / tracked in the directory tracker. Generative AI = the latest imported Search Console pull (scope=generativeAi, page dimension only; AI is a subset of overall, never summed). Import: POST ?run=1&action=import-gsc with the pull JSON in the draft field. Evidence: GBP = 28.6% of AI local citations (BrightLocal, Aug 2026); Google measures AI visibility in the Search Console generative-AI report (Search Central, Jul 10, 2026).',
  };
});
