// AI Optimizer (2026-11-30): the unified action queue. The SEO Optimizer ranks Google + crawl
// work; this page merges EVERY surface into one list — Google/Bing organic actions, the GBP
// optimizer's Paige queue, backlink-repository actions and citation gaps from the ~80-source
// catalog — so "what do I fix next to rank everywhere" has one answer, in one order.
//
// Doctrine (Marcos): a true optimizer, not a statistics dashboard. Every row carries its source,
// the real numbers behind it, an estimated gain WITH its formula or stated heuristic, and a fix
// DRAFT. On an explicit press, the workspace AI gateway writes richer drafts for the top actions
// that lack one (src/ai/llm.js — the workspace's own plan and cap apply; usage is recorded there).
// Nothing here publishes, sends, submits or edits anything, on any surface, ever.
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { state as googleState, gscQuery } from '../integrations/google.js';
import { isConfigured as bingConfigured, bingStats } from '../integrations/bing.js';
import { buildQueue } from '../seo/optimizer.js';
import { mergeQueues, backlinkActions, summarizeQueue } from '../seo/unified-optimizer.js';
import { buildActionBrief } from '../seo/aiseo-action-brief.js';
import { citationActions } from '../seo/citations.js';
import { mergeSavedListings } from './local.js';
import { adaptResult } from '../harvest/gbp-audit.js';
import { buildActionQueue } from '../harvest/gbp-optimizer.js';
import { OWN_SEED_DOMAINS } from '../backlinks/repository.js';
import * as llm from '../ai/llm.js';

const day = (d) => d.toISOString().slice(0, 10);
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const rootOf = (host) => String(host || '').toLowerCase().replace(/^www\./, '').split('.').slice(-2).join('.');

