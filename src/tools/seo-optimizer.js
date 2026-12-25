// SEO Optimizer (2026-11-29): the action queue. Doctrine (Marcos): the SEO page is a true optimizer,
// not a statistics dashboard — every number arrives with its fix attached, fixes are generated as
// DRAFTS, and the owner approves before anything is applied anywhere. This page never publishes
// anything; it reads Search Console + the latest site crawl and ranks the work. Since 2026-11-30
// (Fix-it lane, SEO_FIXIT=1) the queue is also executable: one tap approves and applies a fix
// through the project's WordPress connection, verified by read-back (src/seo/fixit.js).
//
// Data: GSC query/page rows (Google connector, free) feed striking-distance, CTR and cannibalization
// actions; the latest done crawl feeds titles, internal-link counts and audit issues. Without the
// Google connector the crawl-based actions still render and the page says exactly what connecting adds.
import { directOwner } from '../launch/feature-panel.js';
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { connectionFor } from '../connections.js';
import { state as googleState, gscQuery } from '../integrations/google.js';
import { isConfigured as bingConfigured, bingStats } from '../integrations/bing.js';
import { buildQueue, shapeGenAi } from '../seo/optimizer.js';
import { buildReportExport } from '../seo/ai-fix-pack.js';
import { shapeFixPlanIssues } from '../seo/fix-plan-sheet.js';
import { syncFixActions, applyFixAction, STATE_LABELS } from '../seo/fixit.js';

const day = (d) => d.toISOString().slice(0, 10);

async function crawlInputs(workspaceId,projectId) {
  const crawl = await one(`SELECT c.id FROM projects p JOIN crawls c ON c.project_id=p.id
    AND (c.workspace_id=p.workspace_id OR c.workspace_id IS NULL)
    WHERE p.workspace_id=? AND p.id=? AND c.state='done' ORDER BY c.id DESC LIMIT 1`,[workspaceId,projectId]);
  if (!crawl) return { titles: {}, inlinks: [], issues: [] };
  const pages = await q('SELECT url, title, meta_description FROM crawl_pages WHERE crawl_id = ? AND status = 200', [crawl.id]);
  const titles = {};
  for (const p of pages) titles[p.url] = { title: p.title || null, description: p.meta_description || null };
  const linkRows = await q('SELECT to_url AS page, COUNT(*) AS n FROM crawl_links WHERE crawl_id = ? AND internal = 1 GROUP BY to_url', [crawl.id]);
  const counts = new Map(linkRows.map((r) => [r.page, Number(r.n)]));
  const inlinks = pages.map((p) => ({ page: p.url, inlinks: counts.get(p.url) || 0 }));
  const issues = await q('SELECT rule_id AS ruleId, severity, url, detail FROM crawl_issues WHERE crawl_id = ? LIMIT 500', [crawl.id]);
  return { titles, inlinks, issues, measured:true };
}

async function gscInputs(workspaceId, projectId) {
  const end = new Date(Date.now() - 3 * 86400000);
  const start = new Date(end.getTime() - 27 * 86400000);
  const range = { startDate: day(start), endDate: day(end) };
  const [qp, pg] = await Promise.all([
    gscQuery(workspaceId, { ...range, dimensions: ['query', 'page'], rowLimit: 1000 }, { projectId }),
    gscQuery(workspaceId, { ...range, dimensions: ['page'], rowLimit: 250 }, { projectId }),
  ]);
  // AISEO-027: generative-AI appearances from the same property (searchAppearance dimension).
  // Each read is guarded on its own: a property the 2026 rollout has not reached, or an API that
  // rejects the appearance filter, yields supported=false and the page says so — never a guess.
  let genAi = shapeGenAi([], []);
  try {
    const ap = await gscQuery(workspaceId, { ...range, dimensions: ['searchAppearance'], rowLimit: 50 }, { projectId }).catch(() => ({ rows: [] }));
    let aiRows = [];
    try {
      const f = await gscQuery(workspaceId, { ...range, dimensions: ['query', 'page'], rowLimit: 100, dimensionFilterGroups: [{ filters: [{ dimension: 'searchAppearance', operator: 'equals', expression: 'AI_OVERVIEW' }] }] }, { projectId });
      aiRows = f.rows || [];
    } catch { /* appearance filter not supported on this property yet */ }
    genAi = shapeGenAi(ap.rows || [], aiRows);
  } catch { /* appearance read unavailable; classic queue unaffected */ }
  return {
    queryPages: (qp.rows || []).map((r) => ({ query: r.query, page: r.page, clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position })),
    pages: (pg.rows || []).map((r) => ({ page: r.page, clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position })),
    genAi,
    siteUrl: qp.siteUrl || pg.siteUrl || null,
  };
}

