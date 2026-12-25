// test/crm.jn106.pure.test.js — no database. JobNimbus batch 4 (migration 106): webhook signing, the SSRF guard,
// the recipe library against the workflow validator, time-trigger date math in America/New_York, trigger filters,
// the skip_automations / actor flags and the document email text. No network: every DNS answer is injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
const hooks = await import('../src/crm/webhooks.js');
const tt = await import('../src/crm/time-triggers.js');
const wf = await import('../src/crm/workflows.js');
const ev = await import('../src/crm/events.js');
const { withFlags } = await import('../src/context.js');
const { composeDocEmail } = await import('../src/crm/doc-email.js');
const inbound = await import('../src/crm/inbound-hooks.js');
const { isPublicPath } = await import('../src/security.js');

test('outbound signature is sha256=HMAC-SHA256(secret, raw body) and verifies only the exact body', () => {
  const secret = 'a'.repeat(64);
  const body = JSON.stringify({ event: 'contact_created', contact: { id: 1 }, job: null, run_id: 7 });
  const want = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
  assert.equal(hooks.signBody(secret, body), want);
  assert.equal(hooks.verifySignature(secret, body, want), true);
  assert.equal(hooks.verifySignature(secret, `${body} `, want), false);
  assert.equal(hooks.verifySignature('b'.repeat(64), body, want), false);
  assert.equal(hooks.verifySignature(secret, body, ''), false);
  assert.match(hooks.newSecret(), /^[a-f0-9]{64}$/);
});

test('SSRF guard: private, loopback, link-local and reserved addresses are refused; public ones pass', () => {
  for (const ip of ['10.0.0.1', '10.255.255.255', '172.16.0.1', '172.31.255.254', '192.168.0.10', '127.0.0.1', '127.8.8.8', '169.254.169.254', '0.0.0.0', '100.64.0.1', '224.0.0.1',
    '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.1.2.3', '::ffff:a9fe:a9fe', 'not-an-ip', '']) assert.equal(hooks.isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '192.169.0.1', '2606:4700:4700::1111', '::ffff:8.8.8.8']) assert.equal(hooks.isPrivateIp(ip), false, ip);
});

test('SSRF guard: URL syntax rules and DNS answers (every answer must be public)', async () => {
  assert.throws(() => hooks.checkUrl('ftp://example.com/x'), /https/);
  assert.throws(() => hooks.checkUrl('https://user:pw@example.com/x'), /credentials/);
  assert.throws(() => hooks.checkUrl('http://127.0.0.1:8080/'), /Private/);
  assert.throws(() => hooks.checkUrl('http://[::1]/'), /Private/);
  assert.throws(() => hooks.checkUrl('https://localhost/x'), /Local/);
  assert.throws(() => hooks.checkUrl('https://printer.local/x'), /Local/);
  assert.throws(() => hooks.checkUrl('not a url'), /full URL/);
  assert.equal(hooks.checkUrl('https://hooks.example.com/catch/1').hostname, 'hooks.example.com');
  const answer = (list) => async () => list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  await assert.rejects(hooks.resolvePublic('https://evil.example.com/', { lookup: answer(['10.0.0.5']) }), /private or reserved/);
  await assert.rejects(hooks.resolvePublic('https://mixed.example.com/', { lookup: answer(['93.184.216.34', '127.0.0.1']) }), /127\.0\.0\.1/);
  await assert.rejects(hooks.resolvePublic('https://v6.example.com/', { lookup: answer(['fe80::1']) }), /private/);
  await assert.rejects(hooks.resolvePublic('https://none.example.com/', { lookup: answer([]) }), /did not resolve/);
  const ok = await hooks.resolvePublic('https://ok.example.com/x?y=1', { lookup: answer(['93.184.216.34']) });
  assert.equal(ok.address, '93.184.216.34');
  assert.equal(ok.family, 4);
  // A refused target never opens a socket: postSigned answers without the network.
  const r = await hooks.postSigned({ url: 'https://evil.example.com/', secret: 's', body: '{}', lookup: answer(['192.168.1.1']) });
  assert.equal(r.ok, false);
  assert.equal(r.statusCode, null);
  assert.match(r.error, /private or reserved/);
});

