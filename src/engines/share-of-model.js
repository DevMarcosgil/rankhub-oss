// AISEO-195 (seed) — Share of Model, per engine.
//
// The scoreboard for the answer-shaped web: for each AI engine separately, what share of its
// answers name this business, present its domain, or cite its pages — this 28 days vs the 28
// before. PER ENGINE ONLY, deliberately: the engines share only ~8% of their citations with each
// other and re-weight sources monthly, so one blended "AI visibility score" would be fake
// precision. Every row here is a ratio of counted ai_runs rows; nothing is estimated.
//
// Pure over run rows: { engine, run_at, mentions_brand, mentions_domain, cited: [domains] }.

export const SOM_WINDOW_DAYS = 28;

const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);

export function shareOfModel(runs = [], { domain, now = new Date() } = {}) {
  const t = new Date(now).getTime();
  const W = SOM_WINDOW_DAYS * 86400000;
  const cur = new Map(); const prev = new Map();
  const bucket = (map, r) => {
    const e = map.get(r.engine) || { runs: 0, brand: 0, domain: 0, cited: 0 };
    e.runs++;
    if (r.mentions_brand) e.brand++;
    if (r.mentions_domain) e.domain++;
    if (domain && (r.cited || []).includes(domain)) e.cited++;
    map.set(r.engine, e);
  };
  for (const r of runs) {
    if (r.error) continue;
    const at = new Date(r.run_at).getTime();
    if (Number.isNaN(at)) continue;
    if (at > t - W && at <= t) bucket(cur, r);
    else if (at > t - 2 * W && at <= t - W) bucket(prev, r);
  }
  const engines = [...new Set([...cur.keys(), ...prev.keys()])].map((k) => {
    const c = cur.get(k) || { runs: 0, brand: 0, domain: 0, cited: 0 };
    const p = prev.get(k) || { runs: 0, brand: 0, domain: 0, cited: 0 };
    const mentionRate = pct(c.brand, c.runs);
    const prevMentionRate = pct(p.brand, p.runs);
    return {
      engine: k,
      runs: c.runs,
      mentionRate,
      domainRate: pct(c.domain, c.runs),
      citedAnswers: c.cited,
      prevRuns: p.runs,
      prevMentionRate,
      deltaPp: mentionRate != null && prevMentionRate != null ? Math.round((mentionRate - prevMentionRate) * 10) / 10 : null,
    };
  }).sort((a, b) => b.runs - a.runs);
  return { windowDays: SOM_WINDOW_DAYS, engines };
}
