// PageSpeed Insights (Core Web Vitals). Free with a Google API key (PSI_API_KEY). No key: the page shows
// a "needs key" card and this module is never called. Field data (CrUX) is what Google ranks on;
// lab data (Lighthouse) is the diagnostic. Both are labelled apart.
const PSI_URL = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';

export function psiKey() {
  return String(process.env.PSI_API_KEY || '').trim() || null;
}

const rating = (cat) => (cat === 'FAST' ? 'good' : cat === 'AVERAGE' ? 'needs improvement' : cat === 'SLOW' ? 'poor' : null);

export function parsePsi(json) {
  const field = json?.loadingExperience?.metrics || {};
  const lab = json?.lighthouseResult?.audits || {};
  const pick = (k) => (field[k] ? { value: field[k].percentile ?? null, category: rating(field[k].category) } : null);
  const cls = field.CUMULATIVE_LAYOUT_SHIFT_SCORE ? { value: (field.CUMULATIVE_LAYOUT_SHIFT_SCORE.percentile ?? 0) / 100, category: rating(field.CUMULATIVE_LAYOUT_SHIFT_SCORE.category) } : null;
  return {
    url: json?.id || null,
    fieldData: !!json?.loadingExperience?.metrics,
    fieldOverall: rating(json?.loadingExperience?.overall_category),
    lcp: pick('LARGEST_CONTENTFUL_PAINT_MS'),
    inp: pick('INTERACTION_TO_NEXT_PAINT'),
    cls,
    fcp: pick('FIRST_CONTENTFUL_PAINT_MS'),
    ttfb: pick('EXPERIMENTAL_TIME_TO_FIRST_BYTE'),
    lab: {
      score: json?.lighthouseResult?.categories?.performance?.score == null ? null : Math.round(json.lighthouseResult.categories.performance.score * 100),
      lcpMs: lab['largest-contentful-paint']?.numericValue == null ? null : Math.round(lab['largest-contentful-paint'].numericValue),
      cls: lab['cumulative-layout-shift']?.numericValue == null ? null : Math.round(lab['cumulative-layout-shift'].numericValue * 1000) / 1000,
      tbtMs: lab['total-blocking-time']?.numericValue == null ? null : Math.round(lab['total-blocking-time'].numericValue),
    },
    // Category scores (0-100) for every category requested, and the pass/fail score of the audits the
    // one-page SEO Checker reads (accessibility: contrast, tap targets; SEO: legible font size).
    categories: Object.fromEntries(Object.entries(json?.lighthouseResult?.categories || {}).map(([k, v]) => [k, v?.score == null ? null : Math.round(v.score * 100)])),
    audits: Object.fromEntries(['color-contrast', 'target-size', 'tap-targets', 'font-size', 'viewport'].filter((k) => lab[k]).map((k) => [k, { score: lab[k].score ?? null, title: lab[k].title || k, display: lab[k].displayValue || null }])),
    fetchedAt: json?.analysisUTCTimestamp || new Date().toISOString(),
  };
}

export async function runPsi(url, { strategy = 'mobile', key = psiKey(), fetchImpl = fetch, timeoutMs = 60000, categories = ['performance'] } = {}) {
  if (!key) { const e = new Error('PSI_API_KEY is not set'); e.code = 'needs_key'; throw e; }
  const qs = new URLSearchParams({ url, strategy, key });
  for (const c of categories) qs.append('category', c);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${PSI_URL}?${qs.toString()}`, { signal: ctrl.signal });
    const json = await res.json();
    if (!res.ok) throw new Error(`PageSpeed Insights ${res.status}: ${json?.error?.message || 'error'}`);
    return parsePsi(json);
  } finally {
    clearTimeout(timer);
  }
}
