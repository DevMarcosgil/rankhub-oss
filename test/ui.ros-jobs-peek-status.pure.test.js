// ROS Jobs peek + status switcher + card-integrity at all widths (2026-12-12).
// Marcos, on the merged ROS pages: "in ros under jobs i cant toggle to see
// the peek feature about what the job was about and also i cant switch
// statuses to submitted and completed etc" — neither existed. This pass adds
// both, and finishes the Dec 12 mobile fix at desktop widths too:
// library.css also shrink-wraps .ros-card children above 640px
// (justify-items:start), which left the photo tile ~111px wide, the Job
// Notes form and the Customers KPI strip at ~1/3 width, and long titles
// clipping. The photo tile additionally pointed <img> at /original, which
// REDIRECTS Drive-backed photos to the Drive viewer (HTML, undecodable);
// photoShape.thumb_url now uses the /thumb route, which serves JPEG bytes.
// Pure: no database.   node --test test/ui.ros-jobs-peek-status.pure.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
const card = read('../views/partials/ros-job-card.ejs');
const detail = read('../views/partials/ros-job-detail.ejs');
const client = read('../public/ros-full-suite-client.js');
const suiteCss = read('../public/ros-full-suite-components.css');
const adapter = read('../src/ros/ros-store-adapter.js');
const jobsSuite = read('../src/ros/ros-jobs-suite.js');
const fullSuite = read('../src/ros/ros-full-suite-plugin.js');
const pagesPlugin = read('../src/ros/ros-pages-plugin.js');
const jobsPage = read('../views/ros/page-jobs.ejs');
const scopePolicy = read('../src/ros/ros-request-scope.js');
const fieldStore = read('../src/field/store.js');

test('job card has a Peek toggle and an expandable peek panel with the job description', () => {
  assert.match(card, /data-ros-peek-toggle/, 'card renders a Peek toggle button');
  assert.match(card, /data-ros-peek hidden/, 'peek panel starts hidden');
  assert.match(card, /job\.description/, 'peek shows what the job is about');
  assert.match(card, /data-ros-job-status/, 'card status text is updatable in place');
});

test('job card and job page both carry the status switcher form', () => {
  for (const [name, view] of [['card', card], ['detail', detail]]) {
    assert.match(view, /data-ros-status-form/, `${name} renders the status form`);
    assert.match(view, /data-ros-status-select/, `${name} renders the status select`);
    assert.match(view, /data-ros-status-expected/, `${name} carries the expected status guard`);
    assert.match(view, /data-ros-status-banner/, `${name} has a banner for 409 refusals`);
  }
  assert.match(detail, /j\.status_label/, 'detail binds the switcher to the current status label');
});

test('client wires the peek toggle and the status submit (JSON + CSRF pattern)', () => {
  assert.match(client, /data-ros-peek-toggle/, 'peek toggle handler exists');
  assert.match(client, /panel\.hidden = !open/, 'peek handler toggles the panel');
  assert.match(client, /data-ros-status-form/, 'status submit handler exists');
  assert.match(client, /\/api\/ros\/v2\/jobs\/\$\{encodeURIComponent\(String\(jobId\)\)\}\/status/, 'status handler posts to the v2 status route');
});

test('the v2 status route exists, validates, and has a scope policy', () => {
  assert.match(fullSuite, /app\.post\('\/api\/ros\/v2\/jobs\/:id\/status'/, 'route is registered');
  assert.match(fullSuite, /validateJobStatusPayload/, 'route validates its payload');
  assert.match(scopePolicy, /\/api\/ros\/v2\/jobs\/:id\/status/, 'request-scope policy covers the route (no policy = 404 by design)');
});

test('the switcher offers exactly the canonical board statuses', () => {
  const m = fieldStore.match(/export const STATUSES = \[([^\]]+)\]/);
  assert.ok(m, 'field store STATUSES found');
  const board = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  for (const label of board) {
    assert.match(jobsSuite, new RegExp(`'${label.replace(/[.*+?^${'{}'}()|[\]\\]/g, '\\$&')}'`), `JOB_STATUS_LABELS offers ${label}`);
  }
  assert.match(jobsSuite, /validateJobStatusPayload/, 'validator exported');
  assert.match(pagesPlugin, /statuses: JOB_STATUS_LABELS/, 'pages pass the status list to both Jobs views');
});

test('adapter: setJobStatus guards on the seen status; peek fields ride listJobs', () => {
  assert.match(adapter, /async setJobStatus\(/, 'adapter implements setJobStatus');
  assert.match(adapter, /fieldStore\.STATUSES\.includes\(label\)/, 'write path validates against the canonical list');
  assert.match(adapter, /just moved to/, 'stale-screen refusal is plain-English');
  assert.match(adapter, /description: j\.description/, 'jobShape carries the description for peek');
});

test('Jobs stage pills are view switchers, not inert spans (owner: "can\'t switch between views from Bid Submitted")', () => {
  assert.match(jobsPage, /<a class="ros-tab-pill[^"]*" href="\/ros\/jobs\?project=/, 'an All pill links back to the unfiltered list');
  assert.match(jobsPage, /stage=<%= encodeURIComponent\(s\.label\) %>/, 'each stage pill links to its filtered view');
  assert.match(jobsPage, /is-active/, 'the current view pill is highlighted');
  assert.doesNotMatch(jobsPage, /<span class="ros-tab-pill">/, 'no inert span pills remain');
  assert.match(pagesPlugin, /req\.query\?\.stage/, 'the jobs handler reads the stage query');
  assert.match(pagesPlugin, /active_stage: activeStage/, 'the view carries the active stage');
});

test('photo display URL serves bytes: thumb_url uses /thumb, never the /original redirect', () => {
  assert.match(adapter, /thumb_url: `\/api\/v1\/field\/photos\/\$\{Number\(p\.id\)\}\/thumb`/, 'thumb_url points at the bytes-serving thumb route');
  assert.doesNotMatch(adapter, /thumb_url: `\/api\/v1\/field\/photos\/\$\{Number\(p\.id\)\}\/original`/, 'thumb_url no longer masquerades as the original');
});

test('card integrity holds at ALL widths, not just under 640px', () => {
  assert.doesNotMatch(suiteCss, /@media \(max-width: 640px\) \{\s*body\[data-shell="ros"\] \.ros-card/, 'the card override is no longer phone-only');
  assert.match(suiteCss, /body\[data-shell="ros"\] \.ros-card \{\s*grid-template-columns: minmax\(0, 1fr\);/, 'single-column stretch rule applies unconditionally');
  assert.match(suiteCss, /\.ros-photo-frame \{\s*position: relative;\s*width: 100%;/, 'photo frame takes the full card width');
  assert.match(suiteCss, /\.ros-peek \{/, 'peek panel is styled');
  assert.match(suiteCss, /\.ros-status-form \{/, 'status form is styled');
  assert.match(suiteCss, /body\[data-shell="ros"\] \.ros-h1,\s*body\[data-shell="ros"\] \.ros-card-title \{\s*overflow-wrap: anywhere;/, 'long titles wrap instead of clipping');
  assert.match(suiteCss, /body\[data-shell="ros"\] \.ros-card > p \{\s*margin: 0;/, 'card paragraphs lose the default 1em margins that inflated grid rows (Pipeline dead band)');
  assert.match(suiteCss, /body\[data-shell="ros"\] \{\s*-webkit-text-size-adjust: 100%;/, 'mobile text autosizing is pinned off so the phone renders the authored sizes');
});
