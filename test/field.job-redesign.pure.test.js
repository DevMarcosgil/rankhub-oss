import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const ejs = require(process.env.EJS_PATH || 'ejs');
const source = (name) => readFileSync(new URL('../' + name, import.meta.url), 'utf8');
const partial = source('views/partials/field-job-workflow.ejs');
const render = (changes = {}) => ejs.render(partial, {
  pid: 2, tr: (s) => s,
  j: { id: 354, status: 'Bid Submitted', contact_id: 9, days_in_status: 6 },
  canEdit: true, directions: { google: 'https://maps.example/354' },
  ...changes,
});

test('workflow header: 8 stages in order, current stage marked, no stage lost', () => {
  const html = render();
  const stages = ['Needs Bid', 'Bid Submitted', 'Sold', 'Scheduled', 'In Progress', 'Completed', 'Invoiced', 'Paid'];
  let last = -1;
  for (const st of stages) {
    const i = html.indexOf(`data-cj-move="${st}"`) >= 0 ? html.indexOf(`data-cj-move="${st}"`) : html.indexOf(`>${st}<`);
    assert.ok(i > last, `${st} appears in order`);
    last = i;
  }
  assert.match(html, /aria-current="step"[^>]*>Bid Submitted|Bid Submitted<\/span>/);
  assert.match(html, /Step 2 of 8: Bid Submitted/);
});

test('next step hero follows the stage and points at real destinations', () => {
  assert.match(render(), /Preview &amp; Send Proposal|cj-next-btn" href="\/field\/proposals\?project=2&amp;job=354"/);
  const needsBid = render({ j: { id: 354, status: 'Needs Bid', contact_id: 9 } });
  assert.match(needsBid, /Create Estimate/);
  assert.match(needsBid, /tab=estimates/);
  const sold = render({ j: { id: 354, status: 'Sold', contact_id: 9 } });
  assert.match(sold, /Schedule Job/);
  assert.match(sold, /tab=schedule/);
  const inProgress = render({ j: { id: 354, status: 'In Progress', contact_id: 9 } });
  assert.match(inProgress, /data-cj-move="Completed"/);
  const invoiced = render({ j: { id: 354, status: 'Invoiced', contact_id: 9 } });
  assert.match(invoiced, /Record Payment/);
  assert.match(invoiced, /tab=ar/);
});

test('stepper moves reuse the existing status form — the partial adds no form and no POST endpoint', () => {
  const html = render();
  assert.doesNotMatch(html, /<form|method="post"|\/field\/jobs\//);
  assert.match(html, /#job-status/);
  assert.match(html, /select\[name="status"\]/);
});

test('read-only jobs get spans, not move buttons', () => {
  const html = render({ canEdit: false });
  assert.doesNotMatch(html, /<button[^>]*data-cj-move=/);
  assert.match(html, /cj-step-btn/);
});

test('job page includes the workflow header and the redesign stylesheet is wired and scoped', () => {
  const jobView = source('views/tools/field-job.ejs');
  assert.match(jobView, /field-job-workflow\.ejs/);
  assert.ok(jobView.indexOf('field-job-workflow.ejs') < jobView.indexOf('class="field-job-admin"'), 'workflow header sits above the admin drawer');
  // No feature removed: the admin drawer, status form, tabs and KPI strip are all still in the template.
  for (const keep of ['field-job-admin', 'id="job-status"', 'field-job-primary', 'field-job-sections', 'r13-cover-pick', 'id="job-edit"']) {
    assert.ok(jobView.includes(keep), `${keep} still present`);
  }
  const layout = source('views/layout.ejs');
  assert.match(layout, /classic-job-redesign\.css/);
  const css = source('public/classic-job-redesign.css');
  for (const token of ['#0F2040', '#F5A623', 'min-height: 48px', 'min-height: 44px', ':has(.cj-workflow)', 'max-width: 1200px', 'font-size: 16px']) {
    assert.ok(css.includes(token), `css carries ${token}`);
  }
  // Money strip: only the strip hides Total cost / Contract value / GP after labor (3rd/6th/7th KPI);
  // the server still emits all seven (see src/tools/field.js) and the Money tabs keep the data.
  assert.match(css, /\.kpi:nth-child\(3\)/);
  assert.match(css, /\.kpi:nth-child\(6\)/);
  assert.match(css, /\.kpi:nth-child\(7\)/);
  assert.match(source('src/tools/field.js'), /'Contract value'/);
});
