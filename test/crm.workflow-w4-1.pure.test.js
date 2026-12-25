// test/crm.workflow-w4-1.pure.test.js - no database. GHL parity W4.1 (workflow triggers, filters and actions): the cron scheduler, the
// reply / appointment / form filters, the tracking-script triggers, the Shopify signature and order shape, the unsubscribe channels
// and the membership welcome template. Invented data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import vm from 'node:vm';
const wf = await import('../src/crm/workflows.js');
const T = await import('../src/crm/workflow-tools.js');
const cron = await import('../src/crm/workflow-cron.js');
const F = await import('../src/crm/workflow-filters.js');
const ext = await import('../src/crm/ext-tracking.js');
const shop = await import('../src/crm/shopify.js');
const unsub = await import('../src/crm/unsub-links.js');
const welcome = await import('../src/memberships/welcome.js');
const w41 = await import('../src/crm/workflow-w41.js');

const NY = 'America/New_York';
const at = (iso) => new Date(iso).getTime();

// ---------- D-A3-046 cron, skip weekends, stop on ----------
test('cron: five fields, ranges, steps, lists and names parse; bad or unbounded input is refused', () => {
  const c = cron.parseCron('0 9 * * mon-fri');
  assert.deepEqual(c.hours, [9]); assert.deepEqual(c.minutes, [0]);
  assert.deepEqual([...c.dow].sort(), [1, 2, 3, 4, 5]);
  assert.deepEqual(cron.parseCron('*/30 8-10 * * *').times, [480, 510, 540, 570, 600, 630]);
  assert.deepEqual([...cron.parseCron('0 9 * * 7').dow], [0], '7 is Sunday');
  assert.deepEqual([...cron.parseCron('0 9 1,15 jan,jul *').months].sort((a, b) => a - b), [1, 7]);
  for (const bad of ['', '0 9 * *', '0 9 * * * *', '60 9 * * *', '0 24 * * *', '0 9 32 * *', '0 9 * 13 *', '0 9 * * 8', '5-1 9 * * *', '*/0 9 * * *', 'a b c d e', '0 9 * * mon-', '0,,5 9 * * *']) {
    assert.throws(() => cron.parseCron(bad), /Cron/, `refused: ${bad}`);
  }
  assert.throws(() => cron.parseCron(`0 9 * * * ${'x'.repeat(100)}`), /at most 80/);
  assert.throws(() => cron.parseCron(`${Array.from({ length: 30 }, (_, i) => i).join(',')} 9 * * *`), /15 minutes apart|at most 80/);
  assert.throws(() => cron.parseCron('0,5 9 * * *'), /15 minutes apart/, 'the 15-minute floor holds for cron');
  assert.throws(() => cron.parseCron('* * * * *'), /15 minutes apart/);
});
test('cron: the next fire is in the workspace zone, strictly after, and stays bounded', () => {
  // Tue 2026-11-03 10:00 EST (15:00Z): next 09:00 on weekdays is Wed 2026-11-04 09:00 EST = 14:00Z
  assert.equal(cron.nextCron('0 9 * * mon-fri', at('2026-11-03T15:00:00Z'), NY), at('2026-11-04T14:00:00Z'));
  // Fri after 09:00 skips the weekend
  assert.equal(cron.nextCron('0 9 * * mon-fri', at('2026-11-06T15:00:00Z'), NY), at('2026-11-09T14:00:00Z'));
  // day-of-month OR day-of-week when both are restricted (classic cron): the 1st or any Monday
  assert.equal(cron.nextCron('0 9 1 * mon', at('2026-11-03T15:00:00Z'), NY), at('2026-11-09T14:00:00Z'));
  // an exact time is "after", never "at"
  assert.equal(cron.nextCron('0 9 * * *', at('2026-11-04T14:00:00Z'), NY), at('2026-11-05T14:00:00Z'));
  // Feb 29 is found within the bound; a date that never exists throws instead of looping
  assert.ok(cron.nextCron('0 9 29 2 *', at('2026-03-01T00:00:00Z'), NY) > at('2028-02-01T00:00:00Z'));
  assert.throws(() => cron.nextCron('0 9 31 2 *', at('2026-03-01T00:00:00Z'), NY), /no matching time/);
});
test('scheduler: skip weekends moves a Saturday or Sunday fire to Monday; stop on ends the schedule after that day', () => {
  const sat = at('2026-11-07T14:00:00Z'); // Sat 09:00 EST
  assert.equal(cron.skipWeekend(sat, NY), at('2026-11-09T14:00:00Z'));
  assert.equal(cron.skipWeekend(at('2026-11-08T14:00:00Z'), NY), at('2026-11-09T14:00:00Z'));
  assert.equal(cron.skipWeekend(at('2026-11-06T14:00:00Z'), NY), at('2026-11-06T14:00:00Z'), 'a weekday is untouched');
  const daily = { frequency: 'daily', at_time: '09:00', skip_weekends: '1' };
  assert.equal(T.nextFire(daily, at('2026-11-06T15:00:00Z'), NY), at('2026-11-09T14:00:00Z'), 'Friday evening -> Monday morning');
  assert.equal(T.nextFire({ frequency: 'daily', at_time: '09:00', stop_on: '2026-11-05' }, at('2026-11-04T15:00:00Z'), NY), at('2026-11-05T14:00:00Z'), 'the stop-on day itself still fires');
  assert.equal(T.nextFire({ frequency: 'daily', at_time: '09:00', stop_on: '2026-11-05' }, at('2026-11-05T15:00:00Z'), NY), null, 'past it, the schedule ends');
  assert.equal(T.nextFire({ frequency: 'cron', cron: '0 9 * * *', stop_on: '2026-11-05' }, at('2026-11-05T15:00:00Z'), NY), null);
});
test('scheduler: the saved shape carries cron, skip weekends, stop on and stop after, and refuses bad ones', () => {
  assert.deepEqual(T.normalizeSchedule({ frequency: 'cron', cron: ' 0  9 * * 1-5 ', skip_weekends: 'on', stop_on: '2027-01-31', stop_after: '10' }),
    { frequency: 'cron', cron: '0 9 * * 1-5', skip_weekends: '1', stop_on: '2027-01-31', stop_after: '10' });
  assert.deepEqual(T.normalizeSchedule({ frequency: 'daily' }), { frequency: 'daily', at_time: '09:00' }, 'nothing new is added when unused');
  assert.throws(() => T.normalizeSchedule({ frequency: 'cron', cron: '* * * * *' }), /15 minutes/);
  assert.throws(() => T.normalizeSchedule({ frequency: 'daily', stop_on: '2027-02-30' }), /date/);
  assert.throws(() => T.normalizeSchedule({ frequency: 'daily', stop_after: '0' }), /whole number/);
  const d = wf.validateDefinition({ trigger: { type: 'scheduler', filters: { frequency: 'cron', cron: '0 9 * * 1-5', skip_weekends: '1', stop_after: '3' } }, steps: [] });
  assert.equal(d.trigger.filters.cron, '0 9 * * 1-5'); assert.equal(d.trigger.filters.skip_weekends, '1'); assert.equal(d.trigger.filters.stop_after, '3');
  assert.throws(() => wf.validateDefinition({ trigger: { type: 'scheduler', filters: { frequency: 'cron', cron: 'nonsense' } }, steps: [] }), /Cron/);
});

