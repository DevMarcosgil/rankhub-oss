export const CRAWL_FUNNEL_ENGINES = Object.freeze({
  google: { label: 'Google', bot: 'Googlebot' },
  bing: { label: 'Bing / Copilot', bot: 'Bingbot' },
  chatgpt: { label: 'ChatGPT Search', bot: 'OAI-SearchBot' },
  perplexity: { label: 'Perplexity', bot: 'PerplexityBot' },
});
export const CRAWL_FUNNEL_LIMIT = 120;

const foldHost = (hostname) => hostname.toLowerCase().replace(/^www\./, '');
const observed = 'Observed';
const absent = 'Not observed';
const unknown = 'Unknown';
const byteLength = (text) => Buffer.byteLength(text, 'utf8');

function projectRoot(domain) {
  try {
    if (typeof domain !== 'string' || !domain.trim()) throw new TypeError();
    const root = new URL(/^https?:\/\//i.test(domain) ? domain : `https://${domain}`);
    if (root.hostname && !root.username && !root.password && /^https?:$/.test(root.protocol)) return root;
  } catch { /* handled below */ }
  throw new Error('Set a valid domain on the project before comparing URL evidence.');
}

function pathsOf(value, root, label) {
  if (value == null || value === '') return new Set();
  if (typeof value !== 'string' || byteLength(value) > 64 * 1024) throw new Error(`${label}: the URL list is too large.`);
  const lines = value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > CRAWL_FUNNEL_LIMIT) throw new Error(`${label}: enter up to ${CRAWL_FUNNEL_LIMIT} URLs or paths.`);
  return new Set(lines.map((line) => {
    const error = new Error(`${label}: use paths or HTTP URLs on the project domain, without query strings or fragments.`);
    if (line.length > 1500 || /[\x00-\x20\x7f\\?#]/.test(line) || !/^(?:\/(?!\/)|https?:\/\/)/i.test(line)) throw error;
    let url;
    try { url = new URL(line, root); } catch { throw error; }
    if (foldHost(url.hostname) !== foldHost(root.hostname) || url.username || url.password || url.port !== root.port || url.pathname.startsWith('//')) throw error;
    return url.pathname;
  }));
}

function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function evidence(fields, prefix, root, cohort, window) {
  const label = prefix === 'index' ? 'Index evidence' : 'Citation evidence';
  const paths = pathsOf(fields[`funnel_${prefix}_urls`], root, label);
  const complete = fields[`funnel_${prefix}_complete`] === '1';
  const checked = complete || paths.size > 0;
  if (!checked) return { paths, complete, checked, source: '', date: '' };
  const rawSource = fields[`funnel_${prefix}_source`];
  const source = typeof rawSource === 'string' ? rawSource.trim() : '';
  const date = fields[`funnel_${prefix}_date`];
  if (!source || source.length > 160 || !validDate(date)) throw new Error(`${label}: add a source and a date to support your observations.`);
  if (window?.from && window?.to && (date < window.from || date > window.to)) throw new Error(`${label}: use an observation from the logged date range.`);
  if ([...paths].some((path) => !cohort.has(path))) throw new Error(`${label}: a URL is outside the page cohort.`);
  return { paths, complete, checked, source, date };
}

export function buildCrawlFunnel({ domain, hits = [], window, fields = {} }) {
  if (!Object.hasOwn(CRAWL_FUNNEL_ENGINES, fields.funnel_engine)) throw new Error('Choose an engine to review.');
  const engine = CRAWL_FUNNEL_ENGINES[fields.funnel_engine];
  const root = projectRoot(domain);
  const cohort = pathsOf(fields.funnel_pages, root, 'Page cohort');
  if (!cohort.size) throw new Error('Add at least one page you want to compare.');
  const index = evidence(fields, 'index', root, cohort, window);
  const citation = evidence(fields, 'citation', root, cohort, window);
  const haveLogs = !!(window?.from && window?.to);
  const crawled = new Set(hits.filter((row) => cohort.has(row.path) && row.bot === engine.bot
    && row.status >= 200 && row.status < 300 && row.hits > 0).map((row) => row.path));
  return {
    engine,
    counts: { cohort: cohort.size, crawled: haveLogs ? crawled.size : null,
      indexed: index.checked ? index.paths.size : null, cited: citation.checked ? citation.paths.size : null },
    index: { source: index.source, date: index.date, complete: index.complete },
    citation: { source: citation.source, date: citation.date, complete: citation.complete },
    rows: [...cohort].map((path) => ({
      path, crawl: haveLogs ? (crawled.has(path) ? observed : absent) : unknown,
      index: index.paths.has(path) ? observed : index.complete ? absent : unknown,
      citation: citation.paths.has(path) ? observed : citation.complete ? absent : unknown,
    })),
  };
}
