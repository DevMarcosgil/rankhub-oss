// test/crm.workflow-w2.pure.test.js - no database. Wave 2 lane 9 pieces that are pure: the trigger filters, the inbound payload
// checks, the phone check, folder rights, the usage summary, the marketing request bodies, the custom code sandbox and the
// definition rules (time window, scheduler, split).
import { test } from 'node:test';
import assert from 'node:assert/strict';
const wf = await import('../src/crm/workflows.js');
const ing = await import('../src/crm/workflow-ingest.js');
const { phoneIssue } = await import('../src/crm/phone-check.js');
const { folderRights } = await import('../src/crm/workflow-folders.js');
const { summarizeUsage } = await import('../src/crm/workflow-usage.js');
const mk = await import('../src/integrations/marketing.js');
const code = await import('../src/crm/workflow-code.js');
const admin = await import('../src/crm/workflow-admin.js');
const steps = await import('../src/crm/workflow-steps.js');

test('trigger filters: min / max / contains and the score crossing', () => {
  assert.equal(wf.matches({ percent_min: '50' }, { percent: 75 }), true);
  assert.equal(wf.matches({ percent_min: '50' }, { percent: 25 }), false);
  assert.equal(wf.matches({ percent_min: '50' }, {}), false, 'no value never passes an at-least filter');
  assert.equal(wf.matches({ rating_min: '4' }, { rating: 5 }), true);
  assert.equal(wf.matches({ url_contains: 'ROOF' }, { url: 'https://x.test/roof-repair' }), true);
  assert.equal(wf.matches({ url_contains: 'gutter' }, { url: 'https://x.test/roof-repair' }), false);
  // crossing: fires on the step over the line, not on every point after it
  assert.equal(wf.matches({ score_min: '10' }, { score: 12, previous: 8 }), true);
  assert.equal(wf.matches({ score_min: '10' }, { score: 14, previous: 12 }), false);
  assert.equal(wf.matches({ score_max: '0' }, { score: -1, previous: 3 }), true);
  assert.equal(wf.matches({ event: 'bounced' }, { event: 'opened' }), false);
});

test('inbound payloads: a bad shape is refused before anything is stored', () => {
  assert.deepEqual(ing.normalizeIngest('video_tracking', { video_id: 'v1', percent: 50, url: 'https://a.test/v' }).percent, 50);
  assert.throws(() => ing.normalizeIngest('video_tracking', { video_id: 'v1', percent: 150 }), /0 to 100/);
  assert.throws(() => ing.normalizeIngest('video_tracking', { video_id: 'bad id!', percent: 5 }), /video_id/);
  assert.throws(() => ing.normalizeIngest('funnel_website_pageview', { url: 'javascript:alert(1)' }), /http/);
  assert.throws(() => ing.normalizeIngest('funnel_website_pageview', {}), /required/);
  assert.throws(() => ing.normalizeIngest('email_events', { event: 'exploded' }), /event is one of/);
  assert.equal(ing.normalizeIngest('email_events', { event: 'bounced' }).event, 'bounced');
  assert.throws(() => ing.normalizeIngest('call_details', { direction: 'sideways' }), /inbound or outbound/);
  assert.throws(() => ing.normalizeIngest('nonsense', {}), /Unknown trigger/);
  const lead = ing.normalizeIngest('facebook_lead_form_submitted', { form_id: '1', fields: { full_name: 'Ann', nested: { a: 1 } } });
  assert.deepEqual(lead.fields, { full_name: 'Ann' }, 'only flat fields are kept');
  assert.equal(ing.normalizeIngest('custom_trigger', { trigger_key: 'roof_inspected' }).trigger_key, 'roof_inspected');
  assert.ok(ing.isIngest('rental_booking') && !ing.isIngest('inbound_webhook') && !ing.isIngest('__proto__'));
});

test('phone check: format rules only', () => {
  assert.equal(phoneIssue('(859) 555-0142'), 'reserved_fictional');
  assert.equal(phoneIssue('859-555-0242'), '');
  assert.equal(phoneIssue('+1 859 555 0242'), '');
  assert.equal(phoneIssue('123-456-7890'), 'invalid_area_code');
  assert.equal(phoneIssue('859-123-4567'), 'invalid_exchange');
  assert.equal(phoneIssue('859-5'), 'too_short');
  assert.equal(phoneIssue('8595550242999'), 'too_long');
  assert.equal(phoneIssue('+44 20 7946 0958'), '');
  assert.equal(phoneIssue('222-222-2222'), 'repeated_digits');
  assert.equal(phoneIssue(''), 'empty');
});

