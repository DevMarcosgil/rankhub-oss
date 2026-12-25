import { priceHint, priceText, showPrices } from '../simple/prices.js';
import { safeFetch } from '../util/safe-fetch.js';
// Phase H tools built from JARVIS's own knowledge (see docs/KNOWLEDGE-INVENTORY.md section 6):
//   assets/list            every deployed website and profile (owner only), status on demand, cached one day
//   seo/site-audit         wrapped: adds the "Checklist" tab (rule pack evaluated against the latest crawl)
//   local/gbp-audit        Paige-style GBP score + gbp-bible B1-B8, explicit Run, cost shown
//   reports/portfolio-audit one row per website asset from our own fetches (no paid calls)
//   social/poster          wrapped: adds the publish-gate column; social/poster-rules: the gate rules + tester
//   apps/agents            read-only cards for the JARVIS agents
// Everything here is read-only against outside systems except the explicit Run buttons, and nothing prints
// a credential: only NAMES are stored or shown.
import { registerTool, getTool } from './registry.js';
import { q, one } from '../db.js';
import { config } from '../config.js';
import * as claude from '../integrations/claude.js';
import { locationName } from '../data/locations.js';
import { loadPack, summary as packSummary, PACKS } from '../harvest/rules.js';
import * as assets from '../harvest/assets.js';
import { auditAll, auditSite, SCORE_TEXT } from '../harvest/portfolio.js';
import { evaluateChecklist, CHECKLIST_SCORE_TEXT } from '../harvest/checklist.js';
import { startGbpAudit, latestAudit } from '../harvest/gbp-run.js';
import { buildReportExport } from '../seo/ai-fix-pack.js';
import { ESTIMATED_TOTAL, COST_ESTIMATE, adaptResult } from '../harvest/gbp-audit.js';
import { gbpScoreForProject, latestSnapshot } from './local.js';
import { prePublishQA, loadFacts } from '../harvest/qa.js';
import { qaContextFor } from '../harvest/qa-db.js';
import { AGENTS } from '../harvest/agents.js';

export const deps = { fetch: (...a) => safeFetch(...a), claude: (args) => claude.complete(args) };

const isOwner = (user, workspace) => user?.role === 'owner' && workspace?.plan === 'internal';
const ownerOnly = (what) => ({ state: 'needs', message: `${what} lists Marcos's internal sites and profiles and is visible to the workspace owner only.`, needs: { what: 'the internal workspace owner login', how: 'Sign in with the owner account.' } });
const iso = (d) => (d ? new Date(d).toISOString().replace('T', ' ').slice(0, 16) : null);
const back = (path, req) => `${path}${req?.query?.project ? `?project=${Number(req.query.project)}` : ''}`;

// ---------------------------------------------------------------- Assets
const TYPE_LABEL = { website: 'Website', gbp: 'Google Business Profile', facebook: 'Facebook Page', instagram: 'Instagram', tiktok: 'TikTok', linkedin: 'LinkedIn', youtube: 'YouTube', ghl: 'GoHighLevel', etsy: 'Etsy', 'meta-app': 'Meta app', other: 'Other' };

