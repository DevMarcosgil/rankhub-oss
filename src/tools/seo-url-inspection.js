// SEO > Indexing > URL Inspection (flag SEO_URL_INSPECTION, default off). Engine: src/engines/url-inspection.js.
// Read only. A press (POST, run) asks Google for up to five URLs that are not already answered today and renders the
// results on the same page. Answers are stored, so a reload reads storage and never calls Google again. Free; counted
// against the project's daily quota (config.seo.urlInspectionDaily). No typed URL is echoed into a redirect or a link.
import { registerTool } from './registry.js';
import { can } from '../security.js';
import { config } from '../config.js';
import { getConnector } from '../integrations/google.js';
import * as UI from '../engines/url-inspection.js';
import { normDomain } from '../engines/indexnow.js';

const COMPUTED = 'Source: the Google Search Console URL Inspection API, on the property this project picked on its Google connection. It reports what Google last saw for the URL (index verdict, coverage, last crawl, the canonical Google chose, mobile usability). It does not request indexing. Answers are stored per URL per UTC day; a reload shows the stored answer and makes no call. Each call counts against the project\'s daily quota.';

const fmt = (d) => (d ? new Date(d).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : null);
const list = (raw) => String(raw || '').split(/[\r\n]+/).map((s) => s.trim()).filter(Boolean);

// Fixed states only; nothing typed by the user is echoed into a message or a link.
function stateMessage(state, siteUrl) {
  if (state === 'needs_connect') return { what: 'a Google connection', how: 'Connect Google on Traffic, then pick the Search Console property for this project.' };
  if (state === 'needs_site') return { what: 'a Search Console property', how: 'Traffic, then Get Started: pick the Search Console property for this project.' };
  if (state === 'unlisted') return { what: 'a listed property', how: `${siteUrl || 'The property'} is not in the list Google gave this connection. Reconnect Google, then pick it again.` };
  if (state === 'unverified') return { what: 'a verified property', how: `${siteUrl || 'The property'} is not verified for this Google account. Verify it in Search Console first.` };
  return { what: 'Search Console', how: 'Try again later.' };
}

// The page for a press or a plain load. A press renders its results directly (no redirect): the answers are stored, so
// a reload re-reads storage and makes no Google call.
function view({ base, domain, canRun, flash, results, used, cap, prop, fetchedAt, cached, shownUrls }) {
  const tableRows = results.map((x) => {
    if (x.error) return { url: x.url, verdict: '-', coverage: x.error, lastCrawl: '-', canonical: '-', mobile: '-', source: '-', fetched: null };
    const s = x.summary;
    return {
      url: x.url,
      verdict: s.verdict,
      coverage: s.coverage || '-',
      lastCrawl: s.lastCrawl ? fmt(s.lastCrawl) : '-',
      canonical: s.googleCanonical || '-',
      mobile: s.mobile ? `${s.mobile}${s.mobileIssues.length ? ` (${s.mobileIssues.join(', ')})` : ''}` : '-',
      source: x.cached ? 'stored today' : 'Google now',
      fetched: fmt(x.fetchedAt),
    };
  });
  const tables = tableRows.length ? [{
    title: 'URL Inspection',
    columns: [
      { key: 'url', label: 'URL' },
      { key: 'verdict', label: 'Index verdict', kind: 'chip' },
      { key: 'coverage', label: 'Coverage' },
      { key: 'lastCrawl', label: 'Last crawl' },
      { key: 'canonical', label: 'Google canonical' },
      { key: 'mobile', label: 'Mobile usability' },
      { key: 'source', label: 'Source' },
      { key: 'fetched', label: 'Fetched' },
    ],
    rows: tableRows,
  }] : [];
  return {
    state: 'ok',
    flash,
    kpis: [
      { label: 'Inspections today', value: `${used} of ${cap}`, sub: 'this project, UTC day' },
      { label: 'Property', value: prop.siteUrl || '-', sub: prop.state === 'ok' ? 'verified' : prop.state === 'needs_site' ? 'pick one on Traffic' : prop.state },
    ],
    tables,
    view: 'seo-url-inspection',
    extra: { self: base, domain, canRun, maxUrls: UI.MAX_URLS_PER_PRESS, shownUrls: shownUrls || '' },
    source: { name: 'Google Search Console URL Inspection (read only)', fetchedAt: fetchedAt || null, cost: 0, cached: !!cached },
    computed: COMPUTED,
  };
}

registerTool('seo/url-inspection', async ({ req, workspace, project, user }) => {
  if (!config.seo?.urlInspection) {
    return { state: 'empty', message: 'URL Inspection is off on this server. The owner turns it on with SEO_URL_INSPECTION=1.', computed: 'Nothing is requested from Google while the flag is off.' };
  }
  if (!project) return { state: 'empty', message: 'Pick a project: the quota and the stored answers belong to one project.', computed: COMPUTED };
  const domain = normDomain(project.domain);
  if (!domain) return { state: 'needs', message: 'This project has no website yet.', needs: { what: 'the project website', how: 'Set the domain on the project first.' }, computed: COMPUTED };
  const scope = { workspaceId: workspace.id, projectId: project.id, userId: user?.id ?? null };
  const base = `/seo/url-inspection?project=${project.id}`;
  const canRun = can(req?.auth, 'run');
  const day = UI.utcDay();
  const cap = UI.dailyCap();

  if (req?.method === 'POST' && String(req.query?.action || '') === 'inspect-url') {
    if (!canRun) return { state: 'empty', message: 'Your role cannot run URL inspections.', computed: COMPUTED };
    const lines = list(req.query?.urls);
    if (!lines.length) return { state: 'empty', message: 'Paste at least one full URL on this project domain.', computed: COMPUTED };
    if (lines.some((l) => l.length > UI.MAX_URL_LENGTH)) {
      return { state: 'empty', message: `Each URL must be ${UI.MAX_URL_LENGTH} characters or fewer.`, computed: COMPUTED };
    }
    const urls = lines.slice(0, UI.MAX_URLS_PER_PRESS);
    const r = await UI.inspect(scope, { domain, urls });
    if (r.state !== 'ok') return { state: 'needs', message: 'URL Inspection needs a verified Search Console property for this project.', needs: stateMessage(r.state, r.siteUrl), computed: COMPUTED };
    const fresh = r.results.filter((x) => x.summary && !x.cached).length;
    const cached = r.results.filter((x) => x.summary && x.cached).length;
    const byCode = {};
    for (const x of r.results) if (x.code) byCode[x.code] = (byCode[x.code] || 0) + 1;
    const parts = [`Inspected ${fresh} new, ${cached} from today's storage.`];
    for (const [code, n] of Object.entries(byCode)) parts.push(`${n} not inspected: ${UI.MESSAGES[code]}`);
    if (r.skipped) parts.push(`${r.skipped} line(s) over the limit of ${UI.MAX_URLS_PER_PRESS} were not sent.`);
    const fetchedAt = r.results.find((x) => x.summary)?.fetchedAt || null;
    const prop = { state: r.state, siteUrl: r.siteUrl };
    return view({ base, domain, canRun, flash: parts.join(' '), results: r.results, used: r.used, cap: r.cap, prop, fetchedAt, cached: cached > 0 });
  }

  const used = await UI.usedToday(scope, day);
  const conn = await getConnector(workspace.id, { projectId: project.id }).catch(() => null);
  const prop = UI.propertyOf(conn);
  return view({ base, domain, canRun, flash: null, results: [], used, cap, prop });
});
