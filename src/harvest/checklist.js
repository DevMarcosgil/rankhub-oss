// Evaluates the SEO checklist pack (data/rules/seo-checklist-276.json) against a finished crawl.
// Pure: evaluateChecklist({ rules, crawl:{ pages, issues, summary } }) -> per-rule pass / fail / manual / n-a.
// Score = passed / evaluable, where evaluable = pass + fail. Manual and n-a rules are never in the
// denominator (a rule we cannot measure is a to-do, not a failure), and it is shown next to the score.
export const CHECKLIST_SCORE_TEXT = 'Checklist score = rules passed / rules evaluable x 100. A rule is evaluable when the crawler can measure it (crawl issues, robots.txt and sitemap state, page fields). Rules that need Search Console, DataForSEO or a human are listed as to-do and are NOT counted as passed or failed.';

function sample(list, n = 3) { return list.slice(0, n); }

export function evaluateRule(rule, crawl) {
  const a = rule.automatable || {};
  if (a.mode !== 'crawler' || !a.check) {
    const lane = a.mode === 'gsc' ? 'needs Search Console' : a.mode === 'dataforseo' ? 'needs DataForSEO' : 'manual';
    return { status: 'manual', lane, detail: a.ref || 'manual review' };
  }
  const { pages = [], issues = [], summary = {} } = crawl;
  const ok = pages.filter((p) => p.status >= 200 && p.status < 300 && !p.error);
  const c = a.check;
  switch (c.t) {
    case 'issues': {
      if (!pages.length) return { status: 'n-a', detail: 'no pages crawled' };
      const hit = issues.filter((i) => c.rules.includes(i.rule_id || i.ruleId));
      if (!hit.length) return { status: 'pass', detail: `none of ${c.rules.join(', ')} on ${ok.length} page(s)` };
      const urls = [...new Set(hit.map((i) => i.url))];
      return { status: 'fail', detail: `${urls.length} URL(s): ${[...new Set(hit.map((i) => i.rule_id || i.ruleId))].join(', ')}`, sample: sample(urls) };
    }
    case 'summary_not_match': {
      const v = summary[c.field];
      if (v == null) return { status: 'n-a', detail: `${c.field} not recorded in this crawl` };
      return new RegExp(c.regex, 'i').test(String(v)) ? { status: 'fail', detail: `${c.field} = ${v}` } : { status: 'pass', detail: `${c.field} = ${v}` };
    }
    case 'summary_eq': {
      const v = summary[c.field];
      if (v == null) return { status: 'n-a', detail: `${c.field} not recorded in this crawl` };
      return String(v) === String(c.value) ? { status: 'pass', detail: `${c.field} = ${v}` } : { status: 'fail', detail: `${c.field} = ${v}` };
    }
    case 'summary_nonempty': {
      const v = summary[c.field];
      if (v == null) return { status: 'n-a', detail: `${c.field} not recorded in this crawl` };
      return Array.isArray(v) && v.length ? { status: 'pass', detail: `${v.length} declared` } : { status: 'fail', detail: 'none declared' };
    }
    case 'home_https': {
      const home = summary.home || pages[0]?.url || '';
      if (!home) return { status: 'n-a', detail: 'no home URL' };
      const mixed = issues.filter((i) => (i.rule_id || i.ruleId) === 'mixed_content');
      if (!/^https:/i.test(home)) return { status: 'fail', detail: `home is ${home}` };
      return mixed.length ? { status: 'fail', detail: `mixed content on ${mixed.length} page(s)`, sample: sample(mixed.map((i) => i.url)) } : { status: 'pass', detail: 'https, no mixed content' };
    }
    case 'any_page': {
      if (!ok.length) return { status: 'n-a', detail: 'no 2xx pages' };
      const n = ok.filter((p) => p[c.field] || p[c.field.replace(/_([a-z])/g, (_, x) => x.toUpperCase())]).length;
      const note = c.partial ? ' (presence only, validity is manual)' : '';
      return n ? { status: 'pass', detail: `${n} of ${ok.length} page(s)${note}` } : { status: 'fail', detail: `0 of ${ok.length} page(s)${note}` };
    }
    default:
      return { status: 'manual', lane: 'manual', detail: `unknown check type ${c.t}` };
  }
}

export function evaluateChecklist({ rules, crawl }) {
  const out = rules.map((r) => ({ id: r.id, pack: r.pack, block: r.block, block_title: r.block_title, text: r.text, severity: r.severity, source: r.source, how: r.how, pass: r.pass, fix: r.fix, ...evaluateRule(r, crawl) }));
  const count = (s) => out.filter((r) => r.status === s).length;
  const passed = count('pass'); const failed = count('fail');
  const evaluable = passed + failed;
  const byPack = {};
  for (const r of out) {
    const b = (byPack[r.pack] ||= { total: 0, pass: 0, fail: 0, manual: 0, na: 0 });
    b.total++;
    if (r.status === 'pass') b.pass++; else if (r.status === 'fail') b.fail++; else if (r.status === 'manual') b.manual++; else b.na++;
  }
  return { results: out, passed, failed, evaluable, manual: count('manual'), na: count('n-a'), total: out.length, score: evaluable ? Math.round((passed / evaluable) * 1000) / 10 : null, byPack };
}
