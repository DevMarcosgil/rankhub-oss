// test/field-look2.pure.test.js — Field Roofr-pattern look, part 2 (2026-10-31), no database, no browser.
// Roofr patterns copied here: the Jobs page head is a title with "Board view / List view" tabs and a primary "New job"
// pill; a job opens as a modal over the board (its page in an iframe, shell-less); the job page shows its tab row right
// under the title; the sidebar footer stays pinned while the sections scroll.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { strayHex } from './css.tokens.test.js';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const css = read('../public/skin-field.css');
const rule = (sel) => { const i = css.indexOf(sel + ' {'); assert.ok(i >= 0, `rule ${sel}`); return css.slice(i, css.indexOf('}', i)); };

test('board handler: Jobs head with Board view / List view tabs and the New job action', () => {
  const src = read('../src/tools/field.js');
  const i = src.indexOf("head: { title: tr('Jobs')");
  assert.ok(i >= 0, 'board head');
  const head = src.slice(i, i + 600);
  assert.match(head, /label: tr\('Board view'\), href: boardHref\('board'\)/);
  assert.match(head, /label: tr\('List view'\), href: boardHref\('list'\)/);
  assert.match(src, /if \(editOk\) vm.head.actions.push\(\{ label: 'New job', href: '#new-job', primary: true \}\)/);
});

test('job handler: the H1 names the job (Job: <job code>), not the project domain', () => {
  const src = read('../src/tools/field.js');
  assert.match(src, /view: 'field-job',\s*target: record\.job\.job_code/);
});

test('job page: context precedes focused work navigation; other sections remain grouped', () => {
  const view = read('../views/tools/field-job.ejs');
  const customer = view.indexOf('id="job-customer-name"');
  assert.ok(customer >= 0 && view.indexOf('<nav class="field-job-primary') > customer);
  assert.ok(view.includes('class="field-job-sections"'));
  assert.ok(view.includes("visibleTabs.filter"), 'existing permission filter is preserved');
  assert.ok(view.includes('Update status'));
  assert.ok(!view.includes('onchange="this.form.requestSubmit'), 'status selection no longer submits immediately');
});

test('board: loads the job modal script; the script opens a card link shell-less in a frame and leaves phones alone', () => {
  const view = read('../views/tools/field-board.ejs');
  assert.match(view, /field-modal\.js/);
  const js = read('../public/field-modal.js');
  for (const s of ["a[href*=\"/field/job?\"]", "'embed', '1'", "matchMedia('(max-width: 768px), (max-width: 1024px) and (pointer: coarse)')", "'Escape'", '#new-job', 'location.reload()']) assert.ok(js.includes(s), s);
});

test('Classic tool links mark the current page for assistive technology', () => {
  const sidebar = read('../views/partials/classic-sidebar.ejs');
  assert.match(sidebar, /const active = isAt\(href\)/);
  assert.match(sidebar, /aria-current="page"/);
});

test('page head: a crm-head row is its own phone header; no m-head in that shape (mobile.layout: none on /crm/contacts)', () => {
  const head = read('../views/partials/page-head.ejs');
  const start = head.indexOf('<header class="crm-head">');
  assert.ok(start >= 0, 'CRM header is present');
  const crm = head.slice(start, head.indexOf('<% const inputs = tool.inputs'));
  assert.ok(!crm.includes("include('m-head.ejs')"), 'no phone header after the crm-head row');
});

