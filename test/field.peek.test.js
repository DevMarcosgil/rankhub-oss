// Job Board Peek panel (public/field-peek.js). No database: the HTML is a pure function of the Job page JSON.
// Fixture names are fake. Money the role cannot see is already stripped before this runs; the renderer also
// refuses to print a money section when extra.money_hidden is set, and masks $ amounts left in text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { renderPeek, peekDates, prettyDate } from '../public/field-peek.js';

const href = '/field/job?project=7&job=42';

function job(over = {}) {
  return {
    job_code: '26-42-Example', status: 'Scheduled', type: 'Reroof', days_in_status: 4,
    customer_name: 'Ada Example', customer_phone: '(859) 555-0100', customer_email: 'ada@example.test',
    address: '100 Demo Lane, Richmond, KY', lat: 37.748, lng: -84.294,
    description: 'Tear off two layers.\nInstall architectural shingles.',
    company: 'Demo Roofing', sales_rep: 'Sam Seller', crew: 'Crew North', lead_source: 'Google LSA', squares: '28.00',
    date_sales: '2026-04-02', date_build_start: '2026-04-15', date_completed: null, date_contract: '2026-04-03',
    date_permit_app: null, date_material_del: '', price_cents: 1420000,
    ...over,
  };
}

function vm(overJob = {}, extra = {}) {
  const record = {
    job: job(overJob),
    totals: {
      revenue: 0, spent: 80000, billed: 0, balance_due: 0,
      money: { price_cents: 1420000, total_cost_cents: 80000, outstanding_cents: 1420000, costs_cents: 80000 },
    },
    checklist_progress: { done: 3, total: 8, label: '3/8' },
    estimates: [{ id: 1, number: 'E-1', status: 'sent', total_cents: 1420000 }],
    log: [
      { id: 9, kind: 'status', said: 'Status: Needs Bid → Scheduled', when_et: '2026-04-01 09:00' },
      { id: 11, kind: 'note', said: 'Homeowner wants ridge vent.', when_et: '2026-04-04 15:10', next_action: 'Order ridge vent' },
      { id: 10, kind: 'note', said: 'Older note.', when_et: '2026-04-02 08:00' },
      { id: 12, kind: 'note', said: 'Bring the dump trailer.', when_et: '2026-04-05 07:00' },
      { id: 8, kind: 'update_job', said: 'Repair Price: (blank) → $14,200.00', when_et: '2026-04-01 09:01' },
    ],
  };
  return { state: 'ok', extra: { record, money_hidden: false, ...extra } };
}

test('a filled job shows scope, tap-to-call, tap-to-email, maps, people, dates, money, notes and the job link', () => {
  const html = renderPeek(vm(), href);
  assert.match(html, /26-42-Example/);
  assert.match(html, /Scheduled/);
  assert.match(html, /Reroof/);
  assert.match(html, /4 days/);
  assert.match(html, /3\/8 checklist/);
  assert.match(html, /Ada Example/);
  assert.match(html, /href="tel:8595550100"/);
  assert.match(html, /Call \(859\) 555-0100/);
  assert.match(html, /href="mailto:ada@example\.test"/);
  assert.match(html, /https:\/\/www\.google\.com\/maps\/search\/\?api=1&amp;query=37\.748%2C-84\.294/);
  assert.match(html, /100 Demo Lane, Richmond, KY/);
  assert.match(html, /Scope of work/);
  assert.match(html, /Tear off two layers\.\nInstall architectural shingles\./);
  assert.match(html, /Sales rep/);
  assert.match(html, /Sam Seller/);
  assert.match(html, /Crew North/);
  assert.match(html, /Google LSA/);
  assert.match(html, /Squares/);
  assert.match(html, />28</);
  assert.match(html, /Demo Roofing/);
  assert.match(html, /Sold/);
  assert.match(html, /Apr 2, 2026/);
  assert.match(html, /Apr 15, 2026/);
  assert.match(html, /Contract/);
  assert.match(html, /\$14,200\.00/);
  assert.match(html, /Costs/);
  assert.match(html, /\$800\.00/);
  assert.match(html, /Balance owed/);
  assert.doesNotMatch(html, /Permit|Materials/);
  assert.match(html, /Bring the dump trailer\./);
  assert.match(html, /Homeowner wants ridge vent\./);
  assert.match(html, /Next: Order ridge vent/);
  assert.match(html, /Older note\./);
  assert.doesNotMatch(html, /Status: Needs Bid/);
  assert.doesNotMatch(html, /Repair Price: \(blank\)/);
  assert.match(html, /href="\/field\/job\?project=7&amp;job=42">Open job/);
  // Dec 20, 2026: the "Add note" link became an in-panel composer (editors) + "View all notes";
  // this fixture has no jobs.edit grant, so only the view-all path renders.
  assert.match(html, /href="\/field\/job\?project=7&amp;job=42&amp;tab=log">View all notes/);
  assert.match(html, /1 estimate &amp; invoice/);
  assert.doesNotMatch(html, /E-1/);
});

