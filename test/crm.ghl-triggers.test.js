// test/crm.ghl-triggers.test.js — GHL parity lane 1 (2026-10-19): the workflow triggers that were "planned" and need no outside
// provider. Birthday Reminder (GHL-421), Custom Date Reminder (GHL-426), Stale Opportunities (GHL-466), Opportunity Changed
// (GHL-464), Contact DND (GHL-424), Service Booking (GHL-460). Documents & Contracts (GHL-487) is asserted in
// field.proposals.test.js beside the other proposal events. Every trigger: fires when it should, not twice, not across
// workspaces. No real customer data: every name below is invented.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { tick } = await import('../src/jobs.js');
const crm = await import('../src/crm/store.js');
const msg = await import('../src/crm/messaging.js');
const cal = await import('../src/crm/calendar.js');
const wf = await import('../src/crm/workflows.js');
const tt = await import('../src/crm/time-triggers.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = p.insertId;
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  const url = (tool) => `/crm/${tool}?format=json&project=${projectId}`;
  const act = (tool, payload) => b.post(url(tool), payload);
  const must = async (tool, payload) => { const r = await act(tool, payload); assert.equal(r.statusCode, 200, r.body); return r.json().result; };
  return { workspaceId, userId, projectId, scope: { workspaceId, projectId, userId }, act, must };
}
async function drain(rounds = 6) {
  for (let i = 0; i < rounds; i++) { const s = await tick({ budgetMs: 10000, limit: 50 }); if (!s.ran) break; }
}
async function save(a, name, definition) {
  const w = await a.must('workflows', { action: 'create-workflow', name });
  const r = await a.act('workflows', { action: 'save-json', workflow_id: w.id, revision: 1, definition: JSON.stringify(definition) });
  return { w, r };
}
async function build(a, name, trigger, filters = {}, { reentry = false } = {}) {
  const { w, r } = await save(a, name, { trigger: { type: trigger, filters }, steps: [{ id: 't', type: 'add_task', config: { title: name } }] });
  assert.equal(r.statusCode, 200, r.body);
  await a.must('workflows', { action: 'publish', workflow_id: w.id });
  if (reentry) await q('UPDATE crm_workflows SET allow_reentry=1 WHERE id=?', [w.id]);
  return w;
}
const contact = (a, name) => crm.createContactTx(a.scope, { name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@example.com` });
async function dateField(a, key, label = key) {
  const r = await q("INSERT INTO crm_custom_fields (workspace_id, project_id, object_type, field_key, label, field_type) VALUES (?,?,'contact',?,?,'date')", [a.workspaceId, a.projectId, key, label]);
  return r.insertId;
}
async function setDate(a, fieldId, contactId, value) {
  await q('INSERT INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE value_text=VALUES(value_text)', [fieldId, contactId, a.workspaceId, a.projectId, value]);
}
const runs = async (w) => Number((await one('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=?', [w.id])).n);
const events = (type) => q('SELECT * FROM crm_workflow_events WHERE event_type=? ORDER BY id', [type]);
const pl = (e) => (typeof e.payload === 'string' ? JSON.parse(e.payload) : e.payload);
const at = (iso) => ({ now: new Date(iso) });

test('all seven catalogued triggers are live and the canvas offers them with their filters', () => {
  const live = wf.builderCatalogue().triggers.map((t) => t.key);
  for (const k of ['birthday_reminder', 'custom_date_reminder', 'stale_opportunities', 'opportunity_changed', 'contact_dnd', 'service_booking', 'documents_contracts']) {
    assert.ok(live.includes(k), `${k} is offered`);
    assert.ok((wf.TRIGGER_FILTERS[k] || []).length, `${k} has config fields`);
  }
  assert.ok(live.includes('note_changed'), 'Note Changed is live since wave 2 lane 9: a note can be edited');
  assert.ok(tt.TIME_TRIGGERS.includes('birthday_reminder') && tt.TIME_TRIGGERS.includes('stale_opportunities'));
});

test('filters are normalised on save and mistakes are refused', async () => {
  const a = await tenant('owner-a@example.com');
  const bad = async (trigger) => (await save(a, `x${Math.random()}`, { trigger, steps: [] })).r.statusCode;
  assert.equal(await bad({ type: 'birthday_reminder', filters: { when: 'before' } }), 400, 'before needs a number of days');
  assert.equal(await bad({ type: 'birthday_reminder', filters: { when: 'someday' } }), 400);
  assert.equal(await bad({ type: 'birthday_reminder', filters: { when: 'before', offset_days: '-3' } }), 400);
  assert.equal(await bad({ type: 'custom_date_reminder', filters: { field: 'Bad Key!' } }), 400);
  assert.equal(await bad({ type: 'custom_date_reminder', filters: { field: 'renewal', repeat: 'weekly' } }), 400);
  const good = await save(a, 'ok', { trigger: { type: 'custom_date_reminder', filters: { field: 'custom.Renewal', when: 'before', offset_days: '14' } }, steps: [] });
  assert.equal(good.r.statusCode, 200);
  const raw = (await one('SELECT draft_definition AS d FROM crm_workflows WHERE id=?', [good.w.id])).d;
  const stored = typeof raw === 'string' ? JSON.parse(raw) : raw;
  assert.deepEqual(stored.trigger.filters, { field: 'renewal', when: 'before', offset_days: '14', repeat: 'once' });
  // A custom date with no field cannot be published: there is nothing to watch.
  const { w } = await save(a, 'nofield', { trigger: { type: 'custom_date_reminder', filters: {} }, steps: [{ id: 't', type: 'add_task', config: { title: 'x' } }] });
  assert.equal((await a.act('workflows', { action: 'publish', workflow_id: w.id })).statusCode, 400);
});

test('birthday_reminder: fires N days before, once per day, never for another offset or another workspace, and again next year', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  const fa = await dateField(a, 'birthday'); const fb = await dateField(b, 'birthday');
  const soon = await contact(a, 'Pat Soon'); const later = await contact(a, 'Lee Later'); const today = await contact(a, 'Sam Today'); const other = await contact(b, 'Ann Other');
  await setDate(a, fa, soon.id, '1990-10-26'); // 7 days after 2026-10-19
  await setDate(a, fa, later.id, '1990-10-27');
  await setDate(a, fa, today.id, '1985-10-19');
  await setDate(b, fb, other.id, '1990-10-26');
  const week = await build(a, 'Week before', 'birthday_reminder', { when: 'before', offset_days: '7' }, { reentry: true });
  const onDay = await build(a, 'On the day', 'birthday_reminder', {}, { reentry: true });
  const wsB = await build(b, 'B week before', 'birthday_reminder', { when: 'before', offset_days: '7' });
  const first = await tt.runTimeTriggers(at('2026-10-19T15:00:00Z'));
  assert.equal(first.emitted, 3, 'Pat (7 days), Sam (today) and the other workspace own contact');
  assert.equal((await tt.runTimeTriggers(at('2026-10-19T18:00:00Z'))).emitted, 0, 'same Eastern day: nothing twice');
  await drain();
  assert.equal(await runs(week), 1); assert.equal(await runs(onDay), 1); assert.equal(await runs(wsB), 1);
  const owner = async (w) => (await q('SELECT contact_id FROM crm_workflow_runs WHERE workflow_id=?', [w.id])).map((r) => Number(r.contact_id));
  assert.deepEqual(await owner(week), [Number(soon.id)]);
  assert.deepEqual(await owner(onDay), [Number(today.id)]);
  assert.deepEqual(await owner(wsB), [Number(other.id)], 'workspace B enrolls only its own contact');
  const ev = (await events('birthday_reminder')).map(pl).find((p) => p.contact_id === Number(today.id));
  assert.equal(ev.years, 41); assert.equal(ev.when, 'on');
  // The next day only Lee (birthday 27 October, 7 days out) is due; Pat and Sam are not raised again.
  assert.equal((await tt.runTimeTriggers(at('2026-10-20T15:00:00Z'))).emitted, 1);
  assert.equal((await events('birthday_reminder')).map(pl).filter((p) => p.date === '2026-10-27').map((p) => p.contact_id).join(), String(later.id));
  // A year later the same contact is due again; the key carries the date, so this is a new enrollment (re-entry on).
  await tt.runTimeTriggers(at('2027-10-19T15:00:00Z')); await drain();
  assert.equal(await runs(onDay), 2);
});

test('birthday_reminder: a 29 February birthday is remembered on 28 February in a year with no 29th; a bad date field name finds nothing', async () => {
  const a = await tenant('owner-a@example.com');
  const f = await dateField(a, 'dob');
  const leapling = await contact(a, 'Kim Leap');
  await setDate(a, f, leapling.id, '2000-02-29');
  const w = await build(a, 'Leap day', 'birthday_reminder', {}, { reentry: true });
  assert.equal((await tt.runTimeTriggers(at('2027-02-28T15:00:00Z'))).emitted, 1);
  await drain();
  assert.equal(await runs(w), 1);
  assert.equal((await tt.runTimeTriggers(at('2028-02-28T15:00:00Z'))).emitted, 0, 'in a leap year the day is 29 February');
  assert.equal((await tt.runTimeTriggers(at('2028-02-29T15:00:00Z'))).emitted, 1);
  const named = await build(a, 'Named elsewhere', 'birthday_reminder', { field: 'anniversary' });
  assert.equal((await tt.runTimeTriggers(at('2028-02-29T16:00:00Z'))).emitted, 0, 'same day; and anniversary holds no dates');
  assert.equal(await runs(named), 0);
});

test('custom_date_reminder: after / before offsets, once versus yearly, only the named field, archived and merged contacts skipped', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  const renewal = await dateField(a, 'renewal'); const other = await dateField(a, 'inspection'); const rb = await dateField(b, 'renewal');
  const due = await contact(a, 'Rae Due'); const old = await contact(a, 'Old Year'); const wrongField = await contact(a, 'Wes Wrong'); const merged = await contact(a, 'Mia Merged'); const bc = await contact(b, 'Bo Other');
  await setDate(a, renewal, due.id, '2026-10-17');     // 2 days before 2026-10-19
  await setDate(a, renewal, old.id, '2025-10-17');     // same day, a year ago
  await setDate(a, other, wrongField.id, '2026-10-17');
  await setDate(a, renewal, merged.id, '2026-10-17');
  await q('UPDATE crm_contacts SET merged_into_id=? WHERE id=?', [due.id, merged.id]);
  await setDate(b, rb, bc.id, '2026-10-17');
  const once = await build(a, 'Once after 2', 'custom_date_reminder', { field: 'renewal', when: 'after', offset_days: '2' });
  const yearly = await build(a, 'Yearly after 2', 'custom_date_reminder', { field: 'renewal', when: 'after', offset_days: '2', repeat: 'yearly' });
  const wsB = await build(b, 'B after 2', 'custom_date_reminder', { field: 'renewal', when: 'after', offset_days: '2' });
  const r1 = await tt.runTimeTriggers(at('2026-10-19T15:00:00Z'));
  assert.equal(r1.emitted, 4, 'once: Rae; yearly: Rae and Old Year; workspace B: Bo');
  assert.equal((await tt.runTimeTriggers(at('2026-10-19T20:00:00Z'))).emitted, 0);
  await drain();
  assert.equal(await runs(once), 1); assert.equal(await runs(yearly), 2); assert.equal(await runs(wsB), 1);
  const ids = async (w) => (await q('SELECT contact_id FROM crm_workflow_runs WHERE workflow_id=? ORDER BY contact_id', [w.id])).map((r) => Number(r.contact_id));
  assert.deepEqual(await ids(once), [Number(due.id)]);
  assert.deepEqual(await ids(wsB), [Number(bc.id)]);
  // A "before" workflow looks ahead: the same dates are 2 days ahead on 2026-10-15.
  const before = await build(a, 'Before 2', 'custom_date_reminder', { field: 'renewal', when: 'before', offset_days: '2' });
  await tt.runTimeTriggers(at('2026-10-15T15:00:00Z')); await drain();
  assert.equal(await runs(before), 1);
});

test('stale_opportunities: open deals idle for days fire once per idle stretch; activity resets it; filters and workspaces hold', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  const stageOf = async (t) => (await one('SELECT s.id, s.pipeline_id FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id WHERE p.project_id=? AND s.kind=? ORDER BY s.position LIMIT 1', [t.projectId, 'open']));
  await crm.ensurePipeline(a.scope); await crm.ensurePipeline(b.scope);
  const sa = await stageOf(a); const sb = await stageOf(b);
  const c1 = await contact(a, 'Gus Idle'); const c2 = await contact(a, 'Fay Fresh'); const c3 = await contact(a, 'Won Deal'); const cb = await contact(b, 'Bea Idle');
  const idle = await crm.createOpportunityTx(a.scope, { contact_id: c1.id, stage_id: sa.id, title: 'Idle job' });
  const fresh = await crm.createOpportunityTx(a.scope, { contact_id: c2.id, stage_id: sa.id, title: 'Fresh job' });
  const won = await crm.createOpportunityTx(a.scope, { contact_id: c3.id, stage_id: sa.id, title: 'Won job' });
  const idleB = await crm.createOpportunityTx(b.scope, { contact_id: cb.id, stage_id: sb.id, title: 'B idle job' });
  const age = (id, days) => q('UPDATE crm_opportunities SET last_activity_at=DATE_SUB(NOW(), INTERVAL ? DAY), stage_changed_at=DATE_SUB(NOW(), INTERVAL ? DAY), updated_at=DATE_SUB(NOW(), INTERVAL ? DAY) WHERE id=?', [days, days, days, id]);
  await age(idle.id, 10); await age(fresh.id, 2); await age(won.id, 30); await age(idleB.id, 10);
  await q("UPDATE crm_opportunities SET status='won' WHERE id=?", [won.id]);
  const w = await build(a, 'Stale 7', 'stale_opportunities', { days: '7' });
  const narrow = await build(a, 'Stale 7 other pipeline', 'stale_opportunities', { days: '7', pipeline_id: String(Number(sa.pipeline_id) + 999) });
  const wsB = await build(b, 'B stale 7', 'stale_opportunities', { days: '7' });
  const now = { now: new Date() };
  assert.equal((await tt.runTimeTriggers(now)).emitted, 2, 'workspace A idle deal (one event, however many workflows listen) and workspace B idle deal; fresh and won are out');
  assert.equal((await tt.runTimeTriggers(now)).emitted, 0, 'same day: nothing twice');
  await drain();
  assert.equal(await runs(w), 1); assert.equal(await runs(narrow), 0, 'the pipeline filter holds'); assert.equal(await runs(wsB), 1);
  assert.deepEqual((await q('SELECT contact_id FROM crm_workflow_runs WHERE workflow_id=?', [wsB.id])).map((r) => Number(r.contact_id)), [Number(cb.id)]);
  // Tomorrow the same idle stretch is the same object: still one run, even with re-entry on.
  await q('UPDATE crm_workflows SET allow_reentry=1 WHERE id=?', [w.id]);
  await tt.runTimeTriggers({ now: new Date(Date.now() + 86400000) }); await drain();
  assert.equal(await runs(w), 1);
  // Activity on the contact resets the clock: a note moves last_activity_at, so the deal is no longer idle.
  await crm.addNote(a.scope, { contact_id: c1.id, body: 'Called back' });
  const sawIdle = async () => (await events('stale_opportunities')).map(pl).filter((p) => p.opportunity_id === Number(idle.id)).length;
  const seen = await sawIdle();
  await tt.runTimeTriggers({ now: new Date(Date.now() + 2 * 86400000) });
  assert.equal(await sawIdle(), seen, 'the deal with fresh activity raises no new event');
});

test('opportunity_changed: one event per field really changed, none for a no-op save, the field filter narrows, other workspaces never see it', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  await crm.ensurePipeline(a.scope); await crm.ensurePipeline(b.scope);
  const stage = (t) => one('SELECT s.id FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id WHERE p.project_id=? ORDER BY s.position LIMIT 1', [t.projectId]);
  const c = await contact(a, 'Dee Deal'); const cb = await contact(b, 'Eve Deal');
  const deal = await crm.createOpportunityTx(a.scope, { contact_id: c.id, stage_id: (await stage(a)).id, title: 'Re-roof', amount_cents: 100000 });
  const dealB = await crm.createOpportunityTx(b.scope, { contact_id: cb.id, stage_id: (await stage(b)).id, title: 'B roof', amount_cents: 100000 });
  const any = await build(a, 'Any change', 'opportunity_changed', {}, { reentry: true });
  const value = await build(a, 'Value only', 'opportunity_changed', { field: 'amount' }, { reentry: true });
  const owner = await build(a, 'Owner only', 'opportunity_changed', { field: 'assignee' }, { reentry: true });
  const wsB = await build(b, 'B any', 'opportunity_changed', {}, { reentry: true });
  await crm.updateOpportunity(a.scope, { opportunity_id: deal.id, title: 'Re-roof', amount_cents: 100000 });
  assert.equal((await events('opportunity_changed')).length, 0, 'saving without a change raises nothing');
  await crm.updateOpportunity(a.scope, { opportunity_id: deal.id, title: 'Re-roof', amount_cents: 250000 });
  await crm.updateOpportunity(a.scope, { opportunity_id: deal.id, title: 'Re-roof and gutters', amount_cents: 250000 });
  const evs = (await events('opportunity_changed')).map(pl);
  assert.deepEqual(evs.map((e) => [e.field, e.from, e.to]), [['amount', 100000, 250000], ['title', 'Re-roof', 'Re-roof and gutters']]);
  await drain();
  assert.equal(await runs(any), 2); assert.equal(await runs(value), 1); assert.equal(await runs(owner), 0); assert.equal(await runs(wsB), 0);
  await crm.updateOpportunity(b.scope, { opportunity_id: dealB.id, title: 'B roof', amount_cents: 5 }); await drain();
  assert.equal(await runs(wsB), 1); assert.equal(await runs(any), 2, 'workspace A did not move');
});

test('contact_dnd: raised only when a channel really flips, on and off, per channel filter, never across workspaces', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  const c = await crm.createContactTx(a.scope, { name: 'Gil Quiet', email: 'gil@example.com', phone: '+15025550123' });
  const cb = await crm.createContactTx(b.scope, { name: 'Hal Quiet', email: 'hal@example.com' });
  const anyDnd = await build(a, 'Any DND', 'contact_dnd', {}, { reentry: true });
  const emailOn = await build(a, 'Email on', 'contact_dnd', { channel: 'email', dnd: 'on' }, { reentry: true });
  const smsOff = await build(a, 'SMS off', 'contact_dnd', { channel: 'sms', dnd: 'off' }, { reentry: true });
  const wsB = await build(b, 'B DND', 'contact_dnd', {}, { reentry: true });
  const set = (t, id, channel, suppressed) => msg.setConsent(t.scope, { contact_id: id, channel, status: suppressed ? 'revoked' : 'granted', suppressed: suppressed ? '1' : '0', source: 'test' });
  await set(a, c.id, 'email', true);
  await set(a, c.id, 'email', true);
  assert.equal((await events('contact_dnd')).length, 1, 'on to on raises nothing');
  await set(a, c.id, 'email', false);
  await set(a, c.id, 'sms', true);
  await set(a, c.id, 'sms', false);
  assert.deepEqual((await events('contact_dnd')).map(pl).map((e) => `${e.channel}:${e.dnd}`), ['email:on', 'email:off', 'sms:on', 'sms:off']);
  await drain();
  assert.equal(await runs(anyDnd), 4); assert.equal(await runs(emailOn), 1); assert.equal(await runs(smsOff), 1); assert.equal(await runs(wsB), 0);
  await set(b, cb.id, 'email', true); await drain();
  assert.equal(await runs(wsB), 1); assert.equal(await runs(anyDnd), 4);
  // A workflow's own DND step on a contact already in DND raises nothing, so a DND workflow can never trigger itself.
  const selfy = await save(a, 'Selfy', { trigger: { type: 'contact_dnd', filters: { dnd: 'on' } }, steps: [{ id: 'd', type: 'dnd', config: { channel: 'email' } }] });
  await a.must('workflows', { action: 'publish', workflow_id: selfy.w.id });
  const before = (await events('contact_dnd')).length;
  await set(a, c.id, 'email', true); await drain();
  assert.equal((await events('contact_dnd')).length, before + 1, 'one event for the real flip; the workflow step added none');
});

test('service_booking: a booking on a Service calendar raises it; a personal calendar does not; another workspace is untouched', async () => {
  const a = await tenant('owner-a@example.com');
  const b = await tenant('owner-b@example.com');
  const everyDay = JSON.stringify([0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: 540, end: 1020 })));
  const service = await a.must('calendars', { action: 'create-calendar', name: 'Gutter cleaning', calendar_type: 'service', duration_minutes: 60 });
  const personal = await a.must('calendars', { action: 'create-calendar', name: 'Phone call', calendar_type: 'personal', duration_minutes: 30 });
  for (const c of [service, personal]) await a.must('calendars', { action: 'update-calendar', calendar_id: c.id, availability: everyDay, lead_minutes: 0 });
  const c = await contact(a, 'Ivy Booker'); const cb = await contact(b, 'Jo Booker');
  const wsA = await build(a, 'Service booked', 'service_booking', { calendar_id: String(service.id) }, { reentry: true });
  const wsB = await build(b, 'B service', 'service_booking');
  const day = new Date(Date.now() + 4 * 86400000).toISOString().slice(0, 10);
  const time = (hhmm) => cal.localToIso(day, hhmm, 'America/New_York');
  const key = randomUUID();
  await a.must('calendars', { action: 'book', calendar_id: service.id, contact_id: c.id, start_at: time('10:00'), request_key: key });
  await a.must('calendars', { action: 'book', calendar_id: service.id, contact_id: c.id, start_at: time('10:00'), request_key: key }); // replay
  await a.must('calendars', { action: 'book', calendar_id: personal.id, contact_id: c.id, start_at: time('13:00'), request_key: randomUUID() });
  const evs = (await events('service_booking')).map(pl);
  assert.equal(evs.length, 1, 'one booking on the service calendar; the replay and the personal calendar add none');
  assert.equal(evs[0].calendar_id, Number(service.id)); assert.equal(evs[0].service, 'Gutter cleaning');
  await drain();
  assert.equal(await runs(wsA), 1); assert.equal(await runs(wsB), 0);
  assert.ok(cb.id, 'workspace B contact exists and was never enrolled');
});
