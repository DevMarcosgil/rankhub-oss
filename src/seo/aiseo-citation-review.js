import { civilDay, projectHost, target } from './aiseo-citation-backup.js';

export const CITATION_TEXT_FIELDS = [
  ['page', 'Canonical page URL', 1000], ['engine', 'Engine and search surface', 100],
  ['query', 'Exact query or prompt', 240], ['location', 'Location and language', 160],
  ['beforeSource', 'Earlier saved answer or evidence reference', 320],
  ['afterSource', 'Later saved answer or evidence reference', 320],
  ['visitsSource', 'Optional analytics source and matching date windows', 320],
];
export const CROSS_SURFACES = [
  ['organic', 'Classic organic rank'], ['ai', 'AI citations'], ['local', 'Local pack'],
  ['bing', 'Bing'], ['apple', 'Apple Maps'], ['video', 'Video search'],
];
const COUNT = /^\d{1,9}$/u;
const hasState = value => value === 'present' || value === 'absent';
const plain = (value, limit) => typeof value === 'string' && value.length <= limit &&
  !/[\p{Cc}\p{Cf}]/u.test(value) ? value.trim() : '';

const NEXT = {
  lost: 'Keep the URL. Check indexing and the current answer, compare the cited replacement with your page, and refresh verified gaps before considering a redirect.',
  retained: 'Keep the URL and note what still answers the query. Review any traffic decline independently.',
  gained: 'Save the observation. Recheck the same query and surface before inferring a persistent gain.',
  absent: 'Review the current answer and check whether the page directly answers the query. These two checks show no recorded citation to defend.',
};

export function reviewCitationPair(fields, domain, today = new Date().toISOString().slice(0, 10)) {
  const scope = Object.fromEntries(CITATION_TEXT_FIELDS.map(([key, , limit]) => [key, plain(fields[key], limit)]));
  const { before, after, beforeState, afterState, visitsBefore, visitsAfter } = fields;
  const page = /[?#]/u.test(scope.page) ? null : target(scope.page, projectHost(domain));
  const issues = [];
  if (!page || !scope.engine || !scope.query || !scope.location) {
    issues.push('Enter a canonical project URL and the exact engine, query, language and location used both times.');
  }
  if (!civilDay(before) || !civilDay(after) || before >= after || after > today) {
    issues.push('Enter two observation dates in order, through today.');
  }
  if (!hasState(beforeState) || !hasState(afterState) || !scope.beforeSource || !scope.afterSource ||
      scope.beforeSource === scope.afterSource || fields.reviewed !== '1') {
    issues.push('Use two distinct saved answer references and mark citation present or explicitly absent for each after reviewing both complete answers.');
  }
  const hasVisits = Boolean(visitsBefore || visitsAfter || scope.visitsSource);
  if (hasVisits && (!COUNT.test(visitsBefore) || !COUNT.test(visitsAfter) || !scope.visitsSource)) {
    issues.push('For a visits comparison, enter both counts and document the matching date windows and source.');
  }
  if (issues.length) return { status: 'citation-gaps', issues, copy: '' };

  const change = beforeState === 'present' ? (afterState === 'present' ? 'retained' : 'lost')
    : (afterState === 'present' ? 'gained' : 'absent');
  const trafficDelta = hasVisits ? Number(visitsAfter) - Number(visitsBefore) : null;
  const nextAction = NEXT[change];
  const copy = [
    'Page: ' + page.url,
    'Check: ' + scope.engine + ' | ' + scope.query + ' | ' + scope.location,
    before + ': ' + beforeState + ' | ' + scope.beforeSource,
    after + ': ' + afterState + ' | ' + scope.afterSource,
    'Citation result: ' + change,
    ...(hasVisits ? ['Visits: ' + visitsBefore + ' → ' + visitsAfter + ' | ' + scope.visitsSource] : []),
    nextAction,
  ].join('\n');
  return { status: 'citation-reviewed', change, trafficDelta, copy, nextAction,
    method: 'Two operator-reviewed answers for one query and scope. This shows an observed change and does not establish cause.',
  };
}

export function scoreCrossSurface(fields) {
  const cohort = plain(fields.cohort, 240);
  const components = [];
  const issues = [];
  const rows = typeof fields.checks === 'string'
    ? fields.checks.split(/\r?\n/u).filter(line => line.trim()).map(line => line.split('\t'))
    : [];
  if (!cohort) issues.push('Name the common market, time window, and query or intent cohort.');
  if (rows.length !== CROSS_SURFACES.length) issues.push('Enter exactly one row per surface.');
  for (const [key, label] of CROSS_SURFACES) {
    const matching = rows.filter(([surface]) => surface === key);
    const [, successful, checked, reference, ...extra] = matching[0] || [];
    const source = plain(reference, 320);
    if (matching.length !== 1 || extra.length || !COUNT.test(successful) || !COUNT.test(checked) ||
        Number(checked) === 0 || Number(successful) > Number(checked) || !source) {
      issues.push(label + ' needs a unique row, valid counts, and a dated source with its success criterion.');
      continue;
    }
    const rate = Number(successful) / Number(checked);
    components.push({ label, successful, checked, source, rate, percent: Math.round(rate * 100) });
  }
  const score = issues.length ? null : Math.round(100 * components.reduce((sum, row) => sum + row.rate, 0) / CROSS_SURFACES.length);
  const method = 'Equal-weight mean of six per-surface success rates. The success criteria and sample sizes may differ by surface.';
  const copy = score === null ? '' : [
    'Cohort: ' + cohort, 'Coverage score: ' + score + '/100',
    ...components.map(row => row.label + ': ' + row.successful + '/' + row.checked + ' | ' + row.source),
    method,
  ].join('\n');
  return { status: score === null ? 'coverage-gaps' : 'coverage-scored', score, components, issues, copy, method,
    nextAction: score === null ? 'Complete the missing evidence before comparing the overall score.' :
      'Open the lowest measured surface, review its failed checks and choose one draft fix supported by the source.',
  };
}
