// Split-test math for native sites (lane 11). Pure: no database. Variant A is the page itself; B, C and D are copies a person edits.
export const VARIANT_KEYS = ['A', 'B', 'C', 'D'];

// Weighted pick. `r` is a number in [0,1): the caller passes Math.random() or a hash so the pick can be tested.
export function assignVariant(weights, r) {
  const entries = Object.entries(weights).filter(([, w]) => w > 0);
  const total = entries.reduce((a, [, w]) => a + w, 0);
  if (!total) return 'A';
  let at = r * total;
  for (const [k, w] of entries) { if (at < w) return k; at -= w; }
  return entries[entries.length - 1][0];
}

// Two-sided z for the difference of two proportions (x1 of n1 against x2 of n2). Null when the sample cannot support it.
export function zScore(x1, n1, x2, n2) {
  if (!(n1 > 0 && n2 > 0)) return null;
  const p1 = x1 / n1; const p2 = x2 / n2; const p = (x1 + x2) / (n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  return se === 0 ? null : (p2 - p1) / se;
}
export const MIN_VISITORS = 100;

// results = [{ variant, visitors, wins }]. Compares every variant with A. A call is only made with at least MIN_VISITORS
// visitors on each side and |z| of at least 1.96 (about 95% confidence); anything else says "not enough data yet".
export function judge(results) {
  const a = results.find((r) => r.variant === 'A');
  const rows = results.map((r) => {
    const rate = r.visitors ? r.wins / r.visitors : null;
    const z = a && r.variant !== 'A' ? zScore(a.wins, a.visitors, r.wins, r.visitors) : null;
    const enough = !!a && r.variant !== 'A' && a.visitors >= MIN_VISITORS && r.visitors >= MIN_VISITORS;
    return { ...r, rate: rate == null ? null : Math.round(rate * 1000) / 10, z: z == null ? null : Math.round(z * 100) / 100,
      verdict: r.variant === 'A' ? 'baseline' : !enough ? 'not enough data yet' : z != null && z >= 1.96 ? 'better than A' : z != null && z <= -1.96 ? 'worse than A' : 'no clear difference' };
  });
  const best = rows.filter((r) => r.verdict === 'better than A').sort((x, y) => y.z - x.z)[0];
  return { rows, leader: best ? best.variant : null };
}
