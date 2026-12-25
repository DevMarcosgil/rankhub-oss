// Lead intake, CRM edit and CSV import store placeholder emails as no email, keep the rest of the lead,
// record the reason, and do not queue a send. Needs the test database.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { one, q, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { signatureHex, CONSENT_VERSION } = await import('../src/crm/public-intake.js');
const { createContactFull, updateContactFull } = await import('../src/crm/contacts-extra.js');
const { parseContactCsv, createContact, updateContact } = await import('../src/crm/store.js');
const { eligibility } = await import('../src/crm/messaging.js');
const { placeholderAuditDetail, classifyEmail } = await import('../src/crm/placeholder-email.js');

const SECRET = 'intake-test-secret-32bytes-minimum-xxxx';
let app;
let scope;

before(async () => {
  assert.ok(ok, 'test database must be available');
  process.env.MG_INTAKE_SECRETS_JSON = JSON.stringify({ 'acmeroofing.example': SECRET });
  process.env.MG_INTAKE_RATE_LIMIT = '30';
  delete process.env.MG_INTAKE_PROJECT_MAP;
  app = await buildApp({ logger: false });
});
after(async () => {
  delete process.env.MG_INTAKE_SECRETS_JSON;
  delete process.env.MG_INTAKE_PROJECT_MAP;
  const proc = await import('../src/crm/processor/index.js');
  proc.useProcessorForTests(null);
  await closePool();
});
beforeEach(async () => {
  const proc = await import('../src/crm/processor/index.js');
  proc.useProcessorForTests(null);
  await resetTables();
  process.env.MG_INTAKE_RATE_LIMIT = '30';
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: `intake-ph-${Date.now()}@acmeroofing.example`,
    password: 'longenough123',
    workspaceName: 'Intake',
  });
  const project = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', 'acmeroofing.example']);
  scope = { workspaceId, projectId: Number(project.insertId), userId };
});

function body(over = {}) {
  const fields = { name: 'Ada', email: 'ada@acmeroofing.example', phone: '(270) 555-0199', message: 'Need a roof', ...(over.fields || {}) };
  const consent = {
    sms_consent: false,
    consent_basis: 'callback-only',
    consent_version: CONSENT_VERSION,
    consent_timestamp: '2026-11-10T14:00:00Z',
    consent_url: 'https://acmeroofing.example/contact/',
    ip_hash: crypto.randomBytes(32).toString('hex'),
    text: '',
    ...(over.consent || {}),
  };
  return JSON.stringify({
    schema_version: '1.0',
    idempotency_key: over.idempotency_key || crypto.randomUUID(),
    site: over.site || 'acmeroofing.example',
    site_key: over.site_key || 'crr',
    brand: over.brand || 'crr',
    vertical: over.vertical || 'trades',
    form: { plugin: 'fluentform_4', form_id: '4', page_url: 'https://acmeroofing.example/contact/', page_path: '/contact/', ga4_form_id: 'fluentform_4', ...(over.form || {}) },
    submitted_at: '2026-11-10T14:00:00Z',
    fields,
    consent,
    meta: { user_agent_hash: crypto.randomBytes(32).toString('hex'), dry_run: false, ...(over.meta || {}) },
  });
}

function post(raw, { site = 'acmeroofing.example', secret = SECRET } = {}) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(16).toString('hex');
  return app.inject({
    method: 'POST',
    url: '/api/public/intake',
    headers: {
      'content-type': 'application/json',
      'x-mg-site': site,
      'x-mg-timestamp': timestamp,
      'x-mg-nonce': nonce,
      'x-mg-signature': signatureHex(timestamp, nonce, raw, secret),
    },
    payload: raw,
  });
}

async function acceptedContact(raw) {
  const res = await post(raw);
  assert.equal(res.statusCode, 202, res.body);
  const lead = await one('SELECT * FROM public_intake_leads WHERE public_lead_id=?', [res.json().lead_id]);
  assert.ok(lead?.contact_id, 'the lead is saved');
  const contact = await one('SELECT * FROM crm_contacts WHERE id=?', [lead.contact_id]);
  const note = await one('SELECT body FROM crm_notes WHERE contact_id=? ORDER BY id DESC LIMIT 1', [lead.contact_id]).catch(() => null);
  return { res, lead, contact, note };
}


const PAY_KEY = ['sk', 'test', 'abcdefghijklmnop1234'].join('_'); // shape-valid fixture built at runtime, not a credential
const PAY_WHSEC = ['whsec', 'fixture', 'secret', 'value1'].join('_');

function nextWeekday(minDays = 3) {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + minDays);
  while ([0, 6].includes(d.getUTCDay())) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

