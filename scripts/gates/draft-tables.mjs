// scripts/gates/draft-tables.mjs - one-off: draft scripts/gates/tables.json for tables without workspace_id.
// Every entry is then reviewed by hand; anything unsure stays parent "unknown" (a baselined violation, never a pass).
import { writeFileSync } from 'node:fs';
import { loadFacts } from './facts.mjs';

const facts = loadFacts(process.cwd());
const scoped = new Set([...facts.schema.tables].filter(([, c]) => c.has('workspace_id')).map(([t]) => t));
const SHARED = /(cache|crawl|serp|snapshot|probe|mutex|lock|token|rate_limit|_log$|log_|vendor|catalog|fx_|geo|zip|nws|county|parcel)/;
const out = { shared: {}, via_parent: {} };

for (const [t, cols] of [...facts.schema.tables].sort(([a], [b]) => (a < b ? -1 : 1))) {
  if (cols.has('workspace_id')) continue;
  let parent = null;
  for (const c of [...cols].filter((c) => c.endsWith('_id')).sort()) {
    const stem = c.slice(0, -3);
    const hit = [`${stem}s`, `${stem}es`, stem, `${t.split('_')[0]}_${stem}s`, `${t.split('_')[0]}_${stem}es`].find((p) => scoped.has(p));
    if (hit) { parent = { parent: hit, key: c, reason: `rows belong to a ${hit} row (draft: confirm)` }; break; }
  }
  if (parent) out.via_parent[t] = parent;
  else if (SHARED.test(t)) out.shared[t] = 'global by design (draft: confirm)';
  else out.via_parent[t] = { parent: 'unknown', key: '', reason: 'needs a human decision' };
}
writeFileSync('scripts/gates/tables.json', JSON.stringify(out, null, 2) + '\n');
console.log({ via_parent: Object.values(out.via_parent).filter((v) => v.parent !== 'unknown').length, shared: Object.keys(out.shared).length, unknown: Object.values(out.via_parent).filter((v) => v.parent === 'unknown').length });
