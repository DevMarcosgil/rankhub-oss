// Site Redesign (2026-11-30): the competitor layout learner. On an explicit Run press it
// fingerprints the project's own pages and the homepages of the sites that outrank it, diffs
// the layouts, and returns a redesign PROPOSAL: prioritized moves (each tied to the competitor
// pattern it copies and why), per-page HTML/CSS fix snippets, and a full landing-page template
// implementing the consensus layout with the project's content slots marked.
//
// Competitor sources, in order: (1) domains typed into the page's Competitors input; (2) live
// DataForSEO SERPs for the project's tracked money keywords (Run press only, cached 7 days,
// cost shown on the page); (3) $0 — the link repository's seeded competitors for the vertical
// the project's own domain belongs to (2026-10-02 competitor research).
// Drafts only: nothing here is ever applied to a live site.
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { fetchPage } from '../engines/crawler.js';
import { fingerprintPage, mergeFingerprints, diffFingerprints, consensusLayout, buildProposal, SECTION_LABELS } from '../seo/layout-fingerprint.js';
import { competitorSeeds } from '../backlinks/repository.js';
import { loadCompetitorData } from '../backlinks/intersect.js';

const rootOf = (host) => String(host || '').toLowerCase().replace(/^www\./, '').split('.').slice(-2).join('.');
const MAX_COMPETITORS = 5;