// ---------- D-A3-039 / 038 reply filters ----------
test('customer replied: contains (any of a|b) and exact phrase filters read the reply text', () => {
  const p = { channel: 'sms', body: 'Yes please, STOP by tomorrow' };
  assert.equal(wf.matches({ body_contains: 'stop' }, p), true);
  assert.equal(wf.matches({ body_contains: 'cancel|stop' }, p), true);
  assert.equal(wf.matches({ body_contains: 'cancel|refund' }, p), false);
  assert.equal(wf.matches({ body_is: 'yes' }, { body: ' YES ' }), true, 'exact is trimmed and case-folded');
  assert.equal(wf.matches({ body_is: 'yes|y' }, { body: 'y' }), true);
  assert.equal(wf.matches({ body_is: 'yes' }, { body: 'yes please' }), false, 'exact means the whole reply');
  assert.equal(wf.matches({ body_contains: 'x' }, {}), false);
  assert.equal(wf.matches({ channel: 'sms', body_contains: 'stop' }, p), true);
  assert.equal(wf.matches({ channel: 'email', body_contains: 'stop' }, p), false);
  assert.equal(wf.matches({ url_contains: 'ROOF' }, { url: 'https://x.test/roof' }), true, 'a plain contains filter behaves as before');
});
test('inbound email filters: subject contains, has attachment and new conversation', () => {
  const p = { channel: 'email', subject: 'Roof leak at 12 Elm', has_attachment: 1, new_conversation: 0 };
  assert.equal(wf.matches({ subject_contains: 'leak' }, p), true);
  assert.equal(wf.matches({ subject_contains: 'invoice' }, p), false);
  assert.equal(wf.matches({ has_attachment: 'yes' }, p), true);
  assert.equal(wf.matches({ has_attachment: '0' }, p), false);
  assert.equal(wf.matches({ new_conversation: 'yes' }, p), false);
  assert.equal(wf.matches({ new_conversation: 'no' }, p), true);
  assert.equal(wf.matches({ new_conversation: 'maybe' }, p), true, 'a value that is neither yes nor no is ignored');
  for (const k of ['body_contains', 'body_is', 'subject_contains', 'has_attachment', 'new_conversation']) assert.ok(wf.TRIGGER_FILTERS.customer_replied.includes(k), k);
});