test('folder rights: owners and system calls always, members by their grant, others none', () => {
  const open = { restricted: 0 }; const shut = { restricted: 1 };
  assert.deepEqual(folderRights(open, null, { userId: 5, role: 'member' }), { view: true, edit: true });
  assert.deepEqual(folderRights(shut, null, { userId: 5, role: 'admin' }), { view: false, edit: false }, 'an admin is not an owner');
  assert.deepEqual(folderRights(shut, { can_edit: 0 }, { userId: 5, role: 'member' }), { view: true, edit: false });
  assert.deepEqual(folderRights(shut, { can_edit: 1 }, { userId: 5, role: 'member' }), { view: true, edit: true });
  assert.deepEqual(folderRights(shut, null, { userId: 1, role: 'owner' }), { view: true, edit: true });
  assert.deepEqual(folderRights(shut, null, { userId: null }), { view: true, edit: true });
});

test('usage: counts only, until the owner types a rate; bundles add overage', () => {
  const usage = [{ action_key: 'webhook_custom_webhook', n: 7 }, { action_key: 'google_sheets', n: 3 }];
  const bare = summarizeUsage(usage, null, null);
  assert.equal(bare.total, 10); assert.equal(bare.rate_cents, null); assert.equal(bare.charge_cents, null); assert.equal(bare.bundle, null);
  const rated = summarizeUsage(usage, { per_execution_cents: 2, markup_pct: 50 }, null);
  assert.equal(rated.rate_cents, 3); assert.equal(rated.charge_cents, 30);
  const bundled = summarizeUsage(usage, null, { name: 'Small', included_executions: 8, monthly_cents: 1000, overage_cents: 5 });
  assert.equal(bundled.bundle.overage, 2); assert.equal(bundled.bundle.total_cents, 1010); assert.equal(bundled.bundle.remaining, 0);
  assert.equal(summarizeUsage([], { per_execution_cents: 0, markup_pct: 0 }, null).charge_cents, 0, 'a typed zero rate is a rate');
});

test('marketing bodies: hashed identifiers, no plain email or phone leaves', () => {
  const c = { id: 9, email: ' Ann@Example.com ', phone: '(859) 555-0242' };
  const body = mk.capiBody({ eventName: 'Lead', contact: c, eventId: 'e1', nowSec: 1700000000 });
  const u = body.data[0].user_data;
  assert.equal(u.em[0], mk.sha256('ann@example.com'));
  assert.equal(u.ph[0], mk.sha256('18595550242'));
  assert.ok(!JSON.stringify(body).includes('Example.com') && !JSON.stringify(body).includes('555-0242'));
  assert.throws(() => mk.capiBody({ eventName: 'Lead', contact: { id: 1 } }), /nothing to send/);
  assert.throws(() => mk.audienceBody({ id: 1 }), /cannot join/);
  assert.equal(mk.audienceBody(c).payload.data[0].length, 2);
  assert.throws(() => mk.adsBody({ gclid: 'short', conversionAction: 'x' }), /click id/);
  assert.equal(mk.adsBody({ gclid: 'Cj0KCQjw1234567890', valueCents: 12500, conversionAction: 'a/b' }).conversions[0].conversionValue, 125);
  assert.equal(mk.ga4Body({ contactId: 4, eventName: 'bad name!', params: { v: 'x' } }).events[0].name, 'workflow_event');
});

test('marketing senders: nothing is called without credentials, and the fake http sees the request when there are', async () => {
  const calls = [];
  const http = async (url, init) => { calls.push({ url, init }); return { ok: true, status: 200, json: async () => ({ events_received: 1 }) }; };
  await assert.rejects(() => mk.sendGa4({}, { http, c: null }), /not connected/);
  await assert.rejects(() => mk.sendMetaCapi({}, { http, c: null }), /not connected/);
  assert.equal(calls.length, 0);
  const r = await mk.sendMetaCapi({ data: [] }, { http, c: { pixelId: '123', token: 'T' } });
  assert.equal(r.received, 1);
  assert.match(calls[0].url, /\/123\/events$/);
  await assert.rejects(() => mk.changeMetaAudience('bad id', 'add', {}, { http, c: { token: 'T' } }), /audience id/);
});

test('custom code: runs in a sandbox with no process, no require, a time limit, and returns data only', async () => {
  const ok = await code.runUserCode({ code: 'return { total: Number(inputs.a) * 2, who: contact.name };', inputs: { a: '21' }, contact: { name: 'Ann' } });
  assert.deepEqual(ok, { ok: true, value: { total: 42, who: 'Ann' } });
  const probe = await code.runUserCode({ code: 'return typeof process + typeof require + typeof fetch + typeof globalThis.constructor', inputs: {} });
  assert.equal(probe.value.startsWith('undefinedundefinedundefined'), true, probe.value);
  const esc = await code.runUserCode({ code: 'return inputs.constructor.constructor("return process")().pid', inputs: { a: 1 } });
  assert.equal(esc.ok, false, 'no way out through a constructor');
  const loop = await code.runUserCode({ code: 'while (true) {}', inputs: {} }, { timeoutMs: 300 });
  assert.equal(loop.ok, false); assert.match(loop.error, /timed out|too long/);
  assert.equal((await code.runUserCode({ code: '', inputs: {} })).ok, false);
  assert.equal((await code.runUserCode({ code: 'x'.repeat(5000), inputs: {} })).ok, false);
  assert.deepEqual(code.parseInputs('a=1\nbad line\n b = two words \n9x=no'), { a: '1', b: 'two words' });
});

