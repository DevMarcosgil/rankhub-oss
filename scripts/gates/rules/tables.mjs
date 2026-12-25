// scripts/gates/rules/tables.mjs - every table without workspace_id says how it is scoped (scripts/gates/tables.json).
export default function tables(facts) {
  return [...facts.schema.tables]
    .filter(([t, cols]) => !cols.has('workspace_id') && !facts.classes.shared[t] && !facts.classes.via_parent[t])
    .map(([t]) => t)
    .sort()
    .map((t) => ({ rule: 'tables', file: 'scripts/gates/tables.json', line: 0, key: `tables|${t}`,
      msg: `${t} has no workspace_id and no class`, fix: `add ${t} to "shared" or "via_parent" in scripts/gates/tables.json with a reason` }));
}