// ---------- D-A3-037 user replied, GHL-430 task reminder, GHL-496 shopify in the catalogue ----------
test('catalogue: User Replied, Task Reminder and Shopify Order Placed are live, with their filters', () => {
  const t = new Map(wf.catalogue().triggers.map((x) => [x.key, x]));
  for (const k of ['user_replied', 'task_reminder', 'shopify_order_placed']) assert.equal(t.get(k)?.status, 'live', k);
  assert.deepEqual(wf.TRIGGER_FILTERS.user_replied.slice(0, 3), ['channel', 'user_id', 'body_contains']);
  assert.ok(wf.TRIGGER_FILTERS.shopify_order_placed.includes('total_cents_min'));
  const def = wf.validateDefinition({ trigger: { type: 'user_replied', filters: { channel: 'sms', user_id: '4', bogus: 'x' } }, steps: [] });
  assert.deepEqual(def.trigger.filters, { channel: 'sms', user_id: '4' });
  assert.equal(wf.matches({ total_cents_min: '5000' }, { total_cents: 7500 }), true);
  assert.equal(wf.matches({ total_cents_min: '5000' }, { total_cents: 2500 }), false);
  assert.equal(wf.matches({ items_contains: 'shingle|metal' }, { items: 'Metal roof panel | Screws' }), true);
});

