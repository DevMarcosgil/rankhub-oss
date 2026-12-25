// test/measure-touch-targets.css.test.js - no database, no browser. The roof measure toolbar, the line-edit panel and the
// edge-type picker are at least 44 px tall on coarse pointers and narrow screens, and the untagged legend swatch has an outline.
// Reads public/skin-field.css (loaded after app.css, whose 44 px phone rule only reaches `.content` controls at 768 px and under).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const css = fs.readFileSync(path.resolve(import.meta.dirname, '../public/skin-field.css'), 'utf8');

// The body of every `@media <query> { ... }` whose query matches, found by brace matching.
export function mediaBlocks(source, query) {
  const out = [];
  const norm = (q) => q.replace(/\s+/g, ' ').trim();
  for (const m of source.matchAll(/@media([^{]*)\{/g)) {
    if (norm(m[1]) !== norm(query)) continue;
    let depth = 1, i = m.index + m[0].length;
    while (i < source.length && depth) { depth += source[i] === '{' ? 1 : source[i] === '}' ? -1 : 0; i++; }
    out.push(source.slice(m.index + m[0].length, i - 1));
  }
  return out;
}
const rules = (body) => [...body.matchAll(/([^{}]+)\{([^}]*)\}/g)].map((m) => ({ selector: m[1].replace(/\s+/g, ' ').trim(), decl: m[2] }));
const QUERY = '(pointer: coarse), (max-width: 700px)';

test('mediaBlocks finds a block and misses a different query (fixture that must fail)', () => {
  const sample = '.a { x: 1 }\n@media (max-width: 700px) { .b { min-height: 44px; } }';
  assert.equal(mediaBlocks(sample, '(max-width: 700px)').length, 1);
  assert.equal(mediaBlocks(sample, QUERY).length, 0);
  assert.equal(mediaBlocks('@media (pointer: coarse),(max-width:700px){ .b{ min-height:44px } }', QUERY).length, 0, 'compact spelling is a different string; keep the exact query');
});

test('under (pointer: coarse), (max-width: 700px) the measure toolbar, line-edit panel and edge picker are at least 44px tall', () => {
  const blocks = mediaBlocks(css, QUERY);
  assert.ok(blocks.length >= 1, `no @media ${QUERY} block in skin-field.css`);
  const tall = blocks.flatMap(rules).filter((r) => /(^|[^\d.])(4[4-9]|[5-9]\d|\d{3,})px/.test((r.decl.match(/min-height:\s*([^;]+)/) || [])[1] || ''));
  assert.ok(tall.length, 'a min-height of at least 44px is set in that query');
  const selectors = tall.map((r) => r.selector).join(' , ');
  for (const [name, root] of [['measure toolbar', '.roofr-measure-tools'], ['line-edit panel and edge-type picker', '.roofr-edge-pick']]) {
    assert.ok(selectors.includes(root), `${name}: ${root} is covered`);
  }
  for (const control of ['button', 'select', 'input']) assert.match(selectors, new RegExp(`\\b${control}\\b`), `${control} is covered`);
  assert.match(tall.map((r) => r.decl).join(';'), /min-height:\s*44px/);
});

test('the 44px rule is not applied outside that query: desktop mouse layout keeps its own heights', () => {
  const outside = css.replace(mediaBlocks(css, QUERY).map((b) => b).join('\u0000'), '');
  for (const r of rules(outside.replace(/@media[^{]*\{/g, ''))) {
    if (/roofr-measure-tools|roofr-edge-pick/.test(r.selector)) assert.doesNotMatch(r.decl, /min-height:\s*44px/, r.selector);
  }
});

test('the measure toolbar, line-edit panel and edge picker exist in the page markup the rule targets', () => {
  const ejs = fs.readFileSync(path.resolve(import.meta.dirname, '../views/tools/field-measure.ejs'), 'utf8');
  assert.match(ejs, /class="roofr-measure-tools"/);
  assert.match(ejs, /id="measure-edge" class="roofr-edge-pick"[\s\S]*id="measure-edge-type"[\s\S]*id="measure-line-delete"/);
});

test('the white untagged legend swatch has a 1px #111827 outline (through a token, as css.tokens.test.js requires)', () => {
  const rule = rules(css).find((r) => r.selector === '.roofr-map-legend .roofr-swatch');
  assert.ok(rule, 'rule exists');
  assert.match(rule.decl, /box-shadow:\s*0 0 0 1px var\(--roofr-swatch-outline\)/);
  assert.match(css, /--roofr-swatch-outline:\s*var\(--ink\)\s*;/); // a token, never a literal (field.measure.page test 6)
});
