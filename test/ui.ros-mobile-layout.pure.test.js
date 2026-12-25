// ROS mobile layout fix pass (2026-12-12, Marcos's device review of the merged
// Gemini/Codex pages at 540px): five defects, one shared root cause plus a
// photo-tile port from the Beattyville facility page.
// 1-3,5. library.css turns .ros-card into a two-column grid (auto 1fr) under
//    640px for the Library app-home cards. ROS suite cards hold stacked
//    content; the template scatters their children into an auto track whose
//    min-content collapses (overflow-wrap:anywhere), crushing text into a
//    ~16-44px column (pipeline deal cards 692px tall, customer KPI figures
//    wrapping mid-number, estimate cards bloated). The suite stylesheet —
//    loaded only by ros-native-head — restores the single-column card on
//    suite pages and keeps money figures on one line.
// 4. Wave form pages: .ros-field controls without .ros-input never got a
//    width, so inputs sized to content inside the crushed card. The wave5
//    field rule gains width:100%.
// 6. Job photos: the Beattyville public page's .slider tile (one photo,
//    prev/next, "n / N" count) is ported to the ROS job detail photo area
//    as .ros-photo-tile, wired by the full-suite client with touch swipe.
// Pure: no database.   node --test test/ui.ros-mobile-layout.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const suiteCss = read('../public/ros-full-suite-components.css');
const wave5Css = read('../public/ros-wave5-polish.css');
const libraryCss = read('../public/library.css');

test('the library two-column card rule is still there (the hazard is real)', () => {
  assert.match(libraryCss, /@media \(max-width: 640px\) \{\s*\.ros-cards \{ grid-template-columns: 1fr; \}\s*\.ros-card \{ grid-template-columns: auto 1fr;/,
    'library.css keeps its app-home card rule — the suite override below is what protects ROS pages');
});

test('suite cards stay single-column at every width (was phone-only until 2026-12-12)', () => {
  // The Dec 12 morning pass scoped this override to max-width:640px; the
  // same-day live check at desktop width showed library.css also
  // shrink-wraps card children above 640px (photo tile ~111px wide, Job
  // Notes form and Customers KPI strip at ~1/3 width), so the rule now
  // applies unconditionally on the ROS shell.
  assert.doesNotMatch(suiteCss, /@media \(max-width: 640px\) \{\s*body\[data-shell="ros"\] \.ros-card/,
    'the card override is no longer trapped inside the phone media query');
  assert.match(suiteCss, /body\[data-shell="ros"\] \.ros-card \{[^}]*grid-template-columns: minmax\(0, 1fr\)/,
    'suite .ros-card is forced to one column on the ROS shell');
  assert.match(suiteCss, /body\[data-shell="ros"\] \.ros-card \{[^}]*justify-items: stretch/,
    'card children (forms, KPI grids, the photo tile) stretch instead of shrink-wrapping to their widest row');
  assert.match(suiteCss, /body\[data-shell="ros"\] \.ros-card strong,[^}]*grid-column: auto/,
    'the library grid-column:2 pull on card strongs is reset on the ROS shell');
});

test('money figures never wrap mid-number on suite pages', () => {
  assert.match(suiteCss, /\.ros-kpi-grid strong,[^}]*\{[^}]*white-space: nowrap/,
    'KPI figures (incl. the customer summary card strongs) stay on one line');
  assert.match(suiteCss, /\.ros-amount \{[^}]*white-space: nowrap/,
    'row amounts stay on one line');
});

test('card head, deal row and right rail have real layout rules', () => {
  assert.match(suiteCss, /\.ros-card-head \{[^}]*display: flex/, 'card head is a flex row');
  assert.match(suiteCss, /\.ros-deal-row \{[^}]*display: flex/, 'pipeline deal rows are flex rows');
  assert.match(suiteCss, /\.ros-card-right \{[^}]*flex: 0 0 auto/, 'the right rail keeps its natural width');
  assert.match(suiteCss, /\.ros-kpi-strip \{[^}]*display: grid/, 'KPI strips (timecards, pipeline) lay out as a grid');
});

test('form fields stack: labels block, controls full width', () => {
  assert.match(suiteCss, /\.ros-field \{[^}]*display: block/, 'field labels are block containers');
  assert.match(suiteCss, /\.ros-field > span \{[^}]*display: block/, 'field captions sit above their control');
  const fieldRule = wave5Css.match(/\.ros-page \.ros-field :is\(input, select, textarea\),[\s\S]*?\{([^}]*)\}/);
  assert.ok(fieldRule, 'wave5 field control rule exists');
  assert.match(fieldRule[1], /width: 100%/, 'field controls take the full field width even without .ros-input');
});

test('buttons keep their label on one line', () => {
  assert.match(suiteCss, /\.ros-btn \{[^}]*white-space: nowrap/, '.ros-btn labels never wrap letter-by-letter');
});

test('job detail photos render as the Beattyville-style sliding tile', () => {
  const view = read('../views/ros/page-job.ejs');
  assert.match(view, /data-ros-photo-tile/, 'job page renders the photo tile');
  assert.match(view, /data-photos="<%= JSON\.stringify\(/, 'tile carries the photo URLs as data (same _src wiring as the strip)');
  assert.match(view, /photos\.length > 1/, 'prev/next controls render only for 2+ photos');
  assert.match(view, /ros-photo-count/, 'tile shows the n / N count');
  assert.match(suiteCss, /\.ros-photo-tile \{[^}]*position: relative/, 'tile frame is positioned for its controls');
  assert.match(suiteCss, /\.ros-photo-tile img \{[^}]*object-fit: cover/, 'tile photo fills its frame like the Beattyville slider');
});

test('the full-suite client wires the tile: buttons and touch swipe', () => {
  const client = read('../public/ros-full-suite-client.js');
  assert.match(client, /data-ros-photo-tile/, 'client selects the tile');
  assert.match(client, /ros-photo-next/, 'client wires the next control');
  assert.match(client, /ros-photo-prev/, 'client wires the previous control');
  assert.match(client, /touchstart/, 'client adds touch swipe');
});