// ---------- D-A3-041 / 042 / 043 / 044 filters ----------
test('appointment filters: database filters are listed, skipped by matches, and modified-by reads the actor', () => {
  for (const k of ['modified_by', 'event_type', 'scenario']) assert.ok(wf.TRIGGER_FILTERS.appointment_status.includes(k), k);
  for (const k of ['event_type', 'scenario']) assert.ok(wf.TRIGGER_FILTERS.appointment_booked.includes(k), k);
  assert.equal(wf.matches({ calendar_id: '3', event_type: 'service', has_tag: 'vip' }, { calendar_id: 3 }), true, 'matches() leaves database filters to dispatch');
  assert.equal(F.modifiedByOk('user', 'user:7'), true);
  assert.equal(F.modifiedByOk('user', 'system'), false);
  assert.equal(F.modifiedByOk('user:7', 'user:7'), true);
  assert.equal(F.modifiedByOk('user:8', 'user:7'), false);
  assert.equal(F.modifiedByOk('api|hook', 'key:3'), true);
  assert.equal(F.modifiedByOk('hook', 'hook:9'), true);
  assert.equal(F.modifiedByOk('system', 'system'), true);
  assert.equal(F.modifiedByOk('system', ''), true, 'no recorded actor reads as system');
});
test('appointment scenarios: new, rebooked, rescheduled, cancelled, recurring', () => {
  assert.deepEqual([...F.scenariosOf({ type: 'appointment_booked', rebooked: false })], ['new']);
  assert.deepEqual([...F.scenariosOf({ type: 'appointment_booked', rebooked: true })], ['rebooked']);
  assert.deepEqual([...F.scenariosOf({ type: 'appointment_status', status: 'cancelled' })], ['cancelled']);
  assert.deepEqual([...F.scenariosOf({ type: 'appointment_status', status: 'rescheduled', recurring: true })].sort(), ['recurring', 'rescheduled']);
  assert.deepEqual([...F.scenariosOf({ type: 'appointment_status', status: 'noshow' })], ['noshow']);
});
test('filter: contact already in workflow X, and tags, are offered on every contact trigger but not the scheduler', () => {
  for (const k of ['email_events', 'call_details']) {
    for (const f of ['in_workflow', 'not_in_workflow', 'has_tag', 'not_has_tag']) assert.ok(wf.TRIGGER_FILTERS[k]?.includes(f), `${k} ${f}`);
  }
  for (const k of ['contact_created', 'form_submitted', 'task_due', 'manual']) { // the other triggers keep their listed filters but accept these too
    const d = wf.validateDefinition({ trigger: { type: k, filters: { in_workflow: '5', has_tag: 'vip' } }, steps: [] });
    assert.equal(d.trigger.filters.in_workflow, '5', k); assert.equal(d.trigger.filters.has_tag, 'vip', k);
  }
  assert.equal(wf.validateDefinition({ trigger: { type: 'scheduler', filters: { frequency: 'daily', in_workflow: '5' } }, steps: [] }).trigger.filters.in_workflow, undefined);
  assert.ok(!wf.TRIGGER_FILTERS.scheduler.includes('in_workflow'));
  const d = wf.validateDefinition({ trigger: { type: 'email_events', filters: { event: 'opened', in_workflow: '12|13', not_has_tag: 'do-not-contact' } }, steps: [] });
  assert.equal(d.trigger.filters.in_workflow, '12|13');
  assert.equal(d.trigger.filters.not_has_tag, 'do-not-contact');
});
test('form, survey and quiz filters: terms accepted', () => {
  const fields = [{ key: 'name', type: 'text', label: 'Name' }, { key: 'tos', type: 'checkbox', label: 'I agree to the terms and conditions' }];
  assert.equal(F.termsFlag(fields, { tos: true }), '1');
  assert.equal(F.termsFlag(fields, { tos: false }), '0');
  assert.equal(F.termsFlag(fields, {}), '0');
  assert.equal(F.termsFlag([{ key: 'name', type: 'text', label: 'Name' }], {}), '', 'a form with no such question has no flag');
  assert.equal(wf.matches({ terms_accepted: 'yes' }, { terms_accepted: '1' }), true);
  assert.equal(wf.matches({ terms_accepted: 'yes' }, { terms_accepted: '0' }), false);
  assert.equal(wf.matches({ terms_accepted: 'no' }, { terms_accepted: '0' }), true);
  assert.equal(wf.matches({ terms_accepted: 'yes' }, { terms_accepted: '' }), false);
  for (const k of ['form_submitted', 'survey_submitted', 'quiz_submitted']) assert.ok(wf.TRIGGER_FILTERS[k].includes('terms_accepted'), k);
  assert.equal(wf.matches({ form_id: '3|4|9' }, { form_id: 4 }), true, 'several forms in one trigger (a | list)');
});