registerTool('assets/list', async ({ req, user, workspace }) => {
  if (!isOwner(user, workspace)) return ownerOnly('Assets');
  const query = req?.query || {};
  let flash = null;
  const act = query.run === '1' ? String(query.action || '') : '';
  if (act === 'save') {
    const id = query.id ? Number(query.id) : null;
    const r = await assets.saveAsset(query, id);
    flash = r.ok ? (id ? 'Asset saved.' : 'Asset added.') : r.error;
  } else if (act === 'check' && query.id) {
    const a = await assets.getAsset(query.id);
    if (a) { const r = await assets.checkStatus(a, { fetch: deps.fetch, force: query.force === '1' }); flash = r.skipped ? `${a.name}: not fetched (${r.reason}).` : r.cached ? `${a.name}: showing the check from the last 24 hours (cached). Use Refresh to fetch again.` : `${a.name}: HTTP ${r.status ?? 'no response'}${r.error ? ` (${r.error})` : ''}.`; }
  } else if (act === 'check_all') {
    const list = await assets.listAssets();
    const res = await assets.checkAllStatus(list, { fetch: deps.fetch, force: query.force === '1' });
    const fresh = res.filter((x) => !x.result.cached).length;
    flash = `Checked ${res.length} website(s): ${fresh} fetched now, ${res.length - fresh} served from the 1-day cache.`;
  }
  const list = await assets.listAssets();
  const checks = await assets.latestChecks('status');
  const editing = query.edit ? list.find((a) => a.id === Number(query.edit)) || null : null;
  const rows = list.map((a) => {
    const c = checks.get(a.id);
    const r = c?.result || null;
    const fenced = a.status_flag === 'fenced';
    const status = fenced ? 'FENCED: no actions' : a.status_flag === 'unresolved' ? 'unresolved' : !assets.canFetch(a) ? '—' : r ? (r.error ? `no response (${r.error})` : `HTTP ${r.status}${r.title ? ` · ${r.title}` : ''}`) : 'not checked';
    const actions = [];
    if (!fenced && assets.canFetch(a)) { actions.push({ label: 'Run', href: '/assets/list', method: 'post', body: { action: 'check', id: a.id, run: 1 } }); actions.push({ label: 'Refresh', href: '/assets/list', method: 'post', body: { action: 'check', id: a.id, run: 1, force: 1 } }); }
    if (!fenced) actions.push({ label: 'Edit', href: `/assets/list?edit=${a.id}` });
    const auditHref = fenced ? null : a.audit === 'gbp' ? `/local/gbp-audit?asset=${encodeURIComponent(a.slug)}` : a.audit === 'site' ? `/reports/portfolio-audit?asset=${encodeURIComponent(a.slug)}` : null;
    if (auditHref) actions.push({ label: 'Audit', href: auditHref });
    return {
      asset: a.name, url: a.url || null, type: TYPE_LABEL[a.type] || a.type, handle: a.handle || (a.url ? a.url.replace(/^https?:\/\//, '') : '—'), brand: a.brand, managed: a.managed_by, credential: a.credential || '—',
      checked: c ? iso(c.checkedAt) : null, status: status + (c && c.ageSeconds < assets.CACHE_SECONDS ? '' : ''), flag: a.status_flag === 'active' ? '' : a.status_flag, note: a.note, actions,
    };
  });
  const sites = list.filter((a) => a.type === 'website');
  const up = sites.filter((a) => { const r = checks.get(a.id)?.result; return r && r.status >= 200 && r.status < 400; }).length;
  const down = sites.filter((a) => { const r = checks.get(a.id)?.result; return r && (r.error || r.status >= 400); }).length;
  const open = list.filter((a) => a.status_flag === 'unresolved' || /OPEN QUESTION/.test(a.note || ''));
  return {
    state: 'ok', flash,
    kpis: [
      { label: 'Assets', value: list.length, sub: `${sites.length} websites · ${list.filter((a) => a.type === 'gbp').length} GBP · ${list.filter((a) => ['facebook', 'instagram', 'tiktok', 'linkedin', 'youtube'].includes(a.type)).length} social` },
      { label: 'Responding', value: up, sub: `${down} down or no response` },
      { label: 'Checked', value: sites.filter((a) => checks.has(a.id)).length, sub: `of ${sites.filter(assets.canFetch).length} fetchable sites` },
      { label: 'Open questions', value: open.length, sub: 'need Marcos' },
    ],
    tables: [{
      title: 'Every deployed website and profile',
      columns: [{ key: 'asset', label: 'Asset', link: 'url' }, { key: 'type', label: 'Type' }, { key: 'handle', label: 'URL / handle' }, { key: 'brand', label: 'Brand' }, { key: 'managed', label: 'Managed by (agent / routine)' }, { key: 'credential', label: 'Credential (name only)' }, { key: 'checked', label: 'Last checked', kind: 'datetime' }, { key: 'status', label: 'Status (HTTP + title)' }, { key: 'flag', label: 'Flag', kind: 'chip' }, { key: 'note', label: 'Note', hidden: true }, { key: 'actions', label: 'Actions', kind: 'actions' }],
      rows,
      note: 'Status is fetched only when you press Run (one GET, cached 1 day). Credential columns show names, never values. Retired third-party brand assets are not listed; the Affordable Property Repairs page is fenced.',
    }],
    view: 'assets-list',
    extra: { owner: true, editing, types: assets.TYPES, flags: assets.FLAGS, open: open.map((a) => ({ name: a.name, note: a.note })) },
    source: { name: 'RankHub database (assets, seeded from docs/KNOWLEDGE-INVENTORY.md section 5) + on-demand fetches', fetchedAt: new Date(), cost: 0 },
    computed: 'Rows come from the assets table (seed: data/assets.json; edits made here are never overwritten by the seed). Status is one GET of the URL with a browser-like user agent, redirects followed, cached 24 hours in asset_checks. Fenced and retired assets are never fetched.',
  };
});

// ---------------------------------------------------------------- Site Audit: Checklist tab
const SEO_PACK = 'seo-checklist-276';
async function loadCrawl(projectId) {
  const crawl = await one('SELECT * FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [projectId]);
  if (!crawl) return null;
  const pages = await q('SELECT url, final_url, status, error, structured_data, title, meta_description, noindex, viewport, lang, canonical FROM crawl_pages WHERE crawl_id = ?', [crawl.id]);
  const issues = await q('SELECT rule_id, severity, url, detail FROM crawl_issues WHERE crawl_id = ?', [crawl.id]);
  let summary = crawl.summary; if (typeof summary === 'string') { try { summary = JSON.parse(summary); } catch { summary = {}; } }
  return { crawl, pages, issues, summary: summary || {} };
}

export function checklistTotal() { return loadPack(SEO_PACK).rules.length; }

async function checklistVm(ctx, baseTabs) {
  const { project, input, req } = ctx;
  const pack = loadPack(SEO_PACK);
  const tabs = baseTabs;
  const head = { view: 'site-audit-checklist', tabs };
  if (!project) return { ...head, state: 'empty', message: 'Create a project first. The checklist evaluates the latest crawl of the project domain.', actions: [{ label: 'New project', href: '/projects/new' }] };
  const data = await loadCrawl(project.id);
  if (!data) return { ...head, state: 'empty', message: `No finished crawl for ${project.domain} yet. Start one on the Overview tab; the checklist evaluates every automatable rule against it.`, extra: { pack: packMeta(pack), noCrawl: true }, computed: CHECKLIST_SCORE_TEXT, source: { name: 'seo-checklist-optimization rule pack', cost: 0 } };
  const ev = evaluateChecklist({ rules: pack.rules, crawl: data });
  const packFilter = ['site', 'crawl-index', 'ranking', 'page'].includes(String(req?.query?.pack || '')) ? String(req.query.pack) : '';
  const rowsFor = (status) => ev.results.filter((r) => r.status === status && (!packFilter || r.pack === packFilter));
  const mk = (r) => ({ id: r.id, pack: r.pack, block: `${r.block} ${r.block_title || ''}`.trim(), rule: r.text, severity: r.severity, status: r.status, lane: r.lane || '', detail: r.detail, sample: (r.sample || []).join(' · '), how: r.how || r.pass || '', source: r.source });
  const cols = [{ key: 'id', label: 'Id' }, { key: 'pack', label: 'Pack', kind: 'chip' }, { key: 'block', label: 'Block' }, { key: 'rule', label: 'Rule' }, { key: 'severity', label: 'Severity', kind: 'chip' }, { key: 'detail', label: 'Result detail' }, { key: 'sample', label: 'Sample URLs', hidden: true }, { key: 'source', label: 'Source doc', hidden: true }];
  const todoCols = [{ key: 'id', label: 'Id' }, { key: 'pack', label: 'Pack', kind: 'chip' }, { key: 'block', label: 'Block' }, { key: 'rule', label: 'Rule' }, { key: 'severity', label: 'Severity', kind: 'chip' }, { key: 'lane', label: 'Lane', kind: 'chip' }, { key: 'detail', label: 'How to check' }, { key: 'how', label: 'Pass criterion', hidden: true }, { key: 'source', label: 'Source doc', hidden: true }];
  const failed = rowsFor('fail').map(mk); const passed = rowsFor('pass').map(mk); const manual = rowsFor('manual').map(mk); const na = rowsFor('n-a').map(mk);
  const sevOrder = { blocker: 0, risk: 1, warning: 2, info: 3, note: 4 };
  failed.sort((a, b) => (sevOrder[a.severity] ?? 9) - (sevOrder[b.severity] ?? 9));
  manual.sort((a, b) => (sevOrder[a.severity] ?? 9) - (sevOrder[b.severity] ?? 9));
  const bp = ev.byPack;
  const tone = ev.score == null ? 'muted' : ev.score >= 90 ? 'good' : ev.score >= 70 ? 'warn' : 'bad';
  return {
    ...head, state: 'ok',
    verdict: ev.score == null ? undefined : { label: `${ev.score}% of evaluable rules pass`, tone, why: `${ev.passed} of ${ev.evaluable} evaluable` },
    kpis: [
      { label: 'Checklist score', value: ev.score == null ? '—' : `${ev.score}%`, sub: `${ev.passed} of ${ev.evaluable} evaluable rules pass` },
      { label: 'Failed', value: ev.failed, sub: `${failed.filter((r) => r.severity === 'blocker').length} blocker(s)` },
      { label: 'To-do (not measurable here)', value: ev.manual, sub: 'manual, Search Console or DataForSEO' },
      { label: 'Rules in the pack', value: ev.total, sub: `${ev.evaluable} evaluated · ${ev.na} n/a for this crawl` },
    ],
    charts: [{ id: 'packs', type: 'bar', title: 'Rules by pack: pass / fail / to-do', labels: Object.keys(bp), datasets: [{ label: 'Pass', data: Object.values(bp).map((b) => b.pass) }, { label: 'Fail', data: Object.values(bp).map((b) => b.fail) }, { label: 'To-do', data: Object.values(bp).map((b) => b.manual) }] }],
    tables: [
      { title: `Failed (${failed.length})`, columns: cols, rows: failed, note: 'Each failure cites its source doc; the fix is in the source section and in the matching Site Audit issue.' },
      { title: `To-do list: needs a human, Search Console or DataForSEO (${manual.length})`, columns: todoCols, rows: manual, note: 'These are not counted as passed or failed. Doctrine rules ("is understood") are acknowledged by reading the source; the rest have a concrete method in the Result column.' },
      { title: `Passed (${passed.length})`, columns: cols, rows: passed },
      { title: `Not applicable to this crawl (${na.length})`, columns: cols, rows: na },
    ],
    extra: { pack: packMeta(pack), packs: bp, packFilter, crawlId: data.crawl.id, finished: data.crawl.finished_at },
    source: { name: `seo-checklist-optimization rule pack (${ev.total} rules) evaluated on crawl #${data.crawl.id}`, fetchedAt: data.crawl.finished_at, cost: 0 },
    computed: `${CHECKLIST_SCORE_TEXT}\nPack counts per the source files: ${Object.entries(pack.counts || {}).map(([k, v]) => `${k} ${v}`).join(' · ')}. ${pack.note}`,
  };
}
function packMeta(pack) { return { title: pack.title, total: pack.rules.length, declared: pack.declared, counts: pack.counts, note: pack.note, source: pack.source_skill }; }

const origSiteAudit = getTool('seo/site-audit');
if (origSiteAudit) {
  registerTool('seo/site-audit', async (ctx) => {
    const vm = await origSiteAudit.handler(ctx);
    const n = checklistTotal();
    const baseTabs = (vm.tabs && vm.tabs.length ? vm.tabs : [{ key: 'overview', label: 'Overview' }]).filter((t) => t.key !== 'checklist').concat([{ key: 'checklist', label: `Checklist (${n})` }]);
    if (ctx.input.tab === 'checklist') return checklistVm(ctx, baseTabs);
    return { ...vm, tabs: baseTabs };
  }, origSiteAudit.meta);
}

// ---------------------------------------------------------------- Local > GBP Audit
const GBP_PRESETS = { 'acmeproperty.example': 'gbp-Acme Property Group', 'acmeroofing.example': 'gbp-Acme Roofing' };

async function gbpPresets(user, workspace) {
  if (!isOwner(user, workspace)) return [];
  return (await assets.listAssets()).filter((a) => a.audit === 'gbp' && a.cid && a.status_flag !== 'fenced');
}

async function draftReplies(audit, workspaceId) {
  const items = audit.raw?.reviewsForReplies || [];
  const out = [];
  for (const r of items.slice(0, 5)) {
    const rating = Number(r.rating || 0);
    const res = await deps.claude({
      system: `You draft replies to Google reviews for the owner of ${audit.result?.profile?.title || audit.label || 'the business'}. Rules from the Google Business Profile bible: first person plural, warm and specific, 2-4 sentences, personalize to what the reviewer said, be prompt and honest about limits, apologize where due, take negative feedback offline ("please contact us directly") without posting a phone number or URL, never share customer personal information, no discounts or promises, never ask for a specific star rating or content. Reply with the reply text only.`,
      user: `Reviewer: ${r.author || 'Anonymous'}\nRating: ${rating || 'n/a'} of 5\nReview: ${r.text || '(rating only, no text)'}`,
      maxTokens: 350,
    });
    const gate = prePublishQA({ channel: 'gbp', text: res.text, profile: `gbp:${audit.cid}` }, { siblings: [] });
    out.push({ review_id: r.review_id, author: r.author, rating, review: r.text, draft: res.text, gate: gate.ok ? 'clear' : `blocked by ${gate.failing.join(', ')}` });
  }
  return out;
}

registerTool('local/gbp-audit', async ({ req, user, workspace, project, input }) => {
  const query = req?.query || {};
  const presets = await gbpPresets(user, workspace);
  const presetByCid = new Map(presets.map((a) => [a.cid, a]));
  let cid = String(query.cid || '').replace(/\D/g, '');
  const asset = query.asset ? presets.find((a) => a.slug === query.asset) : null;
  if (asset) cid = asset.cid;
  if (!cid && project) { const slug = GBP_PRESETS[project.domain]; const a = presets.find((p) => p.slug === slug); if (a) cid = a.cid; }
  if (!cid && !project && presets[0]) cid = presets[0].cid;
  const label = presetByCid.get(cid)?.name || `CID ${cid}`;
  const noDfs = !config.dataforseo.login || !config.dataforseo.password;
  const act = input.run ? String(query.action || 'run') : '';
  let flash = null;
  let audit = cid ? await latestAudit(cid, workspace.id) : null;
  if (audit) { const row = await one('SELECT TIMESTAMPDIFF(SECOND, COALESCE(finished_at, started_at), NOW()) AS age FROM gbp_audits WHERE id = ?', [audit.id]); audit.ageSeconds = Number(row?.age ?? 0); }
  if (act === 'run' && cid) {
    if (noDfs) flash = 'needs DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD; nothing was run.';
    else if (audit && audit.state === 'done' && audit.ageSeconds < 86400 && query.force !== '1') flash = `Showing the audit from ${Math.round(audit.ageSeconds / 3600)} hour(s) ago (cached 1 day${showPrices(req.auth) ? ', $0' : ''}). Use "Force re-run" to fetch again.`;
    else {
      const expectedSlug = project ? GBP_PRESETS[project.domain] : null;
      const expectedCid = presets.find((p) => p.slug === expectedSlug)?.cid || null;
      const monitorProjectId = expectedCid === cid ? project.id : null;
      const id = await startGbpAudit({ workspaceId: workspace.id, cid, label, locationCode: project?.location_code || 2840, monitorProjectId });
      flash = `Audit #${id} queued. DataForSEO's review and post endpoints are queue-only, so results land within a few minutes of the next job tick (every 15 min).${monitorProjectId ? ' The matching saved business profile will also update the GBP edit monitor using the same fetch.' : ''} Reload this page.`;
      audit = await latestAudit(cid, workspace.id);
    }
  } else if (act === 'draft' && audit?.result) {
    if (!claude.isConfigured()) flash = 'needs ANTHROPIC_API_KEY; no drafts were written.';
    else {
      try { const drafts = await draftReplies(audit, workspace.id); await q('UPDATE gbp_audits SET result = JSON_SET(result, "$.drafts", JSON_EXTRACT(?, "$")) WHERE id = ?', [JSON.stringify(drafts), audit.id]); audit = await latestAudit(cid, workspace.id); flash = `${drafts.length} reply draft(s) written. RankHub never posts them; paste into the Business Profile app.`; }
      catch (e) { flash = `Claude: ${e.message}`; }
    }
  }
  const res = adaptResult(audit?.result || null) || null;
  const inflight = audit && (audit.state === 'queued' || audit.state === 'collecting');
  const costEst = `$${ESTIMATED_TOTAL.toFixed(3)} (info $${COST_ESTIMATE.my_business_info} + reviews $${COST_ESTIMATE.reviews} + posts $${COST_ESTIMATE.my_business_updates})`;
  const base = { view: 'local-gbp-audit', flash, extra: { presets: presets.map((a) => ({ slug: a.slug, name: a.name, cid: a.cid })), cid, label, costEst, costUsd: ESTIMATED_TOTAL, costBreakdown: `(info $${COST_ESTIMATE.my_business_info} + reviews $${COST_ESTIMATE.reviews} + posts $${COST_ESTIMATE.my_business_updates})`, audit: audit ? { id: audit.id, state: audit.state, error: audit.error, cost: Number(audit.cost_usd || 0), cached: audit.raw?.cached || null, ageSeconds: audit.ageSeconds } : null, claude: claude.isConfigured(), drafts: res?.drafts || [], noDfs, reviewsAvailable: (audit?.raw?.reviewsForReplies || []).length, profile: res?.profile || null } };
  // Audits are stored by workspace and CID. A saved profile can also be tied to a specific project.
  const linkedProject = audit?.raw?.monitorProjectId;
  const profileSlug = presetByCid.get(cid)?.slug;
  const mismatch = (linkedProject && Number(linkedProject) !== Number(project?.id))
    || (profileSlug && profileSlug !== GBP_PRESETS[project?.domain]);
  const completed = !mismatch && audit?.state === 'done' && res;
  base.extra.aiFixPack = buildReportExport(project, {
    report: 'gbp',
    reportNote: mismatch ? 'This profile belongs to another project. Select a matching profile to include its checks.'
      : !completed ? 'No completed profile audit is available for this selection.'
      : `Profile audit #${audit.id} for ${res.profile?.title || label}. ${res.unmeasured.length} checks were not measured.`,
    gbpFixes: completed ? [...res.failing, ...res.bibleFailing].map(c => ({
      field: c.text, current: c.detail, recommended: c.fix || 'Review manually',
    })) : [],
  });
  if (!cid) return { ...base, state: 'empty', message: presets.length ? 'Choose a Google Business Profile to audit.' : 'Enter a Google Business Profile CID to audit.', source: { name: 'DataForSEO Business Data', cost: 0 } };
  if (noDfs && !res) return { ...base, state: 'needs', message: 'The GBP audit reads the profile through DataForSEO Business Data.', needs: { what: 'DataForSEO credentials', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' } };
  if (audit?.state === 'error' && !res) return { ...base, state: 'error', message: `Audit #${audit.id} failed: ${audit.error}`, source: { name: 'DataForSEO Business Data', cost: Number(audit.cost_usd || 0) } };
  if (!res) return { ...base, state: inflight ? 'collecting' : 'empty', message: inflight ? `Audit #${audit.id} is ${audit.state}: waiting on DataForSEO's queue-only review and post tasks. Reload in a few minutes.${audit.error ? ` Last problem, retrying automatically: ${audit.error}` : ''}` : `No audit yet for ${label}. Press Run${showPrices(req.auth) ? `: about ${costEst}` : ''}.`, source: { name: 'DataForSEO Business Data', cost: 0 } };
  const failing = res.failing.map((c) => ({ id: c.id, block: c.block_title, check: c.text, lost: Math.round((c.points - c.earned) * 10) / 10, status: c.status, detail: c.detail, fix: c.fix || '' }));
  const bibleFail = res.bibleFailing.map((c) => ({ id: c.id, rule: c.text, detail: c.detail, fix: c.fix || '', source: c.source }));
  // BUG-035: the GBP Optimization page scores the same profile on a different rubric; show both, labelled.
  // Scored through the same helper as the GBP Optimization page and the Local dashboard (same reviews, posts and
  // Q&A), so this KPI always equals the number on those pages.
  const snap = project ? await latestSnapshot(project.id).catch(() => null) : null;
  const opt = snap?.data?.profile ? await gbpScoreForProject(workspace, project, snap) : null;
  const scoreNote = `Two scores, two rulebooks. This page: the Paige audit, ${res.checks.length} checks worth 100 points, where a check we cannot measure earns 0 (so the score is a floor). GBP Optimization (the same number as on the GBP Optimization page): our ${opt ? opt.total : 'own'}-check rubric, scored only over the checks that have data, so it reads higher. Neither is wrong; compare each with itself over time.`;
  return {
    ...base, state: 'ok',
    verdict: { label: `${res.score}/100`, tone: res.score >= 80 ? 'good' : res.score >= 50 ? 'warn' : 'bad', why: `${res.measuredPoints} of 100 points were measurable (${res.measuredScore ?? '—'}% of those earned)` },
    kpis: [
      { label: 'Paige score', value: `${res.score}/100`, sub: `unmeasured checks earn 0 (${res.unmeasured.length} of ${res.checks.length})` },
      { label: 'Of what we could measure', value: res.measuredScore == null ? '—' : `${res.measuredScore}%`, sub: `${res.measuredPoints} measurable points` },
      { label: 'Failing checks', value: failing.length, sub: `${bibleFail.length} bible rule(s) failing` },
      { label: 'GBP Optimization rubric', value: opt?.score != null ? `${opt.score}/100` : '—', sub: opt ? `same score as the GBP Optimization page: ${opt.measured} of ${opt.total} checks with data` : 'no GBP Optimization snapshot for this project' },
      { label: 'Profile', value: res.profile?.rating != null ? `${res.profile.rating} ★` : '—', sub: res.profile ? `${res.profile.votes ?? 0} reviews · ${res.profile.category || ''}` : '' },
    ],
    charts: [{ id: 'blocks', type: 'bar', title: 'Points earned vs available, per block', labels: res.blocks.map((b) => b.name), datasets: [{ label: 'Earned', data: res.blocks.map((b) => b.earned) }, { label: 'Available', data: res.blocks.map((b) => b.points) }] }],
    tables: [
      { title: 'The 9 Paige blocks', columns: [{ key: 'name', label: 'Block' }, { key: 'earned', label: 'Earned', align: 'right' }, { key: 'points', label: 'Points', align: 'right' }, { key: 'measured', label: 'Measurable points', align: 'right' }], rows: res.blocks.map((b) => ({ name: `${b.block} ${b.name}`, earned: b.earned, points: b.points, measured: b.measuredPoints })) },
      { title: `Failing checks with fixes (${failing.length})`, columns: [{ key: 'id', label: 'Id' }, { key: 'block', label: 'Block' }, { key: 'check', label: 'Check' }, { key: 'lost', label: 'Points lost', align: 'right' }, { key: 'detail', label: 'What we measured' }, { key: 'fix', label: 'Fix' }], rows: failing, note: 'Sorted by points lost. Fixes follow the gbp-bible: address and name changes can force re-verification, so they are Marcos-decision edits.' },
      { title: `GBP bible rules failing (${bibleFail.length})`, columns: [{ key: 'id', label: 'Rule' }, { key: 'rule', label: 'Text' }, { key: 'detail', label: 'What we measured' }, { key: 'fix', label: 'Fix' }, { key: 'source', label: 'Source', hidden: true }], rows: bibleFail, note: 'B1 post rules are enforced at publish time by the Social gate; B3, B6, B7, B8 are context rules with nothing to measure.' },
      { title: `All Bible rules B1-B8 (${res.bible.length})`, columns: [{ key: 'id', label: 'Rule' }, { key: 'text', label: 'Text' }, { key: 'status', label: 'Result', kind: 'chip' }, { key: 'detail', label: 'Detail' }], rows: res.bible.map((b) => ({ id: b.id, text: b.text, status: b.status, detail: b.detail })) },
      { title: `Not measured, to check by hand (${res.unmeasured.length})`, columns: [{ key: 'id', label: 'Id' }, { key: 'block', label: 'Block' }, { key: 'check', label: 'Check' }, { key: 'points', label: 'Points', align: 'right' }, { key: 'pass', label: 'Pass condition' }, { key: 'detail', label: 'Why' }], rows: res.unmeasured.map((c) => ({ id: c.id, block: c.block_title, check: c.text, points: c.points, pass: c.pass, detail: c.detail })) },
    ],
    source: { name: 'DataForSEO Business Data (my_business_info, my_business_updates, reviews) + own website fetch', fetchedAt: audit.finished_at || audit.started_at, cost: Number(audit.cost_usd || 0), cached: !!(audit.raw?.cached && Object.values(audit.raw.cached).every(Boolean)) },
    extra: { ...base.extra, vertical: res.vertical, scoreNote, optimizationScore: opt?.score ?? null },
    computed: `${scoreNote} Rules are worded for the profile's vertical (${res.vertical}): the brokerage (KREC) element and the RealEstateAgent schema apply to real estate profiles only. Score = sum of points earned over the 9 Paige blocks (points from paige/references/PAIGE-AUDIT.md; the file lists ${loadPack('paige-gbp-60').rules.length} checks worth 100 points, though its header says 60). Partial credit follows each check's own fraction (for example 14 of 20 photos earns 70% of the photo points). A check that cannot be measured (Google does not expose it, or the feed was empty) earns 0 and is listed under "Not measured" instead of being called a failure. Bible rules B1-B8 come from gbp-bible/references/WANDA-DIGEST.md. Reviews use the newest 20; velocity counts the last 8 weeks. Cost of this run: ${costEst} estimated, actual shown in the footer; same-day repeats hit the DataForSEO cache at $0.`,
  };
});

// ---------------------------------------------------------------- Reports > Portfolio audit
registerTool('reports/portfolio-audit', async ({ req, user, workspace }) => {
  if (!isOwner(user, workspace)) return ownerOnly('Portfolio audit');
  const query = req?.query || {};
  const act = query.run === '1' ? String(query.action || '') : '';
  let flash = null;
  const all = (await assets.listAssets()).filter(assets.canFetch);
  const facts = loadFacts();
  const save = async (a, result) => { await assets.recordCheck(a.id, 'portfolio', result); await assets.recordCheck(a.id, 'status', { status: result.status, title: result.title, error: result.error, finalUrl: result.finalUrl, ms: result.loadMs, redirected: result.redirected }); };
  if (act === 'run_all') {
    const out = await auditAll(all, { fetch: deps.fetch, facts });
    for (const o of out) await save(o.asset, o.result);
    flash = `Audited ${out.length} site(s): ${out.filter((o) => o.result.error || !(o.result.status >= 200 && o.result.status < 300)).length} with a problem. Average score ${Math.round(out.reduce((n, o) => n + o.result.score, 0) / Math.max(1, out.length))}.`;
  } else if (act === 'run_one' && query.asset) {
    const a = all.find((x) => x.slug === query.asset);
    if (a) { const r = await auditSite(a, { fetch: deps.fetch, facts }); await save(a, r); flash = `${a.name}: score ${r.score}.`; }
  }
  const checks = await assets.latestChecks('portfolio');
  const focus = query.asset ? String(query.asset) : null;
  const rows = all.filter((a) => !focus || a.slug === focus).map((a) => {
    const c = checks.get(a.id); const r = c?.result;
    const yn = (v) => (v == null ? '—' : v ? 'yes' : 'no');
    return {
      site: a.name, url: a.url, brand: a.brand || '',
      status: r ? (r.error ? `no response (${r.error})` : String(r.status)) : 'not run', title: r?.title || (r ? '' : null), desc: r ? yn(r.hasDescription) : null,
      canonical: r ? (r.canonical ? (r.canonicalSelf ? 'self' : 'other') : r.error ? '—' : 'none') : null,
      robots: r ? (r.noindex ? 'noindex' : r.robotsBlocksAll ? 'robots.txt blocks all' : `index · robots.txt ${r.robotsTxt}`) : null, sitemap: r?.sitemap ?? null,
      jsonld: r ? (r.jsonLd?.length ? r.jsonLd.join(', ') : 'none') : null, nap: r?.nap ?? null, https: r ? yn(r.https) : null, load: r?.loadMs ?? null, score: r ? r.score : null, checked: c ? iso(c.checkedAt) : null,
      actions: [{ label: 'Site audit', href: `/seo/site-audit?d=${a.slug}` }, { label: 'Re-run', href: '/reports/portfolio-audit', method: 'post', body: { action: 'run_one', asset: a.slug, run: 1 } }],
    };
  });
  const done = rows.filter((r) => r.score != null);
  const avg = done.length ? Math.round(done.reduce((n, r) => n + r.score, 0) / done.length) : null;
  // One rule for the KPI and the list (live 2026-10-12: the KPI counted 2 down sites while extra.problems listed 3,
  // because a 200 site scoring under 60 was in the list only).
  const isDown = (r) => !/^2/.test(r.status);
  const down = done.filter(isDown);
  const lowScore = done.filter((r) => !isDown(r) && r.score < 60);
  const problems = [...down, ...lowScore];
  // Nothing re-runs this audit on a schedule; a stored run is shown with its age once it is over a week old.
  const ages = all.filter((a) => !focus || a.slug === focus).map((a) => checks.get(a.id)?.ageSeconds).filter((n) => Number.isFinite(n));
  const newestAgeDays = ages.length ? Math.floor(Math.min(...ages) / 86400) : null;
  const stale = newestAgeDays != null && newestAgeDays >= 7 ? `stale: ${newestAgeDays} days old, press Run all` : null;
  return {
    state: rows.length ? 'ok' : 'empty', message: rows.length ? (stale ? `These results are from the last run, ${newestAgeDays} days old; nothing re-runs them automatically. Press Run all for current results.` : undefined) : 'No website assets to audit.', flash,
    verdict: avg == null ? undefined : { label: `average ${avg}/100`, tone: avg >= 80 ? 'good' : avg >= 60 ? 'warn' : 'bad' },
    kpis: [
      { label: 'Sites audited', value: `${done.length} / ${rows.length}`, sub: done.length ? `last run ${rows.map((r) => r.checked).filter(Boolean).sort().pop()} UTC${stale ? ` · ${stale}` : ''}` : 'press Run all' },
      { label: 'Average score', value: avg ?? '—', sub: 'presence checks, not quality' },
      { label: 'Needs attention', value: problems.length, sub: `${down.length} not 2xx / no response (fix first) · ${lowScore.length} score under 60` },
      { label: 'No sitemap', value: done.filter((r) => r.sitemap === 'missing').length, sub: `${done.filter((r) => r.desc === 'no').length} without a meta description · ${done.filter((r) => /noindex|blocks/.test(r.robots || '')).length} blocked` },
    ],
    tables: [{
      title: focus ? `Portfolio audit: ${focus}` : `Portfolio audit (${rows.length} sites)`,
      columns: [{ key: 'site', label: 'Site', link: 'url' }, { key: 'status', label: 'HTTP', align: 'right' }, { key: 'title', label: 'Title' }, { key: 'desc', label: 'Meta desc' }, { key: 'canonical', label: 'Canonical' }, { key: 'robots', label: 'Robots' }, { key: 'sitemap', label: 'Sitemap' }, { key: 'jsonld', label: 'JSON-LD types' }, { key: 'nap', label: 'NAP' }, { key: 'https', label: 'HTTPS' }, { key: 'load', label: 'Load ms', align: 'right', kind: 'int' }, { key: 'score', label: 'Score', align: 'right' }, { key: 'brand', label: 'Brand', hidden: true }, { key: 'checked', label: 'Checked', kind: 'datetime', hidden: true }, { key: 'actions', label: 'Actions', kind: 'actions' }],
      rows, note: 'One page fetch per site plus /robots.txt and the sitemap. No paid calls. The Site Audit link opens the crawler for a site that has a project.',
    }],
    view: 'reports-portfolio-audit', extra: { total: rows.length, problems: problems.map((r) => r.site), down: down.map((r) => r.site), lowScore: lowScore.map((r) => r.site), staleDays: stale ? newestAgeDays : null },
    source: { name: 'own fetches (RankHub, browser-like UA)', fetchedAt: checks.size ? [...checks.values()].map((c) => c.checkedAt).sort().pop() : null, cost: 0 },
    computed: `${SCORE_TEXT}\nNAP = a phone number and a Kentucky address on the page (yes), one of them (partial). robots = the page's meta robots plus whether robots.txt disallows everything for all crawlers.`,
  };
});

// ---------------------------------------------------------------- Social: gate column + Poster rules
const origPoster = getTool('social/poster');
if (origPoster) {
  registerTool('social/poster', async (ctx) => {
    const vm = await origPoster.handler(ctx);
    const { req, project } = ctx;
    if (!project || !vm.extra?.posts) return vm;
    const posts = vm.extra.posts;
    const rows = vm.tables?.[0]?.rows || [];
    for (const r of rows) {
      const p = posts.find((x) => x.id === r.id); if (!p) continue;
      const qa = await qaContextFor({ projectId: project.id, workspaceId: ctx.workspace.id, excludeId: p.id }, { channel: p.channel });
      const res = prePublishQA({ channel: p.channel, text: p.body, mediaUrl: p.media_url || '', profile: `project:${project.id}` }, { ...qa, project });
      r.gate = res.ok ? 'clear' : `blocked: ${res.failing.join(', ')}`;
    }
    if (vm.tables?.[0]) vm.tables[0].columns = [...vm.tables[0].columns.filter((c) => c.key !== 'gate'), { key: 'gate', label: 'Publish gate' }];
    const qaIds = String(req?.query?.qa || '').replace(/[^A-Za-z0-9:.,_ -]/g, '').slice(0, 200);
    if (qaIds) vm.extra = { ...vm.extra, qaBlocked: qaIds };
    return { ...vm, flash: qaIds ? `Blocked by the publish gate: ${qaIds}. The text was kept as a draft with the failing rule ids. Fix it, or tick "I verified the numbers" for phone, URL, licence and price claims. Each rule is explained on Social > Poster rules.` : vm.flash };
  }, origPoster.meta);
}

registerTool('social/poster-rules', async ({ req, user, workspace, project, input }) => {
  const spl = loadPack('social-posting-laws'); const pq = loadPack('pre-publish-qa'); const bible = loadPack('gbp-bible-B1-B8');
  const query = req?.query || {};
  let result = null; let draft = null;
  if (input.run && query.action === 'test') {
    draft = { channel: String(query.channel || 'facebook'), text: String(query.text || '').slice(0, 5000), mediaUrl: String(query.media_url || '').trim(), mediaType: query.media_type === 'video' ? 'video' : 'image', audio: String(query.audio || '').trim(), link: String(query.link || '').trim(), profile: String(query.profile || `project:${project?.id || 0}`), shareOf: String(query.share_of || '').trim(), postType: String(query.post_type || 'update'), verified: { claims: query.verified === '1' } };
    const ctx = await qaContextFor({ projectId: project?.id || 0, workspaceId: workspace.id }, draft);
    result = prePublishQA(draft, project ? { ...ctx, project } : ctx);
  }
  const rulesRows = [...spl.rules, ...pq.rules, ...bible.rules.filter((r) => r.automatable.mode === 'qa')].map((r) => ({ id: r.id, block: r.block, rule: r.text, severity: r.severity, enforced: r.automatable.automatable === 'yes' ? `gate: ${r.automatable.check}` : 'manual', source: r.source }));
  const n = rulesRows.filter((r) => r.enforced.startsWith('gate')).length;
  return {
    state: 'ok', view: 'social-poster-rules',
    kpis: [{ label: 'Rules', value: rulesRows.length, sub: `${n} enforced by the gate · ${rulesRows.length - n} manual` }, { label: 'Word lists', value: (spl.lists.profanity.length + spl.lists.religion.length + spl.lists.politics.length), sub: 'profanity, religion, politics' }, { label: 'Known-true phones', value: loadFacts().phones.length, sub: 'data/facts.json (public values)' }, { label: 'Where it runs', value: 'every publish', sub: 'queue, publish now, scheduled job' }],
    tables: [{ title: 'Rules behind the publish gate', columns: [{ key: 'id', label: 'Id' }, { key: 'block', label: 'Block', kind: 'chip' }, { key: 'rule', label: 'Rule' }, { key: 'severity', label: 'Severity', kind: 'chip' }, { key: 'enforced', label: 'Enforced' }, { key: 'source', label: 'Source doc', hidden: true }], rows: rulesRows, note: 'Sources: memory/social-posting-laws, pre-publish-qa skill, gbp-bible B1, OUTPUT.md brand content rules.' }],
    extra: { result, draft, channels: ['facebook', 'fb_group', 'instagram', 'gbp', 'linkedin', 'tiktok', 'pinterest', 'youtube_short'] },
    source: { name: 'data/rules/social-posting-laws.json + pre-publish-qa.json + gbp-bible-B1-B8.json', cost: 0 },
    computed: 'prePublishQA(draft) runs on every queue, publish-now and scheduled publish. A block stops the action and shows the failing rule ids; warnings do not stop it. Phone, URL, licence and price claims are blocked unless they match data/facts.json or the owner ticks "I verified these" (recorded as released). Cadence caps are warnings because the account age of each profile is not known here. Empty drafts are blocked: nothing readable is never a pass.',
  };
});

// ---------------------------------------------------------------- Apps > Agents
registerTool('apps/agents', async ({ user, workspace }) => {
  if (!isOwner(user, workspace)) return ownerOnly('Agents');
  return {
    state: 'ok', view: 'apps-agents',
    kpis: [{ label: 'Agents and routines', value: AGENTS.length }, { label: 'Rule packs loaded', value: PACKS.length, sub: `${packSummary().reduce((n, p) => n + p.total, 0)} rules` }, { label: 'Read-only', value: 'yes', sub: 'nothing here starts or edits an agent' }],
    tables: [{ title: 'Rule packs (data/rules)', columns: [{ key: 'title', label: 'Pack' }, { key: 'total', label: 'Rules', align: 'right' }, { key: 'automatable', label: 'Automatable', align: 'right' }, { key: 'manual', label: 'Manual', align: 'right' }, { key: 'source', label: 'Source skill' }], rows: packSummary().map((p) => ({ title: p.title, total: p.total, automatable: p.automatable, manual: p.manual, source: p.source })) }],
    extra: { agents: AGENTS },
    source: { name: 'docs/KNOWLEDGE-INVENTORY.md sections 1 and 6', cost: 0 },
    computed: 'Descriptions are copied from the agents\' own goal and routine files; nothing is fetched. Credential lines are variable NAMES only.',
  };
});

void locationName;
