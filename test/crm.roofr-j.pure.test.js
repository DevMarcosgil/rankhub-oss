// test/crm.roofr-j.pure.test.js — no database. Roofr lane J (2026-10-30): status-watch diffing, job value and people
// rules, job / customer merge fields, hour-based stale triggers, the 13 starter automations, the 11 starter emails, the
// plain / marketing email styles and the list header count.
import { test } from 'node:test';
import assert from 'node:assert/strict';
const wf = await import('../src/crm/workflows.js');
const sw = await import('../src/crm/status-watch.js');
const ja = await import('../src/crm/job-actions.js');
const jm = await import('../src/crm/job-merge.js');
const tt = await import('../src/crm/time-triggers.js');
const eb = await import('../src/crm/email-builder.js');
const et = await import('../src/crm/email-templates.js');

test('status watch: a first sight is a baseline, a moved value is a change, a steady value is nothing', () => {
  const seen = new Map([[1, 'draft'], [2, 'sent'], [3, 'sent']]);
  const rows = [{ id: 1, value: 'sent' }, { id: 2, value: 'sent' }, { id: 4, value: 'draft' }, { id: 3, value: 'accepted' }];
  const { changes, baseline } = sw.diffWatch(seen, rows);
  assert.deepEqual(changes.map((c) => [c.id, c.from, c.value]), [[1, 'draft', 'sent'], [3, 'sent', 'accepted']]);
  assert.deepEqual(baseline.map((b) => b.id), [4]);
});

test('status watch: every trigger is registered live with its own filters, and the job triggers are per-job', () => {
  const live = new Set(wf.catalogue().triggers.filter((t) => t.status === 'live').map((t) => t.key));
  for (const key of [...sw.WATCH_TRIGGERS, 'proposal_stale']) {
    assert.ok(live.has(key), `${key} is a live trigger`);
    assert.ok(Array.isArray(wf.TRIGGER_FILTERS[key]), `${key} lists its filters`);
  }
  assert.deepEqual(wf.TRIGGER_FILTERS['work_order.status'], ['status']);
  assert.deepEqual(wf.TRIGGER_FILTERS['job.status'], ['to', 'from']);
  for (const key of ['job.status', 'proposal.signed', 'work_order.status', 'proposal_stale']) assert.ok(wf.JOB_SCOPED_TRIGGERS.has(key), key);
  assert.ok(!wf.JOB_SCOPED_TRIGGERS.has('job_stale_status'), 'job_stale_status stays once per customer (first-job review rule)');
  assert.ok(!wf.JOB_SCOPED_TRIGGERS.has('contact_created'));
});

test('trigger filters: status, tags and hours narrow the way the builder says', () => {
  assert.ok(wf.matches({ status: 'accepted' }, { status: 'accepted' }));
  assert.ok(!wf.matches({ status: 'accepted' }, { status: 'rejected' }));
  assert.ok(wf.matches({ status: 'accepted|completed' }, { status: 'completed' }));
  assert.ok(wf.matches({ tags_contains: 'insurance' }, { tags: 'Storm, Insurance claim' }));
  assert.ok(!wf.matches({ tags_contains: 'insurance' }, { tags: 'Storm' }));
  assert.ok(wf.matches({ hours: '6' }, { hours: 7 }));
  assert.ok(!wf.matches({ hours: '6' }, { hours: 5 }));
  assert.ok(wf.matches({ to: 'Needs Bid' }, { from: '', to: 'Needs Bid' }));
});

test('hour-based stale triggers: the scan bound is the smallest wait in hours (days count 24 each)', () => {
  const d = (f) => JSON.stringify({ trigger: { filters: f } });
  assert.equal(tt.minHoursOf([d({ days: '2' }), d({ hours: '6' })]), 6);
  assert.equal(tt.minHoursOf([d({ days: '1' })]), 24);
  assert.equal(tt.minHoursOf([d({})]), 0);
  assert.equal(tt.hoursSince('2026-10-30T00:00:00Z', new Date('2026-10-30T07:30:00Z')), 7);
  assert.ok(tt.TIME_TRIGGERS.includes('proposal_stale'));
});

test('job value: signed proposals plus signed change orders, or the latest declined proposal', () => {
  const signed = [{ id: 1, options: [{ key: 'good', total_cents: 900000 }, { key: 'best', total_cents: 1200000 }], chosen_option: 'best', total_cents: 900000 }, { id: 2, options: '[]', chosen_option: null, total_cents: 50000 }];
  assert.equal(ja.proposalValueCents(signed[0]), 1200000, 'the option the customer chose');
  assert.equal(ja.proposalValueCents(signed[1]), 50000, 'no option: the document total');
  assert.deepEqual(ja.jobValueFor('won_total', { signed, changeOrders: [{ delta_cents: 30000 }, { delta_cents: -10000 }] }), { cents: 1270000, count: 4 });
  assert.equal(ja.jobValueFor('won_total', { signed: [] }), null, 'nothing signed: leave the value alone');
  const declined = [{ id: 5, declined_at: '2026-10-01T10:00:00Z', total_cents: 111 }, { id: 6, declined_at: '2026-10-09T10:00:00Z', total_cents: 222 }, { id: 4, declined_at: '2026-10-09T10:00:00Z', total_cents: 333 }];
  assert.equal(ja.jobValueFor('latest_lost', { declined }).cents, 222, 'newest date, then the higher id');
  assert.equal(ja.jobValueFor('bogus', { signed }), null);
  assert.equal(ja.jobValueFor('won_total', { signed: [{ options: null, total_cents: 100 }], changeOrders: [{ delta_cents: -500 }] }).cents, 0, 'never negative');
});