async function assertPlaceholderLead(contactId, { name, phoneFrag, rawEmail }) {
  const contact = await one('SELECT * FROM crm_contacts WHERE id=?', [contactId]);
  assert.equal(contact.email == null || contact.email === '', true);
  assert.equal(contact.name, name);
  assert.match(String(contact.phone), new RegExp(phoneFrag));
  const audit = await one("SELECT detail FROM crm_activity WHERE entity_id=? AND action='contact.email_placeholder' ORDER BY id DESC LIMIT 1", [contact.id]);
  assert.ok(audit?.detail);
  const classified = classifyEmail(rawEmail);
  assert.equal(audit.detail, placeholderAuditDetail(classified, rawEmail));
  const consent = await one("SELECT status, suppressed FROM crm_consent WHERE contact_id=? AND channel='email' AND workspace_id=?", [contact.id, scope.workspaceId]);
  assert.equal(consent == null || (consent.status !== 'granted' && Number(consent.suppressed) !== 0), true);
  const opted = await one("SELECT state FROM crm_contact_consents WHERE contact_id=? AND channel='email' ORDER BY id DESC LIMIT 1", [contact.id]);
  assert.equal(opted == null || opted.state !== 'granted', true);
  return contact;
}

async function enablePay() {
  const proc = await import('../src/crm/processor/index.js');
  const online = await import('../src/crm/online-pay.js');
  const f = proc.createFake();
  proc.useProcessorForTests(f);
  await online.saveAccount(scope, { secret_key: PAY_KEY, webhook_secret: PAY_WHSEC, online_enabled: '1', methods: ['card'] });
  return f;
}

test('a real email on a public form is stored', async () => {
  const { contact } = await acceptedContact(body({ fields: { email: 'ada@acmeroofing.example', name: 'Ada', phone: '(270) 555-0199', message: 'Need a roof' } }));
  assert.equal(contact.email, 'ada@acmeroofing.example');
  assert.equal(contact.name, 'Ada');
  assert.match(String(contact.phone), /8595550199|2705550199|\(270\) 555-0199/);
});

test('a placeholder email at intake is stored as no email; name, phone and notes stay', async () => {
  const { contact, lead } = await acceptedContact(body({ fields: { email: 'test@acmeroofing.example', name: 'Ada', phone: '(270) 555-0199', message: 'Need a roof' } }));
  assert.equal(contact.email == null || contact.email === '', true);
  assert.equal(contact.name, 'Ada');
  assert.match(String(contact.phone), /5550199/);
  const note = await one('SELECT body FROM crm_notes WHERE contact_id=? ORDER BY id DESC LIMIT 1', [contact.id]);
  assert.match(String(note?.body || ''), /Need a roof/);
  const audit = await one("SELECT detail FROM crm_activity WHERE entity_id=? AND action='contact.email_placeholder' ORDER BY id DESC LIMIT 1", [contact.id]);
  assert.equal(audit.detail, placeholderAuditDetail(classifyEmail('test@acmeroofing.example'), 'test@acmeroofing.example'));
  const consent = await one("SELECT status, suppressed FROM crm_consent WHERE contact_id=? AND channel='email' AND workspace_id=?", [contact.id, lead.workspace_id]);
  assert.equal(consent == null || (consent.status !== 'granted' && Number(consent.suppressed) !== 0), true);
  const opted = await one("SELECT state FROM crm_contact_consents WHERE contact_id=? AND channel='email' ORDER BY id DESC LIMIT 1", [contact.id]);
  assert.equal(opted == null || opted.state !== 'opted_in', true);
});

test('an example.com address at intake is stored as no email and the lead is still saved', async () => {
  const { contact } = await acceptedContact(body({ fields: { email: 'ada@example.com', name: 'Ada', phone: '(270) 555-0199', message: 'Need a roof' } }));
  assert.equal(contact.email == null || contact.email === '', true);
  assert.equal(contact.name, 'Ada');
});

test('a placeholder email with no phone still saves the name and message', async () => {
  const { contact } = await acceptedContact(body({ fields: { email: 'none@acmeroofing.example', name: 'Ada', phone: '', message: 'Call me back' } }));
  assert.equal(contact.email == null || contact.email === '', true);
  assert.equal(contact.name, 'Ada');
  const note = await one('SELECT body FROM crm_notes WHERE contact_id=? ORDER BY id DESC LIMIT 1', [contact.id]);
  assert.match(String(note?.body || ''), /Call me back/);
});

