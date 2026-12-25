// scripts/gates/rules/scope.mjs - literal SQL touching a workspace-scoped table must filter by workspace_id
// (AGENTS.md rule 14). via_parent tables must name their parent key. Dynamic SQL is counted, never flagged.
import { extractQueries, tablesIn, normalize, hash12 } from '../sql.mjs';

// Removes (SELECT ...) subqueries, balanced, so a key inside one never scopes the outer statement.
function stripSubqueries(sql) {
  let out = sql;
  for (let i = out.search(/\(\s*SELECT\b/i); i >= 0; i = out.search(/\(\s*SELECT\b/i)) {
    let depth = 0;
    let j = i;
    for (; j < out.length; j++) {
      if (out[j] === '(') depth++;
      if (out[j] === ')' && --depth === 0) break;
    }
    out = `${out.slice(0, i)}(?)${out.slice(j + 1)}`;
  }
  return out;
}

// The part of a statement that filters rows: INSERT column lists count whole; otherwise JOIN ... ON and WHERE,
// never the select list or an UPDATE's SET clause.
export function filterText(sql) {
  const s = stripSubqueries(sql);
  if (/^\s*(INSERT|REPLACE)\b/i.test(s)) return s;
  const at = s.search(/\b(JOIN|WHERE)\b/i);
  return at < 0 ? '' : s.slice(at).replace(/\bSET\b[\s\S]*?(?=\bWHERE\b|$)/i, ' ');
}

export default function scope(facts) {
  const out = [];
  facts.dynamicCount = 0;
  for (const { file, text } of facts.srcFiles) {
    for (const { line, sql, dynamic } of extractQueries(text)) {
      const misses = [];
      const filters = filterText(sql);
      for (const t of tablesIn(sql)) {
        const cols = facts.schema.tables.get(t);
        if (!cols || facts.classes.shared[t]) continue;
        const via = facts.classes.via_parent[t];
        if (via?.parent === 'unknown') {
          misses.push({ t, unclassified: true, msg: `${t} is not classified yet (parent unknown)`, fix: 'set its parent in scripts/gates/tables.json' });
        } else if (via) {
          if (!new RegExp(`\\b(?:${via.key})\\b`).test(filters)) misses.push({ t, msg: `${t} is scoped through ${via.parent}.${via.key}, which this query never names`, fix: `filter by ${via.key} from a workspace-checked ${via.parent} row` });
        } else if (cols.has('workspace_id') && !/\bworkspace_id\b/.test(filters) && !(cols.has('project_id') && /\bproject_id\b/.test(filters))) {
          // project_id counts: projects belong to one workspace and are authorized per request (AGENTS.md rule 14).
          misses.push({ t, msg: `${t} is workspace-scoped but this query names neither workspace_id nor project_id`, fix: 'add workspace_id = ? or project_id = ? from the request scope' });
        }
      }
      if (!misses.length) continue;
      // A dynamic WHERE may add the scope at runtime: count it, don't guess. Unclassified tables still fail.
      const flagged = dynamic ? misses.filter((x) => x.unclassified) : misses;
      if (dynamic && flagged.length < misses.length) facts.dynamicCount++;
      const h = hash12(normalize(sql));
      for (const x of flagged) out.push({ rule: 'scope', file, line, key: `scope|${file}|${x.t}|${h}`, msg: x.msg, fix: x.fix });
    }
  }
  return out;
}
