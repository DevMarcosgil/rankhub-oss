// SEO uses the Field workspace palette and phone ribbon. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const shared = read('../public/workspace.css');
const layout = read('../views/layout.ejs');
const sw = read('../public/sw.js');
const shell = read('../scripts/mobile-shell.mjs');
const mobile = read('../public/mobile.js');
const fieldSkin = read('../public/skin-field.css');

test('Field and SEO share one token block', () => {
  const block = shared.slice(shared.indexOf(':root[data-app="field"]'), shared.indexOf('}', shared.indexOf(':root[data-app="field"]')));
  for (const token of ['--paper: #fafbfb', '--ink: #1d2733', '--accent: #1d5fd8', '--link: #1d5fd8', '--radius: 8px', '--card-radius: 12px', '--font: "Inter"']) {
    assert.ok(block.includes(token), token);
  }
  assert.match(block, /:root\[data-app="seo"\]/);
  assert.doesNotMatch(fieldSkin, /--paper: #fafbfb/, 'the palette is not copied back into the Field skin');
  assert.doesNotMatch(fieldSkin, /--accent: #1d5fd8/);
});

test('the scheme is one rule for both apps, and SEO keeps its top bar on desktop', () => {
  assert.match(shared, /:is\(\[data-app="field"\], \[data-app="seo"\]\) \.btn \{[^}]*border-radius: 999px/);
  assert.match(shared, /:is\(\[data-app="field"\], \[data-app="seo"\]\) \.chip \{/);
  assert.match(shared, /:is\(\[data-app="field"\], \[data-app="seo"\]\) \.panel, :is\(\[data-app="field"\], \[data-app="seo"\]\) \.kpi \{[^}]*border-radius: var\(--radius\)/);
  assert.equal(shared.includes('[data-app="seo"] .topbar { display: none'), false);
  assert.match(fieldSkin, /\[data-app="field"\] \.topbar \{ display: none/);
  assert.match(shared, /outline: 3px solid var\(--link\)/);
});

test('portrait and landscape phone ribbon is the same media query for Field and SEO', () => {
  assert.match(shared, /@media \(max-width: 768px\), \(max-width: 1024px\) and \(pointer: coarse\)/);
  assert.match(shared, /:is\(\[data-app="field"\], \[data-app="seo"\]\) \.m-tabs \{ display: flex/);
  assert.match(shared, /:is\(\[data-app="field"\], \[data-app="seo"\]\) \.rail, body:is\(\[data-app="field"\], \[data-app="seo"\]\)\.rail-collapsed \.rail \{ display: none/);
  assert.match(mobile, /dataset\.app === 'field' \|\| document\.body\.dataset\.app === 'seo'/);
  assert.match(mobile, /\(max-width: 768px\), \(max-width: 1024px\) and \(pointer: coarse\)/);
});

test('layout loads the shared skin for Field and SEO before the common Classic shell', () => {
  assert.match(layout, /app === 'field' \|\| app === 'seo'/);
  assert.match(layout, /\/static\/workspace\.css/);
  assert.ok(layout.indexOf('/static/classic-unified.css') > layout.indexOf('/static/workspace.css'));
  assert.match(layout, /<body class="app classic-unified/);
});

test('the offline shell caches the shared stylesheet for Field and SEO', () => {
  assert.match(sw, /\/static\/workspace\.css/);
  assert.match(sw, /\/static\/field-workspace\.css/);
  assert.match(shell, /'workspace\.css'/);
  assert.match(shell, /'field-workspace\.css'/);
  assert.match(read('../views/mobile/index.html'), /workspace\.css/);
});