async function ownUrls(project) {
  const home = `https://${project.domain}/`;
  const crawl = await one('SELECT id FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [project.id]).catch(() => null);
  if (!crawl) return [home];
  const rows = await q(
    `SELECT p.url, COUNT(l.id) AS inlinks FROM crawl_pages p
     LEFT JOIN crawl_links l ON l.crawl_id = p.crawl_id AND l.to_url = p.url AND l.internal = 1
     WHERE p.crawl_id = ? AND p.status = 200 GROUP BY p.url ORDER BY inlinks DESC LIMIT 3`,
    [crawl.id]).catch(() => []);
  const urls = [home];
  for (const r of rows) if (r.url && !urls.includes(r.url) && urls.length < 3) urls.push(r.url);
  return urls;
}

function seededCompetitors(projectDomain) {
  const data = loadCompetitorData();
  const mine = rootOf(projectDomain);
  for (const [vertical, v] of Object.entries(data?.verticals || {})) {
    const ours = (v.ourSites || []).map((s) => rootOf(typeof s === 'string' ? s : (s.domain || s.url || '')));
    if (!ours.includes(mine)) continue;
    return {
      vertical,
      domains: competitorSeeds(data).filter((c) => c.vertical === vertical)
        .sort((a, b) => (b.refdomains?.length || 0) - (a.refdomains?.length || 0))
        .slice(0, MAX_COMPETITORS).map((c) => c.domain),
    };
  }
  return { vertical: null, domains: [] };
}

async function serpCompetitors(ctx, project) {
  const { dfs, input } = ctx;
  if (!dfs?.isConfigured()) return { domains: [], cost: 0, keywords: [] };
  const kws = input?.keyword
    ? [String(input.keyword)]
    : (await q('SELECT keyword FROM keywords WHERE project_id = ? ORDER BY volume DESC LIMIT 3', [project.id]).catch(() => [])).map((k) => k.keyword);
  if (!kws.length) return { domains: [], cost: 0, keywords: [] };
  const tally = new Map();
  let cost = 0;
  for (const kw of kws) {
    const res = await dfs.call('serp/google/organic/live/regular', { keyword: kw, location_code: input?.location || 2840, language_code: 'en', depth: 10 }, { ttlDays: 7 }).catch(() => null);
    if (!res) continue;
    cost += res.cost || 0;
    for (const it of dfs.items(res).filter((i) => i.type === 'organic')) {
      const d = rootOf(it.domain || '');
      if (d && d !== rootOf(project.domain)) tally.set(d, (tally.get(d) || 0) + 1);
    }
  }
  return { domains: [...tally.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_COMPETITORS).map(([d]) => d), cost, keywords: kws };
}

const fetchFp = async (url) => {
  const res = await fetchPage(url).catch(() => null);
  return { fp: fingerprintPage({ url, html: res && res.status === 200 ? res.html : null }), ok: !!(res && res.status === 200) };
};

registerTool('seo/site-redesign', async (ctx) => {
  const { project, input, req } = ctx;
  if (!project) return { state: 'empty', message: 'Pick a project: the redesign proposer learns from one market at a time.' };
  const runAction = { label: 'Run the layout crawl + build the proposal', href: `/seo/site-redesign?project=${project.id}`, method: 'post', body: { run: 1 } };
  if (!input?.run) {
    const seeded = seededCompetitors(project.domain);
    return {
      state: 'empty',
      message: `Press Run to crawl ${project.domain} and the top competing sites, fingerprint how their pages are built (hero, section order, CTAs, trust proof, schema), and get a redesign proposal: what to add, move and fix — with draft HTML/CSS and a full template. ${seeded.domains.length ? `Seeded competitors for your market (${seeded.vertical}): ${seeded.domains.join(', ')}.` : 'No seeded competitors match this domain — type competitors into the Competitors input, or the run will read live SERPs for your tracked keywords.'} The proposal is a draft; nothing is applied to the live site.`,
      actions: [runAction],
      computed: 'Own-site and competitor fetches cost $0. If no competitors are seeded or typed in, the run reads live DataForSEO SERPs for up to 3 tracked keywords (cached 7 days) and the page shows the exact cost.',
    };
  }

  // --- competitors: typed > SERP (only when nothing seeded/typed) > seeded ---
  let compDomains = [];
  let compSource = '';
  let serpCost = 0;
  const typed = String(input?.competitors || req?.query?.competitors || '').split(/[\n,]/).map((s) => rootOf(s.trim().replace(/^https?:\/\//, '').split('/')[0])).filter((d) => d && d.includes('.'));
  if (typed.length) { compDomains = [...new Set(typed)].slice(0, MAX_COMPETITORS); compSource = 'typed into the page'; }
  if (!compDomains.length) {
    const seeded = seededCompetitors(project.domain);
    if (seeded.domains.length) { compDomains = seeded.domains; compSource = `link repository seeds (${seeded.vertical}, 2026-10-02 research)`; }
  }
  if (!compDomains.length) {
    const serp = await serpCompetitors(ctx, project);
    compDomains = serp.domains; serpCost = serp.cost;
    compSource = serp.domains.length ? `live SERPs for tracked keywords (${serp.keywords.join('; ')})` : 'none found';
  }
  if (!compDomains.length) {
    return { state: 'needs', message: 'No competitors could be determined: none typed in, none seeded for this domain\'s market, and no tracked keywords with a configured SERP source.', needs: { what: 'Competitor domains (type them into the Competitors input) or tracked keywords + DataForSEO', envVar: 'DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD' }, actions: [runAction] };
  }

  // --- fingerprint everything ---
  const ownPages = [];
  for (const url of await ownUrls(project)) ownPages.push((await fetchFp(url)).fp);
  const own = mergeFingerprints(ownPages);
  const comps = [];
  const compStatus = [];
  for (const d of compDomains) {
    const { fp, ok } = await fetchFp(`https://${d}/`);
    compStatus.push(`${d} → ${ok ? 'fingerprinted' : 'fetch failed'}`);
    if (ok) comps.push(fp);
  }
  if (!comps.length) return { state: 'error', message: `Every competitor fetch failed (${compStatus.join(' · ')}). The proposal needs at least one live competitor page.`, actions: [runAction] };

  const biz = await one('SELECT results FROM listing_checks WHERE project_id = ? ORDER BY id DESC LIMIT 1', [project.id]).catch(() => null);
  let phone = '';
  try { phone = JSON.parse(biz?.results || '{}')?.business?.phone || ''; } catch { phone = ''; }
  const brand = { name: project.name || project.domain, domain: project.domain, phone, phoneTel: phone ? `tel:+1${phone.replace(/\D/g, '').slice(-10)}` : '' };
  const proposal = buildProposal({ own, competitors: comps, brand });
  const cons = consensusLayout(comps);
  const gaps = diffFingerprints(own, comps);

  return {
    state: 'ok',
    verdict: { label: `${proposal.gapCount} layout gaps vs ${comps.length} competitors`, tone: proposal.gapCount > 8 ? 'bad' : proposal.gapCount > 3 ? 'warn' : 'good', why: `Consensus layout: ${proposal.sectionOrder.map((k) => SECTION_LABELS[k] || k).join(' → ')}. Your page order: ${own.sectionKinds.map((k) => SECTION_LABELS[k] || k).join(' → ') || '—'}.` },
    kpis: [
      { label: 'Competitors fingerprinted', value: comps.length, sub: compSource },
      { label: 'Layout gaps', value: proposal.gapCount, sub: `${proposal.moves.filter((m) => m.priority === 1).length} priority 1` },
      { label: 'Your sections', value: own.sectionKinds.length, sub: own.sectionKinds.map((k) => SECTION_LABELS[k] || k).join(' · ') || '—' },
      { label: 'Your services listed', value: own.services?.count || 0, sub: `competitor median ${Math.max(0, ...comps.map((c) => c.services?.count || 0))} max` },
    ],
    tables: [
      {
        title: 'Redesign moves — in priority order, each tied to the competitor pattern',
        columns: [
          { key: 'rank', label: '#', align: 'right', kind: 'int' },
          { key: 'title', label: 'Move' },
          { key: 'evidence', label: 'Competitor evidence' },
          { key: 'why', label: 'Why' },
          { key: 'fix', label: 'Draft fix (snippet)' },
        ],
        rows: proposal.moves.map((m) => ({ rank: m.rank, title: m.title, evidence: m.evidence, why: m.why, fix: m.snippet || 'Covered by the full template below — no standalone snippet.' })),
      },
      {
        title: 'Feature consensus — who has what',
        columns: [{ key: 'feature', label: 'Feature' }, { key: 'have', label: 'Competitors with it', align: 'right' }, { key: 'yours', label: 'Yours' }],
        rows: Object.entries(cons.featureStats).map(([key, st]) => ({ feature: key, have: `${st.have} of ${st.of}`, yours: own.features?.[key] ? 'yes' : 'NO' })),
      },
    ],
    extra: { templateHtml: proposal.templateHtml, sectionOrder: proposal.sectionOrder, pageFixes: proposal.pageFixes, ownFingerprint: own, competitorDomains: comps.map((c) => c.domain), gaps },
    actions: [runAction],
    source: { name: `Live fetch of ${project.domain} + ${compDomains.join(', ')} ($0)${serpCost ? ` + DataForSEO SERPs` : ''}: ${compStatus.join(' · ')}`, fetchedAt: new Date(), cost: serpCost, cached: false },
    computed: 'Fingerprints read the homepage of each competitor and the project homepage + top crawl pages: hero contents, heading-anchored section order, CTAs by zone, trust signals (rating, review count, badges), named services, feature flags (FAQ, gallery, financing, chat, map, sticky bar) and JSON-LD schema types. A gap fires when at least half the fingerprinted competitors have the pattern and the project does not; priorities weight conversion patterns first. The template implements the consensus section order with the project\'s real name/phone and marked content slots — ratings and review counts are slots, never invented numbers. Everything is a proposal draft; applying it happens in the site theme, by hand.',
  };
});
