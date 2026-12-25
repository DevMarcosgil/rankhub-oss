// scripts/gates/schema.mjs - table columns as the migrations define them (comments stripped first).
export const stripSqlComments = (sql) => sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ').replace(/#[^\n]*/g, ' ');

const NOT_COLUMN = /^(KEY|INDEX|PRIMARY|UNIQUE|CONSTRAINT|FOREIGN|FULLTEXT|SPATIAL|CHECK)$/i;

// Splits a CREATE TABLE body (or an ALTER TABLE clause list) on top-level commas.
function splitTop(body) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const c of body) {
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (c === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += c;
  }
  return [...parts, cur].map((s) => s.trim()).filter(Boolean);
}

// Returns the text inside the parentheses that open at sql[i].
function bodyAfter(sql, i) {
  let depth = 0;
  for (let j = i; j < sql.length; j++) {
    if (sql[j] === '(') depth++;
    if (sql[j] === ')' && --depth === 0) return sql.slice(i + 1, j);
  }
  return '';
}

export function parseSchema(migrations) {
  const tables = new Map();
  const columns = [];
  const ensure = (t) => { if (!tables.has(t)) tables.set(t, new Set()); };
  const add = (migration, table, def) => {
    const m = /^`?([A-Za-z_][A-Za-z0-9_]*)`?\s+([A-Za-z]+(?:\([^)]*\))?)/.exec(def.trim());
    if (!m || NOT_COLUMN.test(m[1])) return;
    const name = m[1].toLowerCase();
    ensure(table);
    tables.get(table).add(name);
    columns.push({ migration, num: migration.slice(0, 3), table, name, type: m[2].toUpperCase() });
  };
  for (const { name: migration, sql: raw } of migrations) {
    const sql = stripSqlComments(raw);
    for (const m of sql.matchAll(/CREATE TABLE(?:\s+IF NOT EXISTS)?\s+`?([A-Za-z_][A-Za-z0-9_]*)`?\s*\(/gi)) {
      const table = m[1].toLowerCase();
      ensure(table);
      for (const def of splitTop(bodyAfter(sql, m.index + m[0].length - 1))) add(migration, table, def);
    }
    for (const m of sql.matchAll(/ALTER TABLE\s+`?([A-Za-z_][A-Za-z0-9_]*)`?([\s\S]*?);/gi)) {
      for (const part of splitTop(m[2])) {
        const a = /^ADD\s+(?:COLUMN\s+)?(?:IF NOT EXISTS\s+)?([\s\S]+)$/i.exec(part);
        if (a) add(migration, m[1].toLowerCase(), a[1]);
      }
    }
  }
  return { tables, columns };
}