// Same crawl/GSC input assembly as the SEO Optimizer tool (kept in step deliberately: the two
// pages must rank the same Google work the same way).
async function crawlInputs(projectId) {
  const crawl = await one('SELECT id FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [projectId]);
  if (!crawl) return { titles: {}, inlinks: [], issues: [] };
  const pages = await q('SELECT url, title, meta_description FROM crawl_pages WHERE crawl_id = ? AND status = 200', [crawl.id]);
  const titles = {};
  for (const p of pages) titles[p.url] = { title: p.title || null, description: p.meta_description || null };
  const linkRows = await q('SELECT to_url AS page, COUNT(*) AS n FROM crawl_links WHERE crawl_id = ? AND internal = 1 GROUP BY to_url', [crawl.id]);
  const counts = new Map(linkRows.map((r) => [r.page, Number(r.n)]));
  const inlinks = pages.map((p) => ({ page: p.url, inlinks: counts.get(p.url) || 0 }));
  const issues = await q('SELECT rule_id AS ruleId, severity, url, detail FROM crawl_issues WHERE crawl_id = ? LIMIT 500', [crawl.id]);
  return { titles, inlinks, issues };
}

async function gscInputs(workspaceId, projectId) {
  const end = new Date(Date.now() - 3 * 86400000);
  const start = new Date(end.getTime() - 27 * 86400000);
  const range = { startDate: day(start), endDate: day(end) };
  const [qp, pg] = await Promise.all([
    gscQuery(workspaceId, { ...range, dimensions: ['query', 'page'], rowLimit: 1000 }, { projectId }),
    gscQuery(workspaceId, { ...range, dimensions: ['page'], rowLimit: 250 }, { projectId }),
  ]);
  return {
    queryPages: (qp.rows || []).map((r) => ({ query: r.query, page: r.page, clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position })),
    pages: (pg.rows || []).map((r) => ({ page: r.page, clicks: r.clicks, impressions: r.impressions, ctr: r.ctr, position: r.position })),
    siteUrl: qp.siteUrl || pg.siteUrl || null,
  };
}

async function gbpItems(workspaceId) {
  const audit = await one('SELECT id, label, result FROM gbp_audits WHERE workspace_id = ? AND state = "done" AND result IS NOT NULL ORDER BY id DESC LIMIT 1', [workspaceId]).catch(() => null);
  if (!audit) return { items: [], label: null };
  const res = adaptResult(parseJson(audit.result));
  if (!res) return { items: [], label: audit.label || null };
  const queue = res.optimizerQueue || buildActionQueue(res, { profile: { title: res.profile?.title, category: res.profile?.category, phone: res.profile?.phone, url: res.profile?.url, address: res.profile?.address, services: [] }, reviews: null });
  return { items: queue?.items || [], label: audit.label || res.profile?.title || null };
}

async function backlinkStats(workspaceId, domain) {
  const rows = await q('SELECT status, class, source_domain FROM backlinks WHERE workspace_id = ? AND target = ?', [workspaceId, domain]).catch(() => []);
  const own = new Set(OWN_SEED_DOMAINS.map(rootOf));
  const live = rows.filter((r) => r.status === 'live');
  return {
    liveIndependent: live.filter((r) => r.class === 'ok' && !own.has(rootOf(r.source_domain))).length,
    liveOwnNetwork: live.filter((r) => own.has(rootOf(r.source_domain))).length,
    liveSpam: live.filter((r) => r.class === 'spam').length,
    mentions: rows.filter((r) => r.status === 'mention-only').length,
  };
}

async function citationRows(project) {
  const last = await one('SELECT results FROM listing_checks WHERE project_id = ? ORDER BY id DESC LIMIT 1', [project.id]).catch(() => null);
  const check = last ? parseJson(last.results) : null;
  const saved = await q('SELECT directory, url FROM listing_urls WHERE project_id = ?', [project.id]).catch(() => []);
  const rows = mergeSavedListings(check?.rows || [], saved);
  return { rows, business: { name: check?.business?.name || project.name || '', phone: check?.business?.phone || '', website: project.domain || '' }, checked: !!check };
}

// Reuse only scoped, already-saved evidence. This adds no provider call or write.
async function savedBriefEvidence(workspace, project) {
  const location = project.location_code;
  const [savedBriefs, storedRuns] = await Promise.all([
    q(`SELECT id, project_id, created_at, meta FROM content_docs
      WHERE workspace_id = ? AND project_id = ? AND kind = 'brief'
      AND created_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 90 DAY)
      ORDER BY created_at DESC, id DESC LIMIT 150`, [workspace.id, project.id]).catch(() => []),
    // The historical ChatGPT UI scraper ran US nationwide; a missing location on
    // any other engine is not safe to infer, nor is a national result a city result.
    Number(location) === 2840 ? q(`SELECT id, project_id, run_at, prompt, location, engine, model, via, cited_urls
      FROM ai_runs WHERE project_id = ? AND engine = 'chatgpt_ui' AND via = 'dataforseo'
      AND error IS NULL AND cited_urls IS NOT NULL
      AND run_at >= DATE_SUB(UTC_TIMESTAMP(), INTERVAL 90 DAY)
      ORDER BY run_at DESC, id DESC LIMIT 150`, [project.id]).catch(() => []) : [],
  ]);
  return {
    projectId: project.id, location, ownDomain: project.domain, savedBriefs,
    citationRuns: storedRuns.map(row => ({ ...row, location: row.location ?? 2840 })),
  };
}

function renderActionBrief(brief, fix) {
  if (!brief) return null;
  const sections = [];
  const list = (label, rows) => {
    if (!rows?.length) return;
    sections.push(label, ...rows.map((row) => {
      if (typeof row === 'string') return `• ${row}`;
      const heading = row.text || row.label || row.url || '';
      const status = { queue_evidence: 'From the action queue', estimate: 'Estimate, not a measured result', verify_before_use: 'Verify before use' }[row.status];
      const note = [status, row.detail, row.source, row.observedAt, row.href || (row.url !== heading ? row.url : '')].filter(Boolean);
      return `• ${heading}${note.length ? ' — ' + note.join(' · ') : ''}`;
    }), '');
  };
  sections.push(brief.title, [brief.target?.query, brief.target?.page].filter(Boolean).join(' · '), brief.why, '');
  list('Saved People Also Ask questions', brief.questions?.peopleAlsoAsk);
  list('Saved related searches', brief.questions?.relatedSearches);
  list('Questions to verify (suggestions, not observations)', brief.questions?.suggested);
  list('Observed third-party sources (not verified competitor ownership)', brief.competitorCitations);
  list('Evidence to gather', brief.dataToInclude);
  list('Missing evidence', brief.missing);
  if (fix) sections.push('Proposed edit (draft)', fix, '');
  list('Next steps', brief.nextSteps);
  sections.push(brief.disclaimer);
  return sections.filter(v => v != null).join('\n').trim();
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

registerTool('seo/ai-optimizer', async (ctx) => {
  const { workspace, project, req, input } = ctx;
  if (!project) return { state: 'empty', message: 'Pick a project: the unified queue works one business at a time.' };
  const brand = project.name || project.domain || '';
  const crawl = await crawlInputs(project.id).catch(() => ({ titles: {}, inlinks: [], issues: [] }));

  let gsc = { queryPages: [], pages: [], siteUrl: null };
  try {
    const st = await googleState(workspace.id, project.id);
    if (st.connected && st.gsc) gsc = await gscInputs(workspace.id, project.id);
  } catch { /* the queue still renders from the other surfaces */ }
  // Bing rows join the same buildQueue call (source-tagged 'bing' by the queue builder). A key
  // that is set but unauthorized simply yields no rows here; the SEO Optimizer page's KPI names
  // that state, this page just ranks what exists.
  let bing = { queryPages: [], pages: [] };
  if (bingConfigured()) {
    try { const s = await bingStats(project.domain); bing = { queryPages: s.queryPages, pages: s.pages }; } catch { /* no Bing rows */ }
  }
  const topPages = [...gsc.pages].sort((a, b) => b.impressions - a.impressions).map((p) => p.page);
  const seoActions = buildQueue({
    queryPages: gsc.queryPages, pages: gsc.pages, titles: crawl.titles,
    inlinks: crawl.inlinks, topPages, issues: crawl.issues, brand,
    bingQueryPages: bing.queryPages, bingPages: bing.pages,
  });

  const gbp = await gbpItems(workspace.id).catch(() => ({ items: [], label: null }));
  const stats = await backlinkStats(workspace.id, project.domain);
  const cit = await citationRows(project);
  const actions = mergeQueues({
    seo: seoActions,
    gbp: gbp.items,
    backlinks: backlinkActions(stats),
    citations: citationActions(cit.rows, cit.business),
  });
  const summary = summarizeQueue(actions);
  const evidence = actions.some(a => a.query) ? await savedBriefEvidence(workspace, project) : { projectId: project.id, location: project.location_code, ownDomain: project.domain };
  evidence.now = new Date();

  // AI drafts: explicit press only (a GET never calls the model). Top actions whose rule-based
  // fix is thin get a written draft from the workspace AI gateway; drafts are labeled AI-made.
  let aiDrafts = [];
  let notice = null;
  if (input?.run && String(req?.query?.action || '') === 'ai_drafts') {
    const thin = actions.filter((a) => fixText(a).length < 200).slice(0, 5);
    if (!thin.length) notice = 'The top of the queue already carries full drafts; nothing needed the AI writer.';
    else {
      try {
        for (const a of thin) {
          const r = await llm.runLlm({ workspaceId: workspace.id, projectId: project.id }, {
            feature: 'seo',
            system: 'You write short, concrete SEO fix drafts for a local service business owner. Use only the facts in the action; never invent prices, ratings, review counts or services. Plain words, numbered steps, at most 120 words. The draft is a proposal the owner approves and applies by hand — never claim anything was published or submitted.',
            user: `Action: ${a.title}\nSource: ${a.source}\nWhy: ${a.why}\nEstimated gain basis: ${a.gainBasis}\nWrite the fix draft.`,
            maxTokens: 400,
            ref: `ai-optimizer:${project.id}:${a.type}`,
          });
          if (!r.held?.length) aiDrafts.push({ rank: a.rank, title: a.title, source: a.source, draft: r.text, model: r.model, costMicro: r.costMicro });
        }
        notice = aiDrafts.length ? `AI wrote ${aiDrafts.length} draft(s) below. They are drafts — approve and apply them by hand.` : 'The AI writer returned nothing usable; the rule-based drafts stand.';
      } catch (e) { notice = `AI drafts unavailable: ${String(e.message || e).slice(0, 200)} The rule-based queue is unaffected.`; }
    }
  }

  return {
    state: actions.length ? 'ok' : 'empty',
    message: notice || (actions.length ? undefined : 'Nothing in the unified queue: every surface is quiet. That is a good week.'),
    kpis: [
      { label: 'Actions queued', value: summary.total, sub: Object.entries(summary.bySource).map(([k, v]) => `${k} ${v}`).join(' · ') || '—' },
      { label: 'Estimated upside', value: `~${summary.gain} clicks/mo`, sub: 'estimates — each row shows its formula or heuristic' },
      { label: 'GBP queue', value: gbp.items.length, sub: gbp.label ? `latest audit: ${gbp.label}` : 'no GBP audit yet — run Local > GBP Optimizer' },
      { label: 'Citations checked', value: cit.checked ? `${cit.rows.filter((r) => r.found).length} listed` : 'not checked', sub: cit.checked ? `of ${cit.rows.length} catalog sources` : 'run Local > Listings to check' },
    ],
    tables: [{
      title: 'Unified action queue — every surface, one order',
      columns: [
        { key: 'rank', label: '#', align: 'right', kind: 'int' },
        { key: 'source', label: 'Source' },
        { key: 'title', label: 'Action' },
        { key: 'why', label: 'Why it moves the needle' },
        { key: 'gain', label: 'Est. clicks/mo', align: 'right', kind: 'int' },
        { key: 'fix', label: 'Fix (draft — approve before applying)' },
        { key: 'brief', label: 'Action brief', kind: 'draft-text' },
      ],
      rows: actions.map((a) => ({ rank: a.rank, source: a.source, title: a.title, why: `${a.why} [${a.gainBasis}]`, gain: a.gain, fix: fixText(a), brief: renderActionBrief(buildActionBrief(a, evidence), fixText(a)) })),
    }],
    extra: { aiDrafts, bySource: summary.bySource },
    actions: [{ label: 'Write AI drafts for the top thin actions', href: `/seo/ai-optimizer?project=${project.id}`, method: 'post', body: { run: 1, action: 'ai_drafts' } }],
    source: { name: 'Search Console + latest crawl + GBP optimizer audit + backlink repository + listings check (all first-party, $0)', fetchedAt: new Date(), cost: 0, cached: false },
    computed: 'One queue across surfaces, ranked by estimated monthly gain. Google/Bing rows: impression × CTR-curve math (formula in the row). GBP rows: Paige points lost × 3 (stated heuristic). Backlink rows: stated planning weights (first independent links 15, 1 per unlinked mention, spam review 5). Citation rows: tier weights 6/3/1 (stated heuristics). Heuristic rows say so in their basis — they are planning weights, not measurements. AI drafts are generated only on the button press, through the workspace AI gateway, and are labeled; everything on this page is a draft for the owner to approve and apply by hand.',
  };
});
