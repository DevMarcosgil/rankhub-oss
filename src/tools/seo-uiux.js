// UI/UX Checker (2026-11-30): the human side of the Site Audit. On an explicit Run press it
// fetches the project's homepage + top landing pages from the live site ($0, own fetch), reads
// their declared CSS, and runs src/seo/uiux-audit.js — mobile layout, visual hierarchy,
// conversion elements, accessibility basics, stability signals and HTML/CSS hygiene. Every
// issue carries the measured declaration as evidence and a concrete CSS/HTML fix SNIPPET.
// Drafts only: nothing here edits the site, ever. A plain GET never fetches anything.
import { registerTool } from './registry.js';
import { q, one } from '../db.js';
import { fetchPage, parsePage } from '../engines/crawler.js';
import { analyzeUiuxPage, summarizeUiux } from '../seo/uiux-audit.js';

const MAX_PAGES = 5;
const MAX_CSS = 3;

async function pickPages(project) {
  const home = `https://${project.domain}/`;
  const crawl = await one('SELECT id FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [project.id]).catch(() => null);
  if (!crawl) return [home];
  const rows = await q(
    `SELECT p.url, COUNT(l.id) AS inlinks FROM crawl_pages p
     LEFT JOIN crawl_links l ON l.crawl_id = p.crawl_id AND l.to_url = p.url AND l.internal = 1
     WHERE p.crawl_id = ? AND p.status = 200 GROUP BY p.url ORDER BY inlinks DESC LIMIT ?`,
    [crawl.id, MAX_PAGES]).catch(() => []);
  const urls = [home];
  for (const r of rows) { if (r.url && !urls.includes(r.url) && urls.length < MAX_PAGES) urls.push(r.url); }
  return urls;
}

registerTool('seo/uiux-checker', async (ctx) => {
  const { project, input } = ctx;
  if (!project) return { state: 'empty', message: 'Pick a project: the UI/UX checker scores one business site at a time.' };
  const runAction = { label: 'Run the UI/UX check on the live site (free)', href: `/seo/uiux-checker?project=${project.id}`, method: 'post', body: { run: 1 } };
  if (!input?.run) {
    return {
      state: 'empty',
      message: `Press Run to fetch ${project.domain}'s homepage and top landing pages and score what a phone visitor actually gets: tap targets, the fold, the call button, the form, the trust proof. The Site Audit scores the crawler's view; this scores the customer's.`,
      actions: [runAction],
      computed: 'Checks read what the page source declares (viewport, font sizes, declared tap-target heights, declared color pairs, image dimensions) — there is no layout engine, so no rendered-pixel claims are made. Fetching your own site costs $0.',
    };
  }

  const urls = await pickPages(project);
  const pages = [];
  const fetched = [];
  let cssTexts = [];
  for (const [i, url] of urls.entries()) {
    const res = await fetchPage(url).catch(() => null);
    const html = res && res.status === 200 ? res.html : null;
    if (i === 0 && html) {
      const sheets = parsePage(html, url).stylesheets || [];
      for (const sheet of sheets.slice(0, MAX_CSS)) {
        const css = await fetchPage(sheet).catch(() => null);
        if (css?.html) cssTexts.push(css.html);
      }
    }
    pages.push({ url, weight: i === 0 ? 2 : 1, ...analyzeUiuxPage({ url, html, cssTexts: i === 0 ? cssTexts : [] }) });
    fetched.push(`${url} → ${res ? (res.error || res.status) : 'fetch failed'}`);
  }
  const s = summarizeUiux(pages);
  const tone = s.score >= 80 ? 'good' : s.score >= 55 ? 'warn' : 'bad';

  return {
    state: 'ok',
    verdict: { label: `UI/UX score ${s.score}/100`, tone, why: `${s.issues.length} issue(s) across ${s.pagesChecked} page(s), ${s.critical} critical. The Site Audit can pass 91/100 while this fails — different question: can a person on a phone act?` },
    kpis: [
      { label: 'UI/UX score', value: `${s.score}/100`, sub: 'homepage counts double' },
      { label: 'Issues', value: s.issues.length, sub: `${s.critical} critical` },
      { label: 'Pages checked', value: s.pagesChecked, sub: 'homepage + top landing pages from the latest crawl' },
      { label: 'Worst category', value: Object.values(s.byCategory).sort((a, b) => a.score - b.score)[0]?.label || '—', sub: Object.values(s.byCategory).map((c) => `${c.label} ${c.score}`).join(' · ') },
    ],
    tables: [
      {
        title: 'Category scores',
        columns: [{ key: 'label', label: 'Category' }, { key: 'score', label: 'Score /100', align: 'right', kind: 'int' }, { key: 'deduction', label: 'Points lost', align: 'right' }],
        rows: Object.values(s.byCategory).map((c) => ({ label: c.label, score: c.score, deduction: c.deduction })),
      },
      {
        title: 'Issue queue — worst first, every fix is a draft snippet',
        columns: [
          { key: 'page', label: 'Page' },
          { key: 'title', label: 'Issue' },
          { key: 'evidence', label: 'Measured evidence' },
          { key: 'why', label: 'Why it costs you' },
          { key: 'fix', label: 'Fix (draft snippet)' },
        ],
        rows: s.issues.map((i) => ({ page: String(i.page || '').replace(/^https?:\/\//, ''), title: i.title, evidence: i.evidence, why: i.why, fix: [i.fix?.snippet, i.fix?.note].filter(Boolean).join('\n') })),
      },
    ],
    actions: [runAction],
    source: { name: `Live fetch of ${project.domain} (own crawler fetch, $0): ${fetched.join(' · ')}`, fetchedAt: new Date(), cost: 0, cached: false },
    computed: 'Score = 100 minus per-category deductions (Mobile 25, Conversion 25, Accessibility 20, Hierarchy 15, Stability 10, Hygiene 5), homepage weighted ×2. Checks read declared source only: viewport content, CSS font sizes, declared tap-target heights vs the 44px floor, declared color/background pairs vs the WCAG 4.5:1 ratio, image width/height attributes, heading outline, landmark elements, duplicate ids. Above-the-fold = header + hero block. Nothing is edited or published from this page — snippets are drafts to apply in the site theme.',
  };
});
