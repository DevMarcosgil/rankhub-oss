// SEO Optimizer — the action queue (Marcos, 2026-11-29: "a true optimizer that works — not just
// statistics, but what actually moves the needle").
//
// Pure functions over normalized inputs. Every action carries: the issue, why it matters (with the real
// numbers), an estimated monthly click gain WITH its formula inputs (estimates are labeled, never
// dressed up as measurements), and a generated fix DRAFT. Drafts are proposals for the owner to approve
// and apply — nothing here publishes, sends or writes anywhere.
//
// Inputs:
//   queryPages: GSC rows [{ query, page, clicks, impressions, ctr, position }] (last 28 days)
//   pages:      GSC rows [{ page, clicks, impressions, ctr, position }]
//   titles:     { [page]: { title, description } } from the latest site crawl (may be sparse)
//   inlinks:    [{ page, inlinks, sources: [fromUrl, ...] }] internal-link counts from the latest crawl
//   topPages:   [page, ...] strongest pages by impressions (internal-link donors)
//   issues:     audit rows [{ ruleId, severity, url, detail }] from the latest crawl
//   brand:      display name used in drafted titles/metas

// Expected CTR by average position (industry rule-of-thumb curve, stated on the page as an estimate).
export const EXPECTED_CTR = { 1: 0.28, 2: 0.15, 3: 0.11, 4: 0.08, 5: 0.06, 6: 0.05, 7: 0.04, 8: 0.03, 9: 0.025, 10: 0.02 };
export const expectedCtr = (position) => EXPECTED_CTR[Math.max(1, Math.min(10, Math.round(Number(position) || 10)))] ?? 0.01;

const titleCase = (s) => String(s || '').replace(/\s+/g, ' ').trim().replace(/\b\w/g, (c) => c.toUpperCase());
const pathLabel = (u) => { try { const p = new URL(u).pathname.replace(/\/$/, ''); return p || '/'; } catch { return String(u || ''); } };

// Drafted title candidates for a page whose top query is known. Deterministic templates, length-capped.
export function draftTitles({ query, brand, currentTitle } = {}) {
  const q = titleCase(query);
  const out = [];
  if (q) {
    out.push(brand ? `${q} | ${brand}` : q);
    out.push(brand ? `${q} — Costs, Options & Booking | ${brand}` : `${q} — Costs, Options & Booking`);
  }
  return [...new Set(out.filter((t) => t && t.length <= 60 && t !== (currentTitle || '')))].slice(0, 2);
}

export function draftMeta({ query, brand } = {}) {
  const q = String(query || '').trim();
  if (!q) return null;
  const text = `${titleCase(q)}: what it costs, how it works, and how to get it scheduled. ${brand ? `${brand} — ` : ''}see real options and book online.`;
  return text.length <= 155 ? text : `${text.slice(0, 152)}...`;
}

function strikingDistance(queryPages) {
  const out = [];
  for (const r of queryPages || []) {
    const pos = Number(r.position);
    if (!(pos >= 4 && pos <= 20) || Number(r.impressions) < 10) continue;
    const gain = Math.round(Number(r.impressions) * Math.max(0, expectedCtr(3) - expectedCtr(pos)));
    out.push({
      type: 'striking-distance',
      page: r.page, query: r.query,
      title: `Push "${r.query}" from #${Math.round(pos)} toward the top 3`,
      why: `${Number(r.impressions)} impressions in 28 days at position ${pos.toFixed(1)} with ${Number(r.clicks)} clicks. Positions 4–20 are the cheapest wins in search: the page already ranks, it just needs strength.`,
      gain, gainBasis: `impressions × (expected CTR at #3 ${expectedCtr(3)} − at #${Math.round(pos)} ${expectedCtr(pos)})`,
      fix: {
        kind: 'content-brief',
        draft: [
          `Target query: ${r.query} (now #${pos.toFixed(1)}, ${Number(r.impressions)} impressions / 28d)`,
          `Add a section that answers "${r.query}" directly in the first 150 words, with an H2 using the query's words.`,
          'Add 2–3 internal links to this page from the strongest related pages (see the internal-link actions).',
          'Add an FAQ block (3 questions people ask about this) with FAQ schema.',
          'Re-check position in 14 days; if it stalls above #8, the page needs depth, not tweaks.',
        ].join('\n'),
      },
    });
  }
  return out;
}

