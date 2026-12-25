// scripts/gates/sql.mjs - find the literal SQL passed to q(...) / .query(...) and read its tables (no deps).
import { createHash } from 'node:crypto';

const QUOTES = new Set(["'", '"', '`']);

// Reads a JS string literal starting at src[i] (a quote). Template ${...} parts become '?'.
// `holes` are the positions in `text` where an interpolation stood.
function readString(src, i) {
  const quote = src[i++];
  let text = '';
  const holes = [];
  while (i < src.length) {
    const c = src[i];
    if (c === '\\') { text += c + (src[i + 1] ?? ''); i += 2; continue; }
    if (c === quote) return { text, end: i + 1, holes };
    if (quote === '`' && c === '$' && src[i + 1] === '{') { i = skipExpr(src, i + 2); holes.push(text.length); text += '?'; continue; }
    text += c;
    i++;
  }
  return { text, end: i, holes };
}

// Dynamic = the filter can be built at runtime: an interpolation at or after the literal WHERE,
// or, with no literal WHERE, anywhere after the table (e.g. `FROM t ${where}`). `SET ${cols} WHERE id=?` is not dynamic.
function isDynamic(text, holes) {
  if (!holes.length) return false;
  const where = text.search(/\bWHERE\b/i);
  if (where >= 0) return holes.some((h) => h >= where);
  const table = text.search(/\b(FROM|INTO|UPDATE)\b/i);
  return holes.some((h) => h > table);
}

// Skips a ${...} expression body (which can hold strings and nested templates); returns the index after '}'.
function skipExpr(src, i) {
  let depth = 1;
  while (i < src.length) {
    const c = src[i];
    if (QUOTES.has(c)) { i = readString(src, i).end; continue; }
    if (c === '{') depth++;
    if (c === '}' && --depth === 0) return i + 1;
    i++;
  }
  return i;
}

export function extractQueries(src) {
  const out = [];
  // Every DB call style in src/: q/one/run/all/exec(...) and db.run/get/all, conn.query/execute(...).
  // Only string arguments that start like SQL count, so app.get('/route') and headers.get('x') are skipped.
  const re = /(?:(?<![\w$.])(?:q|one|run|all|exec)|\.(?:q|one|query|run|get|all|exec|execute))\(\s*/g;
  let m;
  while ((m = re.exec(src))) {
    const start = m.index + m[0].length;
    if (!QUOTES.has(src[start])) continue;
    const { text, end, holes } = readString(src, start);
    re.lastIndex = end;
    if (!/^\s*(SELECT|INSERT|UPDATE|DELETE|REPLACE|WITH)\b/i.test(text)) continue;
    out.push({ line: src.slice(0, m.index).split('\n').length, sql: text, dynamic: isDynamic(text, holes) });
  }
  return out;
}

export function tablesIn(sql) {
  // (?<!KEY\s) skips MySQL's "ON DUPLICATE KEY UPDATE col = ...".
  const re = /\b(?:FROM|JOIN|INTO|(?<!KEY\s)UPDATE)\s+`?([A-Za-z_][A-Za-z0-9_]*)`?/gi;
  return [...new Set([...sql.matchAll(re)].map((x) => x[1].toLowerCase()))].sort();
}

export function normalize(sql) {
  return sql.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"/g, '?').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function hash12(s) {
  return createHash('sha1').update(s).digest('hex').slice(0, 12);
}