test('no send is queued for a contact whose intake email was a placeholder', async () => {
  const { contact, lead } = await acceptedContact(body({ fields: { email: 'test@acmeroofing.example', name: 'Ada', phone: '(270) 555-0199', message: 'Need a roof' } }));
  const messages = await q('SELECT id, status, destination FROM crm_messages WHERE workspace_id=? AND channel="email"', [lead.workspace_id]);
  assert.equal(messages.length, 0);
  const db = { get: async (sql, p) => (await q(sql, p))[0] || null, all: (sql, p) => q(sql, p) };
  const why = await eligibility(db, { workspaceId: lead.workspace_id, projectId: lead.project_id, userId: scope.userId }, contact.id, 'email', contact.email);
  assert.equal(why, 'No valid email address');
});

test('CRM creation stores a placeholder as no email and keeps the other fields', async () => {
  const c = await createContactFull(scope, { name: 'Bea', email: 'none@acmeroofing.example', phone: '8595550100', company: 'Bea Co', source: 'manual' });
  assert.equal(c.email == null || c.email === '', true);
  assert.equal(c.name, 'Bea');
  assert.equal(c.phone, '8595550100');
  assert.equal(c.company, 'Bea Co');
  const audit = await one("SELECT detail FROM crm_activity WHERE entity_id=? AND action='contact.email_placeholder' ORDER BY id DESC LIMIT 1", [c.id]);
  assert.ok(audit?.detail);
});

test('createContact used by tests still accepts example.com, so fixtures keep working', async () => {
  const { tx, createContact: create } = await import('../src/crm/store.js');
  const c = await tx((db) => create(db, scope, { name: 'Fix', email: 'fix@example.com', phone: '8595550101' }));
  assert.equal(c.email, 'fix@example.com');
});

test('CSV import keeps the row and clears a placeholder email instead of rejecting it', () => {
  const rows = parseContactCsv('name,email,phone,company\nAda,test@acmeroofing.example,(270) 555-0199,Ada Co\nBea,bea@acmeroofing.example,8595550100,Bea Co\n');
  assert.equal(rows[0].error, null);
  assert.equal(rows[0].value.email == null || rows[0].value.email === '', true);
  assert.equal(rows[0].value.name, 'Ada');
  assert.equal(rows[0].value.phone, '(270) 555-0199');
  assert.equal(rows[0].value.company, 'Ada Co');
  assert.equal(rows[1].value.email, 'bea@acmeroofing.example');
  assert.equal(rows[1].error, null);
});

test('a public booking with a placeholder email still books and stores no email', async () => {
  const calMod = await import('../src/crm/calendar.js');
  const everyDay = [0, 1, 2, 3, 4, 5, 6].map((day) => ({ day, start: 540, end: 1020 }));
  const created = await calMod.createCalendar(scope, {
    name: 'Roof check',
    duration_minutes: 30,
    lead_minutes: 0,
    slot_interval_minutes: 30,
    availability: everyDay,
    active: 1,
    timezone: 'America/New_York',
  });
  const row = await one('SELECT * FROM crm_calendars WHERE id=?', [created.id]);
  const slots = await calMod.availability(row, nextWeekday());
  assert.ok(slots.items?.length, 'calendar has a bookable slot');
  const rawEmail = 'donotreply@acmeroofing.example';
  const booked = await calMod.bookPublic(row, {
    name: 'Dana Booker',
    email: rawEmail,
    phone: '8595550200',
    start_at: slots.items[0].start_at,
    request_key: crypto.randomUUID(),
  });
  const appt = await one('SELECT * FROM crm_appointments WHERE id=?', [booked.id]);
  assert.ok(appt?.contact_id, 'the booking is saved');
  await assertPlaceholderLead(appt.contact_id, { name: 'Dana Booker', phoneFrag: '5550200', rawEmail });
});

test('an order form with a placeholder email still places the order and stores no email', async () => {
  await enablePay();
  const pay = await import('../src/crm/payments.js');
  const orders = await import('../src/crm/pay-orders.js');
  await q('INSERT INTO crm_payment_settings (project_id, workspace_id, tax_rate_bp) VALUES (?,?,?)', [scope.projectId, scope.workspaceId, 0]);
  await orders.saveStoreSettings(scope, { shipping_enabled: '0', pickup_enabled: '1', pickup_instructions: 'Side door, 9 to 5' });
  const mug = await pay.saveProduct(scope, { name: 'Mug', price: '25.00', unit: 'each', taxable: '0' });
  const rawEmail = 'do-not-reply@acmeroofing.example';
  const placed = await orders.placeOrder(scope, {
    request_key: crypto.randomUUID(),
    items: [{ product_id: mug.id, quantity: 1 }],
    customer: { name: 'Omar Buyer', email: rawEmail, phone: '8595550201' },
    delivery: 'pickup',
  }, { channel: 'order_form', successUrl: 'https://app.example/ok', cancelUrl: 'https://app.example/no' });
  const order = await one('SELECT * FROM crm_orders WHERE id=?', [placed.order_id]);
  assert.ok(order?.contact_id, 'the order is saved');
  assert.equal(order.status, 'pending');
  await assertPlaceholderLead(order.contact_id, { name: 'Omar Buyer', phoneFrag: '5550201', rawEmail });
});