// ---------- GHL-447 / 451 / 456 tracking script ----------
test('tracking script: names a browser, reports video progress and named events; hits become ingest triggers', () => {
  const js = ext.trackingScript('a'.repeat(32), 'https://app.example.test');
  assert.doesNotThrow(() => new vm.Script(js), 'the script is valid JavaScript');
  assert.match(js, /rh_v/); assert.match(js, /rankhub\.track/); assert.match(js, /timeupdate/); assert.match(js, /kind:"video"/);
  assert.ok(!/password/i.test(js) || /t==="password"/.test(js), 'it still skips password fields');
  assert.ok(ext.VID_RE.test('0123456789abcdef01234567')); assert.ok(!ext.VID_RE.test('short')); assert.ok(!ext.VID_RE.test('has space 0123456789ab'));
  const pv = ext.hitTrigger('pageview', { page: 'https://a.example/x?utm_source=fb&utm_campaign=roof', ref: 'https://g.example/' }, 'https://a.example/x');
  assert.equal(pv[0], 'funnel_website_pageview'); assert.equal(pv[1].utm_source, 'fb'); assert.equal(pv[1].utm_campaign, 'roof');
  assert.equal(ext.hitTrigger('pageview', { page: 'x' }, ''), null, 'no usable address, no trigger');
  assert.equal(ext.hitTrigger('video', { video: 'intro', title: 'T', percent: 50 }, 'https://a.example/x')[0], 'video_tracking');
  assert.equal(ext.hitTrigger('event', { name: 'quote_click', value: '5' }, 'https://a.example/x')[0], 'external_tracking_event');
  assert.equal(ext.hitTrigger('form', {}, ''), null);
});

// ---------- GHL-496 Shopify ----------
test('shopify: the HMAC check is timing-safe and strict; the order shape is plain text and whole cents', () => {
  const secret = 'shpss_example_secret'; const raw = Buffer.from(JSON.stringify({ id: 1 }));
  const good = crypto.createHmac('sha256', secret).update(raw).digest('base64');
  assert.equal(shop.signatureOk(secret, raw, good), true);
  assert.equal(shop.signatureOk(secret, raw, good.slice(0, -2) + 'AA'), false);
  assert.equal(shop.signatureOk(secret, raw, ''), false);
  assert.equal(shop.signatureOk(secret, raw, undefined), false);
  assert.equal(shop.signatureOk('', raw, good), false);
  assert.equal(shop.signatureOk(secret, Buffer.from('{"id":2}'), good), false, 'a changed body fails');
  assert.equal(shop.signatureOk(secret, raw, good.toLowerCase() === good ? good + 'x' : good.slice(1)), false, 'a different length is refused, not thrown');
  assert.equal(shop.centsOf('123.45'), 12345); assert.equal(shop.centsOf('10'), 1000); assert.equal(shop.centsOf('0.5'), 50); assert.equal(shop.centsOf('1e5'), null); assert.equal(shop.centsOf('-4'), null); assert.equal(shop.centsOf('19.99'), 1999);
  const o = shop.orderPayload({ id: 99, name: '#1001', total_price: '149.50', currency: 'USD', email: 'Buyer@Example.com', customer: { first_name: 'Ann', last_name: 'Lee' }, line_items: [{ title: 'Gutter guard' }, { title: 'Ladder' }] }, 'my-store.myshopify.com');
  assert.equal(o.order_id, '99'); assert.equal(o.total_cents, 14950); assert.equal(o.email, 'buyer@example.com'); assert.equal(o.items, 'Gutter guard | Ladder'); assert.equal(o.customer_name, 'Ann Lee'); assert.equal(o.shop, 'my-store.myshopify.com');
  assert.equal(shop.orderPayload({ nope: 1 }, 'x'), null);
  assert.ok(shop.SHOP_RE.test('my-store.myshopify.com')); assert.ok(!shop.SHOP_RE.test('evil.com')); assert.ok(!shop.SHOP_RE.test('x.myshopify.com.evil.com'));
});