test('job actions are real steps: catalogue, fields, required settings and a clean definition', () => {
  for (const type of ja.JOB_STEP_TYPES) {
    const kind = wf.stepKind(type);
    assert.equal(kind.status, 'live', type);
    assert.ok(wf.STEP_FIELDS[type]?.length, `${type} has settings`);
  }
  assert.deepEqual(wf.stepConfigErrors({ trigger: { type: 'proposal.signed', filters: {} }, steps: [{ id: 'a', type: 'set_job_owner', config: {} }] }).length, 1, 'owner needs a user');
  assert.equal(wf.stepConfigErrors({ trigger: { type: 'proposal.signed', filters: {} }, steps: [{ id: 'a', type: 'set_job_value', config: { rule: 'won_total' } }] }).length, 0);
});

test('merge fields: job and customer tokens fill, blank when missing, unknown ones stay for the check to flag', () => {
  const vars = { ...jm.customerVars('Dana Q. Reyes'), 'job.address': '12 Oak St, Richmond KY', 'job.owner': 'Marcos', 'job.owner_email': '' };
  assert.equal(jm.fillJobTokens('Hi {{customer.first_name}} {{ customer.last_name }}, {{job.address}} ({{customer.full_name}}) -{{job.owner}}', vars), 'Hi Dana Reyes, 12 Oak St, Richmond KY (Dana Q. Reyes) -Marcos');
  assert.equal(jm.fillJobTokens('[{{job.owner_email}}][{{job.name}}]', vars), '[][]', 'a known token with no value is blank');
  assert.equal(jm.fillJobTokens('{{job.nope}} {{contact.name}}', vars), '{{job.nope}} {{contact.name}}');
  assert.deepEqual(jm.customerVars(''), { 'customer.full_name': '', 'customer.first_name': '', 'customer.last_name': '' });
  const check = eb.checkMergeFields(['{{job.address}} {{customer.full_name}} {{job.owner_email}} {{job.bogus}}']);
  assert.deepEqual(check.unknown, ['job.bogus']);
});

test('the 13 starter automations load as valid drafts and every step setting passes the publish check', () => {
  const starters = wf.RECIPES.filter((r) => r.key.startsWith('rf_'));
  assert.equal(starters.length, 13);
  assert.equal(new Set(starters.map((r) => r.key)).size, 13);
  for (const r of starters) {
    assert.doesNotThrow(() => wf.validateDefinition(r.definition), r.key);
    assert.deepEqual(wf.stepConfigErrors(wf.validateDefinition(r.definition)), [], r.key);
    for (const s of r.definition.steps) if (s.type === 'draft_sms') assert.ok(r.definition.settings?.time_window, `${r.key}: a text waits for business hours`);
  }
  const types = new Set(starters.map((r) => r.definition.trigger.type));
  for (const t of ['proposal.signed', 'proposal.sent', 'proposal_stale', 'job.status', 'job_stale_status', 'appointment_booked']) assert.ok(types.has(t), t);
});

test('the 11 starter emails: ours, with known merge fields and no promises of price or phone', () => {
  assert.equal(et.STARTERS.length, 11);
  const cats = new Set(et.STARTERS.map((t) => t.category));
  for (const c of ['New leads', 'Proposals', 'Invoices', 'Events', 'Change orders', 'General']) assert.ok(cats.has(c), c);
  for (const t of et.STARTERS) {
    const blocks = eb.parseBlocks(t.blocks);
    const check = eb.checkMergeFields([t.subject, ...eb.blockTexts(blocks)]);
    assert.ok(check.ok, `${t.key}: unknown ${check.unknown}`);
    assert.ok(!/\$\d|\(\d{3}\)|\d{3}-\d{4}/.test(JSON.stringify(t)), `${t.key}: no invented price or phone`);
  }
  assert.equal(et.listStarters().length, 11);
});

test('content style: Marketing carries the logo and brand colour, Plain text carries neither', async () => {
  const blocks = [{ type: 'text', text: 'Hello', align: 'left' }, { type: 'button', label: 'Open', url: 'https://example.com/x', align: 'left' }];
  const brand = { logo_url: 'https://example.com/logo.png', logo_alt: 'Logo', primary: '#123456' };
  const marketing = await eb.renderEmail(blocks, { subject: 'S', brand, style: 'marketing' });
  const plain = await eb.renderEmail(blocks, { subject: 'S', brand, style: 'plain' });
  assert.ok(marketing.html.includes('logo.png') && marketing.html.includes('#123456'));
  assert.ok(!plain.html.includes('logo.png') && !plain.html.includes('#123456') && !plain.html.includes('background:#f4f4f5'));
  assert.ok(plain.html.includes('Hello'));
  assert.deepEqual(plain.links, marketing.links);
});

test('automations list header: total, turned on and off', () => {
  assert.deepEqual(wf.workflowSummary([{ status: 'published' }, { status: 'draft' }, { status: 'published' }, { status: 'paused' }]), { total: 4, enabled: 2, disabled: 2 });
  assert.deepEqual(wf.workflowSummary([]), { total: 0, enabled: 0, disabled: 0 });
});