test('a subscription checkout with a placeholder email still starts and stores no email', async () => {
  await enablePay();
  const pay = await import('../src/crm/payments.js');
  const catalog = await import('../src/crm/catalog.js');
  const subs = await import('../src/crm/pay-subscriptions.js');
  const prod = await pay.saveProduct(scope, { name: 'Roof care plan', price: '5.00', unit: 'month', taxable: '0' });
  const price = await catalog.savePrice(scope, { product_id: prod.id, label: 'Monthly', kind: 'recurring', amount: '25.00', interval_unit: 'month', interval_count: 1 });
  const rawEmail = 'noreply@acmeroofing.example';
  const started = await subs.startSubscriptionCheckout(scope, {
    request_key: crypto.randomUUID(),
    customer: { name: 'Sam Subscriber', email: rawEmail, phone: '8595550202' },
    price_id: price.id,
    quantity: 1,
  }, { successUrl: 'https://app.example/ok', cancelUrl: 'https://app.example/no' });
  const row = await one('SELECT * FROM crm_pay_subscriptions WHERE id=?', [started.subscription_id]);
  assert.ok(row?.contact_id, 'the subscription is saved');
  assert.equal(row.status, 'pending');
  assert.ok(started.url);
  await assertPlaceholderLead(row.contact_id, { name: 'Sam Subscriber', phoneFrag: '5550202', rawEmail });
});


test('editing a contact preserves an omitted address and records an explicit placeholder without sending', async () => {
  for (const [index, edit] of [updateContact, updateContactFull].entries()) {
    const email = `customer${index}@rankhub-fixtures.com`;
    const c = await createContactFull(scope, { name: 'Customer', email, phone: '859555010' + index });
    const args = { contact_id: c.id, name: 'Edited customer' };
    await edit(scope, { ...args, revision: c.revision });
    const saved = await one('SELECT * FROM crm_contacts WHERE id=?', [c.id]);
    assert.equal(saved.email, email);
    await edit(scope, { ...args, revision: saved.revision, email: 'noemail@example.com' });
    const cleared = await one('SELECT * FROM crm_contacts WHERE id=?', [c.id]);
    assert.equal(cleared.email, null);
    assert.equal(cleared.phone, saved.phone);
    const audit = await one("SELECT COUNT(*) AS n FROM crm_activity WHERE entity_id=? AND project_id=? AND action='contact.email_placeholder'", [c.id, scope.projectId]);
    assert.equal(Number(audit.n), 1);
  }
  const sent = await one("SELECT COUNT(*) AS n FROM crm_messages WHERE project_id=? AND channel='email'", [scope.projectId]);
  assert.equal(Number(sent.n), 0);
});

test('promoting a legacy placeholder alternate leaves the real primary address intact', async () => {
  const c = await createContactFull(scope, { name: 'Existing customer', email: 'real@rankhub-fixtures.com' });
  await q('UPDATE crm_contacts SET extra_emails=? WHERE id=?', [JSON.stringify(['old@example.com']), c.id]);
  await assert.rejects(updateContactFull(scope, { contact_id: c.id, revision: c.revision, primary_email: 'old@example.com' }), { statusCode: 400 });
  const saved = await one('SELECT email,revision FROM crm_contacts WHERE id=?', [c.id]);
  assert.equal(saved.email, c.email);
  assert.equal(saved.revision, c.revision);
});

test('two customers using the same placeholder stay distinct and retrying a submission reuses its lead', async () => {
  const first = body({ fields: { name: 'First Customer', email: 'none@example.com', phone: '8595550111' } });
  const a = await acceptedContact(first);
  const b = await acceptedContact(body({ fields: { name: 'Second Customer', email: 'none@example.com', phone: '8595550112' } }));
  assert.notEqual(a.contact.id, b.contact.id);
  const replay = await post(first);
  assert.equal(replay.json().lead_id, a.lead.public_lead_id);
  const contacts = await one('SELECT COUNT(*) AS n FROM crm_contacts WHERE project_id=?', [scope.projectId]);
  assert.equal(Number(contacts.n), 2);
});
