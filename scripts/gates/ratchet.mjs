// scripts/gates/ratchet.mjs - compare violations with scripts/gates/baseline.json by key and count.
// Keys never contain line numbers, so moving code keeps its entry; a second copy of a baselined query is new.
const sortKeys = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

function group(violations) {
  const by = new Map();
  for (const v of violations) by.set(v.key, [...(by.get(v.key) || []), v]);
  for (const list of by.values()) list.sort((a, b) => a.line - b.line);
  return by;
}

export function compare(violations, baseline) {
  const by = group(violations);
  const fresh = [];
  for (const [key, list] of by) fresh.push(...list.slice(baseline.entries[key]?.count ?? 0));
  const fixed = Object.entries(baseline.entries)
    .filter(([key, e]) => (by.get(key)?.length ?? 0) < e.count)
    .map(([key]) => key)
    .sort();
  return { fresh, fixed };
}

export function accept(baseline, fresh, reason, date) {
  if (!reason || !reason.trim()) throw new Error('--accept needs a reason a human can read in the PR');
  const entries = { ...baseline.entries };
  for (const v of fresh) {
    entries[v.key] = { count: (entries[v.key]?.count ?? 0) + 1, reason: reason.trim(), date };
  }
  return { ...baseline, entries: sortKeys(entries) };
}

export function prune(baseline, violations) {
  const by = group(violations);
  const entries = {};
  for (const [key, e] of Object.entries(baseline.entries)) {
    const count = Math.min(e.count, by.get(key)?.length ?? 0);
    if (count > 0) entries[key] = { ...e, count };
  }
  return { ...baseline, entries: sortKeys(entries) };
}