test('definitions: time window and scheduler are normalized, split keeps two exits, formatters need a variable name', () => {
  const base = { trigger: { type: 'manual', filters: {} }, steps: [{ id: 'a', type: 'add_note', config: { body: 'x' } }] };
  const w = wf.validateDefinition({ ...base, settings: { time_window: { days: ['mon', 'fri'], start: '08:00', end: '12:00' } } });
  assert.deepEqual(w.settings.time_window, { days: [1, 5], start: '08:00', end: '12:00' });
  assert.throws(() => wf.validateDefinition({ ...base, settings: { time_window: { days: [], start: '08:00', end: '12:00' } } }), /at least one day/);
  assert.equal(wf.validateDefinition(base).settings, undefined, 'no window means no settings key');
  const sch = wf.validateDefinition({ trigger: { type: 'scheduler', filters: { frequency: 'weekly', weekday: 'wed' } }, steps: [] });
  assert.deepEqual(sch.trigger.filters, { frequency: 'weekly', at_time: '09:00', weekday: '3' });
  assert.equal(wf.validateDefinition({ trigger: { type: 'scheduler' }, steps: [] }).trigger.filters.frequency, 'daily');
  assert.throws(() => wf.validateDefinition({ trigger: { type: 'scheduler', filters: { frequency: 'monthly', day_of_month: '31' } }, steps: [] }), /1 to 28/);
  const split = wf.validateDefinition({ trigger: { type: 'manual' }, steps: [{ id: 'a', type: 'split_a_b', config: { percent_a: '30', then: 'b', else: 'c' } }, { id: 'b', type: 'add_note', config: { body: '1' } }, { id: 'c', type: 'add_note', config: { body: '2' } }] });
  assert.equal(split.steps[0].config.then, 'b');
  assert.throws(() => wf.validateDefinition({ trigger: { type: 'manual' }, steps: [{ id: 'a', type: 'split_a_b', config: { then: 'ghost' } }] }), /missing step ghost/);
  const errs = wf.stepConfigErrors({ steps: [{ id: 'a', type: 'text_formatter', config: { op: 'trim', input: 'x', out: 'Bad Name' } }, { id: 'b', type: 'math_operation', config: { op: 'add', a: '1', b: '2' } }, { id: 'c', type: 'split_a_b', config: { percent_a: '150' } }] });
  assert.ok(errs.some((e) => /variable name/.test(e)), errs.join('|'));
  assert.ok(errs.some((e) => /Step 2 .*Save result/.test(e)), 'a formatter with no output name cannot publish');
  assert.ok(errs.some((e) => /0 to 100/.test(e)));
});

test('every new step type has settings, an executor case, and a live catalogue entry', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/crm/workflows.js', import.meta.url), 'utf8');
  const cases = new Set([...src.matchAll(/case '([a-z_0-9]+)'/g)].map((m) => m[1]));
  const byKey = new Map(wf.catalogue().actions.map((a) => [a.key, a]));
  for (const k of steps.EXTRA_TYPES) {
    assert.ok(cases.has(k), `${k} has a case`);
    assert.ok(wf.STEP_FIELDS[k], `${k} has settings`);
    const a = byKey.get(k);
    assert.ok(a, `${k} is in the catalogue`);
    // A step with a flag stays blocked until that flag is on (verify_email, generate_audit_report).
    if (!a.flag) assert.equal(a.status, 'live', `${k} is live`);
  }
  assert.ok(admin.BULK_OPS.includes('trash') && steps.PREMIUM.has('webhook_custom_webhook'));
});

test('snapshots: ids that belong to one project are cleared from the copy', () => {
  const def = { trigger: { type: 'form_submitted', filters: { form_id: '12' } }, steps: [
    { id: 'a', type: 'add_task', config: { title: 'Call', assignee_id: '4' } }, { id: 'b', type: 'create_update_opportunity', config: { stage_id: '9', title: 'Deal' } },
    { id: 'c', type: 'add_to_workflow', config: { workflow_id: '3' } }, { id: 'd', type: 'add_note', config: { body: 'keep me' } }] };
  const { definition, cleared } = admin.portable(def);
  assert.equal(definition.trigger.filters.form_id, undefined);
  assert.equal(definition.steps[0].config.assignee_id, undefined); assert.equal(definition.steps[0].config.title, 'Call');
  assert.equal(definition.steps[1].config.stage_id, undefined); assert.equal(definition.steps[1].config.title, 'Deal');
  assert.equal(definition.steps[2].config.workflow_id, undefined);
  assert.equal(definition.steps[3].config.body, 'keep me');
  assert.equal(cleared, 4);
  assert.equal(def.steps[0].config.assignee_id, '4', 'the source is not changed');
});