test('delivery retries: 1 + 3 retries at 1, 5 and 25 minutes, then stop', () => {
  assert.equal(hooks.MAX_ATTEMPTS, 4);
  assert.deepEqual([1, 2, 3, 4].map(hooks.backoffAfter), [60, 300, 1500, null]);
  assert.equal(hooks.TIMEOUT_MS, 10000);
});

test('webhook body is { event, contact, job, run_id } with integer cents and no internal columns', () => {
  const b = hooks.webhookBody({ event: 'opportunity_status_changed', contact: { id: 3, name: 'Pat Sample', email: 'pat@example.com', phone: '555-0100', company: '', source: 'web', revision: 4, workspace_id: 1 },
    job: { id: 9, job_code: '26-9-Sample', status: 'Sold', type: 'Reroof', price_cents: '1250000', lead_source: 'Referral', sales_rep: 'Rep A', address: '1 Example St', workspace_id: 1 }, runId: 12 });
  assert.deepEqual(Object.keys(b), ['event', 'contact', 'job', 'run_id']);
  assert.equal(b.job.price_cents, 1250000);
  assert.equal(b.contact.revision, undefined);
  assert.equal(b.job.workspace_id, undefined);
  assert.equal(hooks.webhookBody({ event: 'x', contact: null, job: null, runId: null }).job, null);
});

test('recipe library: 12+ recipes, unique keys, each a valid workflow definition with its filters kept', () => {
  assert.ok(wf.RECIPES.length >= 12, `${wf.RECIPES.length} recipes`);
  assert.equal(new Set(wf.RECIPES.map((r) => r.key)).size, wf.RECIPES.length);
  for (const r of wf.RECIPES) {
    const d = wf.validateDefinition(r.definition);
    assert.ok(d.trigger.type, r.key);
    assert.ok(d.steps.length, r.key);
    assert.deepEqual(d.trigger.filters, Object.fromEntries(Object.entries(r.definition.trigger.filters).map(([k, v]) => [k, String(v)])), `${r.key} filters survive validation`);
    assert.ok(r.name && r.description, r.key);
  }
  const triggers = new Set(wf.RECIPES.map((r) => r.definition.trigger.type));
  for (const t of ['invoice_overdue', 'job_stale_status', 'payment_received', 'inbound_webhook', 'estimates']) assert.ok(triggers.has(t), t);
  const steps = new Set(wf.RECIPES.flatMap((r) => r.definition.steps.map((s) => s.type)));
  for (const s of ['send_invoice', 'send_receipt', 'create_job_task', 'change_job_status', 'add_job_note', 'webhook_custom_webhook']) assert.ok(steps.has(s), s);
});

test('catalogue: new keys are live, appended after their block, and no job.status trigger is added (ROOFR-098 owns it)', () => {
  const { triggers, actions } = wf.catalogue();
  const live = (list, k) => list.find((i) => i.key === k)?.status;
  for (const k of ['invoice_overdue', 'task_due', 'job_stale_status', 'inbound_webhook']) assert.equal(live(triggers, k), 'live', k);
  for (const k of ['create_job_task', 'change_job_status', 'add_job_note', 'webhook_custom_webhook', 'send_invoice', 'send_estimate', 'send_receipt']) assert.equal(live(actions, k), 'live', k);
  // Roofr 098 (now on main) registers job.status; 106 must not add a second or parallel key.
  assert.equal(triggers.filter((t) => t.key === 'job.status').length, 1, 'exactly one job.status trigger (Roofr 098)');
  assert.equal(triggers.find((t) => t.key === 'job.status').label, 'Job status changed');
  assert.ok(!triggers.some((t) => t.key === 'job_status'), 'no parallel job_status trigger');
  const firstAction = wf.CATALOG.findIndex((i) => i.kind === 'action');
  for (const k of ['invoice_overdue', 'task_due', 'job_stale_status']) assert.ok(wf.CATALOG.findIndex((i) => i.key === k) < firstAction, `${k} sits in the trigger block`);
  // JobNimbus 106 appended these five actions together. Later batches append after them
  // (marketplace action, community triggers, verify_email, generate_audit_report), so they are not the file's end.
  const keys = wf.CATALOG.map((i) => i.key);
  const jn = ['create_job_task', 'change_job_status', 'add_job_note', 'send_estimate', 'send_receipt'];
  const start = keys.indexOf(jn[0]);
  assert.deepEqual(keys.slice(start, start + jn.length), jn);
  assert.ok(keys.indexOf('generate_audit_report') > keys.indexOf('send_receipt'), 'later catalog rows follow the JobNimbus actions');
  assert.deepEqual(wf.TRIGGER_FILTERS.job_stale_status, ['status', 'type', 'days', 'hours']); // Roofr lane J adds the hours filter
  assert.deepEqual(wf.TRIGGER_FILTERS.inbound_webhook, ['hook_id']);
});