test('empty fields are left out, and a job that has started labels the build-start date Started', () => {
  const bare = renderPeek({
    extra: {
      money_hidden: false,
      record: {
        job: job({
          customer_name: '', customer_phone: '', customer_email: '', address: '', lat: null, lng: null, description: '',
          company: '', sales_rep: '', crew: '', lead_source: '', squares: null,
          date_sales: null, date_build_start: '2026-05-01', date_contract: null, date_completed: '2026-05-20',
          date_permit_app: '2026-04-20', date_material_del: '2026-04-28',
          status: 'In Progress', type: '', days_in_status: null, price_cents: null,
        }),
        totals: { money: { price_cents: null, total_cost_cents: 0, outstanding_cents: null } },
        checklist_progress: { done: 0, total: 0, label: '0/0' },
        estimates: [],
        log: [{ id: 1, kind: 'new_job', said: 'New job', when_et: '2026-04-01 09:00' }],
      },
    },
  }, href);
  assert.match(bare, />Started</);
  assert.match(bare, /May 1, 2026/);
  assert.match(bare, />Completed</);
  assert.match(bare, /Permit/);
  assert.match(bare, /Materials/);
  assert.doesNotMatch(bare, /Scheduled|Scope of work|Customer|Address|Details|Money|Notes|tel:|mailto:|maps\/search|Sales rep|Lead source|\$/);
  assert.match(bare, /Open job/);
});

test('a role without money.view sees no money section and no dollar amounts in the scope or notes', () => {
  const html = renderPeek(vm({
    description: 'Quoted $14,200 for the tear-off.',
  }, { money_hidden: true }), href);
  const record = vm().extra.record;
  record.totals = null;
  record.job.price_cents = null;
  record.log = [{ id: 3, kind: 'note', said: 'Materials were $800.00', when_et: '2026-04-04 10:00', next_action: 'Pay the $50 dump fee' }];
  const stripped = renderPeek({ extra: { money_hidden: true, record } }, href);
  for (const out of [html, stripped]) {
    assert.doesNotMatch(out, /\$\d/);
    assert.doesNotMatch(out, /Money|Price|Costs|Balance owed|14,200|800\.00/);
  }
  assert.match(html, /Quoted \$\*\*\* for the tear-off\./);
  assert.match(stripped, /Materials were \$\*\*\*/);
  assert.match(stripped, /Pay the \$\*\*\* dump fee/);
  assert.match(stripped, /Scope of work/);
  assert.match(stripped, /Ada Example/);
});

test('text is escaped, a bad job link is not used, and a missing job says so', () => {
  const html = renderPeek(vm({
    customer_name: '<Ada & "Co">',
    description: '<script>alert(1)</script>',
    address: '1 "Main" & Oak',
    lat: null, lng: null,
  }), 'javascript:alert(1)');
  assert.match(html, /&lt;Ada &amp; &quot;Co&quot;&gt;/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /href="\/field\/job">Open job/);
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, /maps\/search\/\?api=1&amp;query=1%20%22Main%22%20%26%20Oak/);
  assert.equal(renderPeek({ message: 'Job not found' }, href), '<p class="muted">Job not found</p>');
  assert.equal(renderPeek({}, href), '<p class="muted">Not found</p>');
});

test('dates: sold and scheduled before work starts; started once the job is in progress; blanks drop out', () => {
  assert.deepEqual(peekDates({ status: 'Scheduled', date_sales: '2026-04-02', date_build_start: '2026-04-15' }).map(r => r[0]), ['Sold', 'Scheduled']);
  assert.deepEqual(peekDates({ status: 'In Progress', date_sales: '2026-04-02T00:00:00.000Z', date_build_start: '2026-04-15', date_completed: '2026-05-01' }).map(([k]) => k), ['Sold', 'Started', 'Completed']);
  assert.deepEqual(peekDates({ status: 'Needs Bid' }), []);
  assert.equal(prettyDate('2026-04-02'), 'Apr 2, 2026');
});

test('the board page loads the peek module, and a phone still shows the Peek button', () => {
  const ejs = fs.readFileSync(new URL('../views/tools/field-board.ejs', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../public/app.css', import.meta.url), 'utf8');
  assert.match(ejs, /field-peek\.js/);
  assert.match(ejs, /id="field-slideover"/);
  assert.match(ejs, /name="description"/);
  assert.match(css, /\.field-card \.field-peek \{ display: inline-flex/);
  assert.doesNotMatch(css, /\.field-card \.field-peek \{ display: none/);
});