function lowCtr(pages, queryPages, titles, brand) {
  const topQueryByPage = new Map();
  for (const r of queryPages || []) {
    const cur = topQueryByPage.get(r.page);
    if (!cur || Number(r.impressions) > Number(cur.impressions)) topQueryByPage.set(r.page, r);
  }
  const out = [];
  for ( const p of pages || []) {
    const pos = Number(p.position); const imp = Number(p.impressions); const ctr = Number(p.ctr);
    if (!(imp >= 100) || !(pos >= 1 && pos <= 10)) continue;
    const exp = expectedCtr(pos);
    if (!(ctr < exp * 0.6)) continue;
    const top = topQueryByPage.get(p.page);
    const cur = titles?.[p.page] || {};
    out.push({
      type: 'ctr-rewrite',
      page: p.page, query: top?.query || null,
      title: `Rewrite the title/meta for ${pathLabel(p.page)} — CTR ${Math.round(ctr * 1000) / 10}% at #${Math.round(pos)}`,
      why: `${imp} impressions at position ${pos.toFixed(1)} but only ${Math.round(ctr * 1000) / 10}% click through (a page at #${Math.round(pos)} typically earns ~${Math.round(exp * 100)}%). The ranking is fine; the snippet is losing the click.`,
      gain: Math.round(imp * (exp - ctr)),
      gainBasis: `impressions × (expected CTR at #${Math.round(pos)} ${exp} − actual ${Math.round(ctr * 1000) / 1000})`,
      fix: {
        kind: 'title-meta-draft',
        currentTitle: cur.title || null,
        currentMeta: cur.description || null,
        draftTitles: draftTitles({ query: top?.query, brand, currentTitle: cur.title }),
        draftMeta: draftMeta({ query: top?.query, brand }),
        note: 'Draft only — approve it, then paste it into the page. Nothing is published from here.',
      },
    });
  }
  return out;
}