test('time-trigger date math is Eastern calendar days', () => {
  assert.equal(tt.daysBetween('2026-12-31', '2027-01-02'), 2);
  assert.equal(tt.daysBetween('2026-10-04', '2026-10-01'), -3);
  // Across the fall DST change (Nov 1 2026) a calendar day is still one day.
  assert.equal(tt.daysBetween('2026-10-31', '2026-11-02'), 2);
  // 03:30 UTC on Oct 4 is still Oct 3 in Kentucky.
  assert.equal(tt.etDay(new Date('2026-10-04T03:30:00Z')), '2026-10-03');
  assert.equal(tt.etDay(new Date('2026-10-04T04:30:00Z')), '2026-10-04');
  // A DATE due on Oct 1: at 23:30 ET on Oct 3 it is 2 days overdue, at 00:30 ET Oct 4 it is 3.
  const due = new Date('2026-10-01T00:00:00Z');
  assert.equal(tt.daysOverdue(due, new Date('2026-10-04T03:30:00Z')), 2);
  assert.equal(tt.daysOverdue(due, new Date('2026-10-04T04:30:00Z')), 3);
  assert.equal(tt.daysOverdue('2026-10-04', new Date('2026-10-04T15:00:00Z')), 0);
  // DATETIME stamps: same Eastern day = 0, even 23 hours apart; next Eastern day = 1 even 2 hours apart.
  assert.equal(tt.daysSince(new Date('2026-10-03T04:30:00Z'), new Date('2026-10-04T03:30:00Z')), 0);
  assert.equal(tt.daysSince(new Date('2026-10-04T03:00:00Z'), new Date('2026-10-04T05:00:00Z')), 1);
  assert.equal(tt.daysSince(null), null);
  // Winter (EST, UTC-5): 04:30 UTC on Jan 15 is still Jan 14.
  assert.equal(tt.etDay(new Date('2027-01-15T04:30:00Z')), '2027-01-14');
});

test('time-trigger scan bound and `days` filter semantics (at least)', () => {
  assert.equal(tt.minDaysOf(['{"trigger":{"filters":{"days":"7"}}}', { trigger: { filters: { days: 14 } } }]), 7);
  assert.equal(tt.minDaysOf([{ trigger: { filters: {} } }, { trigger: { filters: { days: '3' } } }]), 0, 'a workflow with no days sees every object');
  assert.equal(tt.minDaysOf(['not json']), 0);
  assert.equal(wf.matches({ days: '7' }, { days: 7 }), true);
  assert.equal(wf.matches({ days: '7' }, { days: 30 }), true);
  assert.equal(wf.matches({ days: '7' }, { days: 6 }), false);
  assert.equal(wf.matches({ days: '7' }, {}), false);
  assert.equal(wf.matches({ status: 'Bid Submitted', days: '14' }, { status: 'Bid Submitted', days: 15 }), true);
  assert.equal(wf.matches({ status: 'Bid Submitted', days: '14' }, { status: 'Sold', days: 15 }), false);
  assert.equal(wf.matches({ status: '' }, { status: 'anything' }), true);
  assert.deepEqual(tt.TIME_TRIGGERS, ['invoice_overdue', 'task_due', 'job_stale_status', 'bill_due', 'lease_expiring', 'document_expiring', 'birthday_reminder', 'custom_date_reminder', 'stale_opportunities', 'proposal_stale', 'wo_sla_breached', 'calendar_event.upcoming', 'calendar_event.finished']); // Roofr lane J appends proposal_stale, RX-w5-10 the two calendar event scans; realty field RF5 adds lease_expiring, RF6 document_expiring; GHL lane 1 adds the date reminders and stale deals
  assert.deepEqual(tt.LOOKAHEAD, { lease_expiring: tt.LEASE_EXPIRING_DAYS, document_expiring: tt.LEASE_EXPIRING_DAYS }, 'the look-ahead triggers and their blank within_days');
  assert.equal(tt.maxWithinOf([{ trigger: { filters: {} } }], 7), 7, 'a blank within_days takes the trigger default');
  assert.deepEqual(wf.TRIGGER_FILTERS.document_expiring, ['within_days', 'doc_type']);
});