// ---------- D-A3-047 unsubscribe channels ----------
test('unsubscribe links: one channel, or all of them', () => {
  assert.deepEqual(unsub.channelsOf('sms'), ['sms']);
  assert.deepEqual(unsub.channelsOf('all').sort(), ['email', 'facebook', 'gmb', 'sms', 'whatsapp']);
  assert.deepEqual(unsub.channelsOf('fax'), []);
  assert.deepEqual(unsub.UNSUB_CHANNELS, ['sms', 'email', 'whatsapp', 'gmb', 'facebook', 'all']);
});

// ---------- D-A3-071 welcome email ----------
test('membership welcome: fills the sign-in link, never carries a password, link life is capped at seven days', () => {
  const vars = { name: 'Ann', portal_name: 'Roof Club', login_link: 'https://app.example.test/share/member/' + 'a'.repeat(32), expires: '2026-11-14' };
  const body = welcome.renderWelcome(welcome.DEFAULT_BODY, vars);
  assert.match(body, /Hi Ann/); assert.ok(body.includes(vars.login_link)); assert.match(body, /2026-11-14/);
  assert.ok(!/\{\{/.test(body), 'no token is left unfilled');
  assert.match(welcome.DEFAULT_BODY, /no password/i);
  assert.ok(!/\{\{\s*password/i.test(welcome.DEFAULT_BODY) && !/\{\{\s*password/i.test(welcome.DEFAULT_SUBJECT));
  assert.equal(welcome.renderWelcome('{{password}} {{name}}', vars), ' Ann', 'an unknown token (a password) is removed, never invented');
  assert.equal(welcome.renderWelcome('Welcome to {{ portal_name }}', vars), 'Welcome to Roof Club');
  assert.equal(welcome.welcomeDays(30), 7); assert.equal(welcome.welcomeDays(3), 3); assert.equal(welcome.welcomeDays(0), 7); assert.equal(welcome.welcomeDays(undefined), 7);
});

// ---------- D-A3-063 / 064 company and record actions ----------
test('company and custom-record actions are registered, validated and need no contact to start', () => {
  const a = new Map(wf.catalogue().actions.map((x) => [x.key, x]));
  for (const k of ['record_add_task', 'record_send_email', 'associate_contact_company']) assert.equal(a.get(k)?.status, 'live', k);
  assert.equal(a.get('record_send_email').category, 'Communication', 'it is held by the workflow time window like every message');
  assert.ok(w41.W41_STEP_TYPES.has('record_add_task'));
  const def = wf.validateDefinition({ trigger: { type: 'company_created', filters: {} }, steps: [
    { id: 'a', type: 'record_add_task', config: { title: 'Call {{company.name}}', due_in_days: '2', junk: 'x' } },
    { id: 'b', type: 'record_send_email', config: { subject: 'Hello', body: 'Hi' } },
    { id: 'c', type: 'associate_contact_company', config: { mode: 'add', company: 'run' } },
    { id: 'd', type: 'associate_record', config: { mode: 'remove', record_type: 'job', find: 'trigger', with: 'company' } }] });
  assert.equal(def.steps.length, 4); assert.equal(def.steps[0].config.junk, undefined);
  const missing = wf.stepConfigErrors({ steps: [{ id: 'a', type: 'record_add_task', config: {} }, { id: 'b', type: 'record_send_email', config: { subject: 'x' } }] });
  assert.ok(missing.length >= 2, JSON.stringify(missing));
});