test('skin: tablet/phone shell track is minmax(0, 1fr) so wide pages never scroll sideways (phone render: map, chat, calendar)', () => {
  assert.match(rule('[data-app="field"] .shell, [data-app="field"].rail-collapsed .shell'), /grid-template-columns: minmax\(0, 1fr\)/);
  // the phone content padding keeps app.css's safe-area insets (the 768 block in app.css)
  const i = css.indexOf('@media (max-width: 768px)'); const phone = css.slice(i, css.indexOf('@media', i + 10) > 0 ? css.indexOf('@media', i + 10) : undefined);
  assert.match(phone, /\.content \{ margin: 0; max-width: none; padding: 12px max\(16px, env\(safe-area-inset-right\)\)/);
  // The phone header: Field dropped briefing.css in #332, whose grid held the kicker and blurb lines on rows of their own.
  // In app.css's plain flex row they sit beside the title and push the project chip 1-80 px past the edge (rea-lab 10/31:
  // calendar 394, map 392, chat 391, measure 392 px wide). Field shows the title row only, like Roofr.
  assert.match(phone, /\[data-app="field"\] \.m-kicker, \[data-app="field"\] \.m-verdict \{ display: none; \}/);
  assert.match(phone, /\[data-app="field"\] \.m-head \{ flex-wrap: nowrap; min-width: 0; \}/);
});

test('Classic Field has the app switcher in the top bar and the project switcher in the sidebar', () => {
  const layout = read('../views/layout.ejs');
  const header = layout.slice(layout.indexOf('<header class="topbar">'), layout.indexOf('</header>'));
  const sidebar = read('../views/partials/classic-sidebar.ejs');
  assert.match(header, /include\('partials\/app-switcher\.ejs'\)/);
  assert.match(sidebar, /<details class="acct-switch">/);
  assert.doesNotMatch(sidebar, /app-switcher\.ejs/);
});

test('skin: the desktop job tab row wraps (r10 phone test checks flexWrap on desktop), no sideways strip', () => {
  const i = css.indexOf('@media (min-width: 769px)'); const desk = css.slice(i, css.indexOf('@media', i + 10));
  assert.match(desk, /\[data-app="field"\] \.field-tabs \{[^}]*flex-wrap: wrap/);
  assert.doesNotMatch(desk, /\.field-tabs \{[^}]*overflow-x: auto/);
  // rea-lab 10/31 (mobile.r10-phone:245): on desktop a tab link's min-height must stay 'auto' (the test guards the phone 44 px rule
  // from leaking up). Roofr's 52 px tab comes from padding 16 + line-height 20 instead.
  const link = desk.slice(desk.indexOf('.field-tabs a {'), desk.indexOf('}', desk.indexOf('.field-tabs a {')));
  assert.doesNotMatch(link, /min-height/, 'no min-height on the desktop tab link');
  assert.match(link, /line-height: 20px; padding: 16px/, '52 px from padding + line-height');
});

// rea-lab 10/31, after PR 330 (HC-10 sticky tool bar): measure-lines-touch and r5b-measure-touch failed. Reproduced on the live
// measure page in a 390 px frame: the "Measure tools" bar (33 buttons at 44 px) wraps to 652 px, sticks at the top and covers the
// four corner taps (they hit "Turn facet right", "Right 1 deg", "Draw facet"; "There are no lines to delete" is its button).
// On phones the bar is one row that scrolls sideways, still sticky, about 52 px tall.
test('skin: on a phone the measure tool bar is one sideways-scrolling row, so it never covers the map', () => {
  const i = css.indexOf('.roofr-measure-tools { flex-wrap: nowrap; overflow-x: auto;');
  assert.ok(i >= 0, 'phone row rule');
  const media = css.lastIndexOf('@media', i);
  assert.match(css.slice(media, i), /^@media \(max-width: 768px\)/, 'inside the phone block');
  assert.match(css.slice(i, css.indexOf('}', i)), /position: sticky/, 'still sticky');
  assert.match(rule('.roofr-measure-tools'), /flex-wrap: wrap;.*position: sticky/, 'desktop unchanged');
});

test('skin: modal box, job tab row, pinned sidebar footer', () => {
  assert.match(rule('[data-app="field"] .field-modal-box'), /position: absolute/);
  assert.match(rule('[data-app="field"] .field-modal-frame'), /border: 0/);
  assert.match(rule('[data-app="field"] .field-tabs a[aria-current="page"]'), /border-bottom-color: var\(--accent\)/);
  assert.match(rule('[data-app="field"] .sections'), /overflow-y: auto/);
  assert.match(rule('[data-app="field"] .toolcol'), /overflow: hidden/);
  // the embedded (modal) job page: the shell has no rail, so the content takes the whole frame (live 10/31: 246 px column)
  assert.match(rule('[data-app="field"] .embed .shell'), /grid-template-columns: minmax\(0, 1fr\)/);
  assert.match(rule('[data-app="field"] .embed .content'), /padding: 20px 24px/);
  assert.deepEqual(strayHex(css), []);
});