test('skip_automations suppresses emitEvent before any query; actor falls back user -> system', async () => {
  let queries = 0;
  const db = { get: async () => { queries++; return { x: 1 }; }, run: async () => { queries++; return {}; }, after: () => {} };
  assert.equal(await withFlags({ skipAutomations: true }, () => ev.emitEvent(db, { workspaceId: 1, projectId: 1 }, 'contact_created', 1, {})), false);
  assert.equal(queries, 0);
  assert.equal(ev.actorOf({ userId: 5 }), 'user:5');
  assert.equal(ev.actorOf({}), 'system');
  assert.equal(await withFlags({ actor: 'key:9' }, async () => ev.actorOf({ userId: 5 })), 'key:9');
  // The flag does not leak outside the call.
  assert.equal(ev.actorOf({ userId: 5 }), 'user:5');
});

test('job-aware if/else fields and step config fields exist', () => {
  assert.deepEqual(wf.JOB_FIELDS, ['status', 'type', 'price_cents', 'lead_source', 'sales_rep', 'days_in_status']);
  assert.match(wf.STEP_FIELDS.if_else[1][2], /\|gt\|lt$/);
  assert.deepEqual(wf.STEP_FIELDS.change_job_status.map((f) => f[0]), ['status', 'from_status', 'job_workflow']);
  assert.equal(wf.jobMerge('Call about {{job.code}} ({{ job.status }})', { job_code: '26-4-Sample', status: 'Bid Submitted' }), 'Call about 26-4-Sample (Bid Submitted)');
});

test('document email text: integer cents, link, balance; receipt and estimate wording', () => {
  const doc = { id: 4, number: 'INV-0004', total_cents: 250000, paid_cents: 100000, due_date: '2026-09-20', public_token: 'f'.repeat(32) };
  const inv = composeDocEmail({ kind: 'send_invoice', doc, contact: { name: 'Pat Sample' }, business: 'Example Roofing', link: 'https://app.example/d/x' });
  assert.equal(inv.subject, 'Invoice INV-0004 from Example Roofing');
  assert.match(inv.text, /balance of \$1,500\.00/);
  assert.match(inv.text, /due 2026-09-20/);
  assert.match(inv.text, /^Hello Pat,/);
  const rec = composeDocEmail({ kind: 'send_receipt', doc: { ...doc, paid_cents: 250000 }, contact: { name: 'Pat' }, amountCents: 150000, link: 'L' });
  assert.match(rec.text, /payment of \$1,500\.00/);
  assert.match(rec.text, /paid in full/);
  assert.match(composeDocEmail({ kind: 'send_estimate', doc: { id: 2, number: 'EST-2', total_cents: 99, paid_cents: 0 }, contact: {}, link: 'L' }).text, /\$0\.99/);
});

test('inbound hooks: token shape, public path, email and phone normalisation', () => {
  const tok = 'ab12'.repeat(8);
  assert.ok(inbound.TOKEN.test(tok));
  assert.equal(isPublicPath(`/hooks/in/${tok}`), true);
  assert.equal(isPublicPath('/hooks/in/ABC'), false);
  assert.equal(isPublicPath(`/hooks/in/${tok}/x`), false);
  assert.equal(inbound.emailOf(' Lead@Example.COM '), 'lead@example.com');
  assert.equal(inbound.emailOf('nope'), '');
  assert.equal(inbound.emailOf({ $ne: 1 }), '');
  assert.equal(inbound.digitsOf('(859) 555-0100'), '8595550100');
  assert.equal(inbound.digitsOf({}), '');
  assert.equal(inbound.MAX_BODY, 65536);
});