const fixText = (a) => {
  const f = a.fix || {};
  if (f.kind === 'title-meta-draft') {
    return [
      f.currentTitle ? `Current title: ${f.currentTitle}` : null,
      ...(f.draftTitles || []).map((t) => `Draft title: ${t}`),
      f.draftMeta ? `Draft meta: ${f.draftMeta}` : null,
      f.note || null,
    ].filter(Boolean).join('\n');
  }
  return [f.draft, f.note].filter(Boolean).join('\n');
};

registerTool('seo/optimizer', async (ctx) => {
  const { workspace, project } = ctx;
  if (!project) return { state: 'empty', message: 'Pick a project: the optimizer works one site at a time.' };
  const brand = project.name || project.domain || '';
  const crawl = await crawlInputs(workspace.id,project.id).catch(() => ({ titles: {}, inlinks: [], issues: [], unavailable:true }));

  let gsc = { queryPages: [], pages: [], genAi: shapeGenAi([], []), siteUrl: null };
  let googleNote = null;
  try {
    const st = await googleState(workspace.id, project.id);
    if (st.connected && st.gsc) gsc = await gscInputs(workspace.id, project.id);
    else googleNote = st.needs?.how || 'Connect Google (Traffic → Get Started) to add Search Console actions: striking-distance keywords, CTR rewrites and cannibalization.';
  } catch (e) { googleNote = `Search Console read failed: ${e.message}`; }

  // Bing Webmaster (free, first-party): same queue, Bing-tagged rows. A key that is set but whose
  // account has not verified this site answers NotAuthorized — the KPI says exactly that.
  let bing = { queryPages: [], pages: [] };
  let bingKpi = { label: 'Bing Webmaster', value: 'not configured', sub: 'set BING_WEBMASTER_API_KEY and verify the site in Bing Webmaster Tools' };
  if (project.domain && bingConfigured()) {
    try {
      const s = await bingStats(project.domain);
      bing = { queryPages: s.queryPages, pages: s.pages };
      const clicks = s.traffic.reduce((n, r) => n + r.clicks, 0);
      const impressions = s.traffic.reduce((n, r) => n + r.impressions, 0);
      bingKpi = { label: 'Bing Webmaster', value: 'connected', sub: `${s.site} · ${clicks} clicks / ${impressions} impressions over ${s.days} reported days` };
    } catch (e) {
      bingKpi = e.code === 'not_authorized'
        ? { label: 'Bing Webmaster', value: 'key set — site not authorized', sub: 'Bing answered NotAuthorized: verify this site in the Bing Webmaster account that owns the API key' }
        : { label: 'Bing Webmaster', value: 'read failed', sub: String(e.message || e).slice(0, 140) };
    }
  }

  const topPages = [...gsc.pages].sort((a, b) => b.impressions - a.impressions).map((p) => p.page);
  const actions = buildQueue({
    queryPages: gsc.queryPages, pages: gsc.pages, titles: crawl.titles,
    inlinks: crawl.inlinks, topPages, issues: crawl.issues, brand,
    genAi: gsc.genAi,
    bingQueryPages: bing.queryPages, bingPages: bing.pages,
  });
  const aiImpressions = (gsc.genAi?.appearances || []).reduce((n, a) => n + a.impressions, 0);
  const totalGain = actions.reduce((n, a) => n + a.gain, 0);
  const aiFixPack = buildReportExport(project, {
    report: 'website',
    reportNote: crawl.unavailable ? 'Crawl data is unavailable. Reload the optimizer before acting.'
      : !crawl.measured ? 'No completed crawl is available. Review connected sources or run Site Audit.' : '',
    websiteFixes: actions.map(a => ({
      priority: a.rank, url: a.page, issue: a.title, current: a.why, recommended: fixText(a),
    })),
  });

  // Fix-it (SEO_FIXIT=1, migration 581): the same queue, executable. Actions are registered in
  // seo_fix_actions by fingerprint; a POST with fixit=apply is the owner's one-tap approve — it
  // applies through the project's WordPress connection and the row is marked done only when the
  // change reads back from the live site (src/seo/fixit.js). With the flag off nothing here runs
  // and the page is exactly the draft-only optimizer it was before.
  let fixit = null;
  let flash = crawl.unavailable ? 'Crawl data is unavailable. Reload before acting on this queue.' : '';
  const auth=ctx.req?.auth;
  const owner=directOwner(auth);
  if (config.seo.fixit && !crawl.unavailable) {
    const wp = connectionFor('wordpress');
    // This legacy action queue changes posts directly. A saved draft
    // connection alone must never unlock live pushes.
    const site = wp && owner && process.env.SEO_WP_PUSH_ENABLED==='1' && project.domain
      ? await one(`SELECT site_url FROM seo_site_connections
          WHERE workspace_id=? AND project_id=? AND adapter_type='wordpress_rest' AND push_enabled=1`,
          [workspace.id,project.id]).catch(()=>null) : null;
    const pushAllowed=!!site && site.site_url.replace(/\/+$/,'')===wp.url.replace(/\/+$/,'');
    const current=()=>syncFixActions(workspace.id,project.id,actions,ctx.user?.id || null);
    let items;
    try {
      items=await current();
      if (ctx.input?.run && String(ctx.req?.query?.fixit || '') === 'apply') {
        const body=ctx.req.body;
        const selected=items.find(item=>item.fp===body?.fp);
        if (!pushAllowed || ctx.req.method!=='POST' || body?.fixit!=='apply' || !selected) {
          flash='No changes sent. A direct owner, an enabled site and a current queue item are required.';
        } else {
          const r=await applyFixAction({workspaceId:workspace.id,projectId:project.id,fp:selected.fp,connection:wp,userId:auth.user.id});
          flash=r.message;
          items=await current();
        }
      }
    } catch (e) {
      ctx.req?.log?.warn({code:e.code},'Optimizer action status unavailable');
      flash='Action status is unavailable. Check WordPress and reload before retrying. The queue below is read-only.';
      items=[];
    }
    fixit = {
      enabled: true,
      wpConnected: !!wp, pushAllowed,
      items: items.map(({ fp, channel, plan, row, action }) => ({
        fp,
        title: action.title,
        channelLabel: channel.label,
        state: row.state,
        stateLabel: STATE_LABELS[row.state] || row.state,
        before: plan.before,
        after: plan.after,
        detail: row.state === 'draft_only' ? null : row.detail,
        draftOnlyReason: channel.draftOnlyReason,
        canApply: pushAllowed && ['proposed','failed'].includes(row.state),
      })),
    };
  }
  // Fix Plan sheet (SEO_FIX_ENGINE=1, migration 715): the 1-tap Draft → Dry-Run →
  // Push Live sheet over /api/seo/fix-plans/*. The sheet's generate call compiles THIS
  // project's latest crawl issues; shapeFixPlanIssues only renames ruleId→id and
  // attaches the title the same crawl recorded — the engine itself drops whatever it
  // cannot compile without inventing data. With the flag off no key is added to
  // extra and the page is exactly the optimizer it was before.
  let fixEngine = null;
  if (config.seo.fixEngine) {
    fixEngine = {
      enabled: true,
      // The Fix Engine plugin's live adapter is hard-disabled in this build.
      canPush:false, measured:!!crawl.measured,
      projectId: project.id,
      domain: project.domain || '',
      issues: shapeFixPlanIssues(crawl.issues, crawl.titles),
    };
  }
  return {
    view: 'optimizer',
    ...(flash ? { flash } : {}),
    extra: { aiFixPack, fixit, ...(fixEngine ? { fixEngine } : {}),
      nextStep:!project.domain && config.rosFullSuite.enabled && owner
        ? {href:'/ros/grow/launch?project='+project.id,label:'Build a private site and research the market'}
        : project.domain && !crawl.measured ? {href:'/seo/site-audit?project='+project.id,label:'Open Site Audit'} : null },
    state: actions.length ? 'ok' : 'empty',
    message: actions.length ? undefined : !project.domain ? 'Start with a business brief. Connect your domain when your website is ready.'
      : !crawl.measured ? 'No completed crawl is available. Run a site audit to check for improvements.'
      : 'No fixes surfaced from the available data. Review connected sources before treating the queue as complete.',
    kpis: [
      { label: 'Actions queued', value: actions.length, sub: 'ranked by estimated gain' },
      { label: 'Estimated upside', value: actions.length ? `~${totalGain} clicks/mo` : 'Unmeasured', sub: 'estimates — each row shows its formula' },
      { label: 'Search Console', value: gsc.siteUrl ? 'connected' : 'not connected', sub: gsc.siteUrl || 'crawl-based actions only' },
      ...(gsc.siteUrl ? [{ label: 'AI Overview impressions', value: gsc.genAi?.supported ? aiImpressions : 'not reported', sub: gsc.genAi?.supported ? 'Search Console generative-AI appearances, 28 days (AISEO-027)' : 'this property returns no generative-AI appearance data yet' }] : []),
      bingKpi,
    ],
    tables: [{
      title: 'Action queue — do these in order',
      columns: [
        { key: 'rank', label: '#', align: 'right', kind: 'int' },
        { key: 'source', label: 'Source' },
        { key: 'title', label: 'Action' },
        { key: 'why', label: 'Why it moves the needle' },
        { key: 'gain', label: 'Est. clicks/mo', align: 'right', kind: 'int' },
        { key: 'fix', label: 'Fix (draft — approve before applying)' },
      ],
      rows: actions.map((a) => ({ rank: a.rank, source: a.source || 'google', title: a.title, why: `${a.why} [${a.gainBasis}]`, gain: a.gain, fix: fixText(a) })),
      note: googleNote || undefined,
    }],
    source: { name: `Google Search Console (28 days, own property) + Bing Webmaster (own verified site, when authorized) + latest site crawl${gsc.siteUrl ? ` for ${gsc.siteUrl}` : ''}`, fetchedAt: new Date(), cost: 0, cached: false },
    computed: 'Striking distance: GSC queries at positions 4–20 with ≥10 impressions. CTR rewrites: pages with ≥100 impressions in the top 10 whose CTR is under 60% of the position\'s expected CTR (curve: #1 28%, #2 15%, #3 11%, #4 8%, #5 6%, #6 5%, #7 4%, #8 3%, #9 2.5%, #10 2%). Cannibalization: one query earning impressions on 2+ pages. Internal links: crawled pages with zero internal inlinks; donors are the highest-impression pages. Audit fixes: open rules from the latest crawl, errors weighted above warnings. AI visibility (AISEO-027): queries where Search Console reports AI Overview appearances (searchAppearance dimension) with ≥5 AI impressions, top 5 by impressions; the fix is a quotable answer block draft. When the property returns no appearance data the KPI says "not reported" and no AI actions are invented. Bing rows: the same striking-distance and CTR math over Bing Webmaster query/page stats, gains from Bing\'s own impressions (no cross-engine scaling), tagged source "bing". Every gain is an estimate from the formula in its row — not a promise. Drafts are generated here for the owner to approve and apply; this page changes nothing on any site.',
  };
});
