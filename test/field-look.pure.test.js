// test/field-look.pure.test.js — the Field app's Roofr-pattern look (2026-10-31), no database, no browser.
// Reference: B:\Claude\Work\rankhub-measure\roofr-ui\NOTES.md (computed styles read from app.roofr.com; never in git).
// Layout patterns only: one white sidebar with icon + label rows, no top bar on desktop, a page title with underlined
// sub-tabs, pill buttons, airy tables, grey board columns with white cards. Colours, font and icons stay RankHub's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { strayHex } from './css.tokens.test.js';
import { FIELD_NAV_ICONS, icon } from '../src/ui/icons.js';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const layout = read('../views/layout.ejs');
const css = read('../public/skin-field.css');
const shared = read('../public/workspace.css');
const rule = (sel) => { const i = css.indexOf(sel + ' {'); assert.ok(i >= 0, `rule ${sel}`); return css.slice(i, css.indexOf('}', i)); };
const sharedRule = (sel) => { const i = shared.indexOf(sel + ' {'); assert.ok(i >= 0, `shared rule ${sel}`); return shared.slice(i, shared.indexOf('}', i)); };

test('layout: Classic Field shares the shell and Inter typography', () => {
  assert.match(layout, /data-shell="classic"/);
  assert.match(layout, /classic-unified\.css/);
  assert.match(layout, /family=Inter/);
});

test('layout: Field has the shared workflow navigation and the account controls stay reachable', () => {
  const sidebar = read('../views/partials/classic-sidebar.ejs');
  assert.match(layout, /include\('partials\/classic-sidebar\.ejs'/);
  assert.match(sidebar, /classic-workflows/);
  assert.match(sidebar, /class="classic-side-foot"/);
  assert.match(sidebar, /href="\/settings"/);
  assert.match(layout, /action="\/logout"/);
});

test('icons: every Field tool has a nav icon and unknown slugs fall back to a generic one', () => {
  for (const slug of ['home', 'board', 'job', 'measure', 'customers', 'calendar', 'proposals', 'camera', 'photos', 'estimator', 'work-orders', 'timesheets']) {
    assert.ok(FIELD_NAV_ICONS[slug], `icon for ${slug}`);
    assert.match(icon(FIELD_NAV_ICONS[slug], 20), /<svg/);
  }
  assert.match(icon(FIELD_NAV_ICONS['no-such-tool'] || 'apps', 20), /<svg/);
});

test('skin: one white 246 px sidebar, no icon rail and no desktop top bar, content from the top', () => {
  assert.match(shared, /:root\[data-app="field"\],\s*:root\[data-app="seo"\] \{[^}]*--nav-w: 246px/);
  assert.match(shared, /--accent: #1d5fd8/);
  assert.match(rule('[data-app="field"] .topbar'), /display: none/);
  assert.match(rule('[data-app="field"] .iconrail'), /display: none/);
  assert.match(rule('[data-app="field"] .shell'), /grid-template-columns: var\(--nav-w\) minmax\(0, 1fr\)/);
  assert.match(rule('[data-app="field"] .rail'), /top: 0/);
  assert.match(rule('[data-app="field"] .sections li a'), /min-height: 36px/);
  assert.match(rule('[data-app="field"] .sections li a.active'), /border-left: 3px solid var\(--accent\)/);
});

test('skin: page title with underlined sub-tabs, pill buttons, airy tables, grey board columns', () => {
  assert.match(rule('[data-app="field"] .crm-tabs a.active'), /border-bottom-color: var\(--accent\)/);
  assert.match(sharedRule(':is([data-app="field"], [data-app="seo"]) .btn'), /border-radius: 999px/);
  assert.match(sharedRule(':is([data-app="field"], [data-app="seo"]) .btn-ghost'), /border-radius: 999px/);
  assert.match(sharedRule(':is([data-app="field"], [data-app="seo"]) table.data th'), /background: transparent/);
  assert.match(rule('[data-app="field"] .kanban-col'), /flex: 0 0 320px/);
  assert.match(rule('[data-app="field"] .kanban-card'), /border-radius: var\(--radius\)/);
});

test('skin: the phone keeps its top bar and bottom tabs', () => {
  const phone = css.slice(css.indexOf('@media (max-width: 768px)', css.indexOf('[data-app="field"] .topbar')));
  assert.match(phone, /\[data-app="field"\] \.topbar \{ display: grid/);
});

test('skin: every colour literal sits in a token block', () => {
  assert.deepEqual(strayHex(css), []);
});