function cannibalization(queryPages) {
  const byQuery = new Map();
  for (const r of queryPages || []) {
    if (!byQuery.has(r.query)) byQuery.set(r.query, []);
    byQuery.get(r.query).push(r);
  }
  const out = [];
  for (const [query, rows] of byQuery) {
    const pages = rows.filter((r) => Number(r.impressions) >= 5);
    if (pages.length < 2) continue;
    const sorted = [...pages].sort((a, b) => Number(b.clicks) - Number(a.clicks) || Number(b.impressions) - Number(a.impressions));
    const winner = sorted[0];
    const others = sorted.slice(1);
    const totalImp = pages.reduce((n, r) => n + Number(r.impressions), 0);
    out.push({
      type: 'cannibalization',
      page: winner.page, query,
      title: `"${query}" is split across ${pages.length} pages`,
      why: `${pages.map((r) => `${pathLabel(r.page)} (#${Math.round(Number(r.position))}, ${Number(r.impressions)} imp)`).join(' · ')}. Google keeps swapping which page to rank, so neither builds authority.`,
      gain: Math.round(totalImp * 0.05),
      gainBasis: 'total impressions × 5% (conservative consolidation estimate)',
      fix: {
        kind: 'consolidation-plan',
        draft: [
          `Keep ${winner.page} as the page for "${query}" (most clicks today).`,
          ...others.map((r) => `On ${r.page}: retitle/reangle it away from "${query}", and add an internal link to the keeper with anchor "${query}".`),
          'If a weaker page has no distinct purpose, merge its unique content into the keeper and redirect it.',
        ].join('\n'),
      },
    });
  }
  return out;
}

function orphanLinks(inlinks, queryPages, topPages) {
  const topQueryByPage = new Map();
  for (const r of queryPages || []) {
    const cur = topQueryByPage.get(r.page);
    if (!cur || Number(r.impressions) > Number(cur.impressions)) topQueryByPage.set(r.page, r);
  }
  const donors = (topPages || []).slice(0, 8);
  const out = [];
  for (const p of inlinks || []) {
    if (Number(p.inlinks) > 0) continue;
    const top = topQueryByPage.get(p.page);
    const imp = Number(top?.impressions || 0);
    const sources = donors.filter((d) => d !== p.page).slice(0, 3);
    if (!sources.length) continue;
    out.push({
      type: 'internal-links',
      page: p.page, query: top?.query || null,
      title: `Add internal links to ${pathLabel(p.page)} — it has none`,
      why: `The latest crawl found 0 internal links to this page${imp ? `, yet it still earned ${imp} impressions in 28 days` : ''}. Pages nobody links to are the pages Google trusts least.`,
      gain: Math.round(imp * 0.05) + 1,
      gainBasis: 'impressions × 5% + 1 (internal links lift crawl priority and relevance)',
      fix: {
        kind: 'internal-link-insertions',
        draft: sources.map((s) => `On ${s}: link to ${p.page} with anchor "${top?.query || pathLabel(p.page)}".`).join('\n'),
        note: 'Draft insertions — approve, then add them in the page editor. Nothing is changed from here.',
      },
    });
  }
  return out;
}

const SEVERITY_GAIN = { error: 25, high: 25, warning: 8, medium: 8, notice: 2, low: 2 };
function auditActions(issues) {
  const byRule = new Map();
  for (const i of issues || []) {
    const key = `${i.ruleId}|${i.severity}`;
    if (!byRule.has(key)) byRule.set(key, { ruleId: i.ruleId, severity: i.severity, urls: [] });
    byRule.get(key).urls.push(i.url);
  }
  const out = [];
  for (const g of byRule.values()) {
    out.push({
      type: 'audit-fix',
      page: g.urls[0], query: null,
      title: `Fix audit rule ${g.ruleId} on ${g.urls.length} page${g.urls.length > 1 ? 's' : ''}`,
      why: `The latest site crawl flagged ${g.ruleId} (${g.severity}) on ${g.urls.length} page(s)${g.urls.length ? `: ${g.urls.slice(0, 3).map(pathLabel).join(', ')}${g.urls.length > 3 ? '…' : ''}` : ''}. Crawl and index problems cap every other gain on this list.`,
      gain: (SEVERITY_GAIN[String(g.severity).toLowerCase()] ?? 3) * Math.min(g.urls.length, 5),
      gainBasis: `severity weight ${SEVERITY_GAIN[String(g.severity).toLowerCase()] ?? 3} × affected pages (capped at 5)`,
      fix: { kind: 'audit-fix', draft: `Open Site Audit for rule ${g.ruleId} — it lists each page and the exact fix. Work the errors before warnings.` },
    });
  }
  return out;
}

// ---- AISEO-027: Search Console generative-AI appearances ----
// GSC reports AI Overview impressions per query (searchAppearance dimension, 2026 rollout) —
// first-party AI-visibility data, free. shapeGenAi normalizes the two raw GSC reads (appearance
// totals + the AI-filtered query rows) into the shape genAiActions consumes. supported=false when
// the property returns no appearance data at all (older property / rollout not reached): the
// optimizer then says so instead of inventing AI numbers.
export function shapeGenAi(appearanceRows = [], queryRows = []) {
  const appearances = (appearanceRows || [])
    .filter((r) => /AI/i.test(String(r.searchAppearance || '')))
    .map((r) => ({ name: r.searchAppearance, clicks: Number(r.clicks) || 0, impressions: Number(r.impressions) || 0, ctr: Number(r.ctr) || 0, position: Number(r.position) || 0 }));
  const aiQueries = (queryRows || []).map((r) => ({ query: r.query, page: r.page, clicks: Number(r.clicks) || 0, impressions: Number(r.impressions) || 0, ctr: Number(r.ctr) || 0, position: Number(r.position) || 0 }));
  return { supported: appearances.length > 0 || aiQueries.length > 0, appearances, aiQueries };
}

function genAiActions(genAi, queryPages) {
  if (!genAi?.supported) return [];
  const classic = new Map((queryPages || []).map((r) => [`${r.query}|${r.page}`, r]));
  const out = [];
  const seen = new Set();
  for (const r of [...genAi.aiQueries].sort((a, b) => b.impressions - a.impressions)) {
    if (out.length >= 5) break;
    const key = `${r.query}|${r.page}`;
    if (seen.has(key) || !(r.impressions >= 5)) continue;
    seen.add(key);
    const base = classic.get(key);
    const ctrGap = base ? Math.max(0, expectedCtr(3) - Number(r.ctr || 0)) : 0.02;
    const gain = Math.max(1, Math.round(r.impressions * (base ? ctrGap : 0.02)));
    out.push({
      type: 'ai-visibility',
      page: r.page, query: r.query,
      title: `Win the AI answer for "${r.query}" — ${r.impressions} AI Overview impressions, ${r.clicks} clicks`,
      why: `Google already shows an AI Overview for "${r.query}" and this page appears in that data (${r.impressions} impressions in 28 days, CTR ${Math.round(r.ctr * 1000) / 10}%). AI answers cite pages that answer the question directly and quotably; a page that only ranks under the answer keeps the impression and loses the visit.`,
      gain,
      gainBasis: base ? `AI impressions × (expected CTR at #3 ${expectedCtr(3)} − actual AI CTR ${Math.round(r.ctr * 1000) / 1000})` : 'AI impressions × 2% (conservative: a small share of AI impressions converts to visits once the page is the quotable source)',
      fix: {
        kind: 'answer-block',
        draft: [
          `Target query: ${r.query} (AI Overview, ${r.impressions} impressions / 28d)`,
          `Add a 40–60 word answer block directly under the H1 of ${pathLabel(r.page)} that answers "${r.query}" in plain sentences, with the key number or step first — AI answers lift short, self-contained passages.`,
          'Add an FAQ block (3 questions buyers ask about this) with FAQPage schema.',
          'Put one first-party fact only this business can state (a real price range, a real timeframe, a count of jobs done) in the answer block — generic text is what AI answers replace, not cite.',
          'Re-check in 14 days: the win is clicks and citations from the AI appearance row, not the classic position alone.',
        ].join('\n'),
      },
    });
  }
  return out;
}

// --- Bing (2026-11-30) ---------------------------------------------------------------------------
// Bing Webmaster query/page rows arrive in the same shapes as GSC (see src/integrations/bing.js
// normalizers), so the same math applies — but the actions are tagged source: 'bing' and titled
// "Bing: ..." so the owner never mistakes one engine's numbers for the other's. Gains are computed
// from Bing's OWN impressions (Bing is a smaller engine; no cross-engine scaling is applied or
// implied). Bing query stats carry no page grain, so Bing striking-distance drafts say so.
function bingStrikingDistance(queryPages) {
  return strikingDistance(queryPages).map((a) => ({
    ...a,
    type: 'bing-striking-distance',
    source: 'bing',
    title: `Bing: ${a.title.charAt(0).toLowerCase()}${a.title.slice(1)}`,
    why: `${a.why} (Bing Webmaster data; Bing does not report which page ranked, so the brief targets the query site-wide.)`,
    gainBasis: `Bing impressions × (expected CTR at #3 − at current position), same curve as the Google rows`,
  }));
}

function bingLowCtr(pages, queryPages, titles, brand) {
  return lowCtr(pages, queryPages, titles, brand).map((a) => ({
    ...a,
    type: 'bing-ctr-rewrite',
    source: 'bing',
    title: `Bing: ${a.title.charAt(0).toLowerCase()}${a.title.slice(1)}`,
    gainBasis: `Bing impressions × (expected CTR at position − actual Bing CTR)`,
  }));
}

// buildQueue(inputs) -> actions sorted by estimated gain desc, each with a stable rank. Pure.
// Optional inputs bingQueryPages / bingPages (Bing Webmaster rows) add Bing-tagged actions.
export function buildQueue(inputs = {}) {
  const actions = [
    ...strikingDistance(inputs.queryPages),
    ...lowCtr(inputs.pages, inputs.queryPages, inputs.titles, inputs.brand),
    ...cannibalization(inputs.queryPages),
    ...orphanLinks(inputs.inlinks, inputs.queryPages, inputs.topPages),
    ...auditActions(inputs.issues),
    ...genAiActions(inputs.genAi, inputs.queryPages),
    ...bingStrikingDistance(inputs.bingQueryPages),
    ...bingLowCtr(inputs.bingPages, inputs.bingQueryPages, inputs.titles, inputs.brand),
  ];
  actions.sort((a, b) => b.gain - a.gain);
  return actions.map((a, i) => ({ rank: i + 1, ...a, source: a.source || 'google' }));
}
