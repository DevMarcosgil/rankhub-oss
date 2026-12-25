// test/crm.invoice-pay-box.db.test.js - the invoice PDF's "Pay online" box, database. Run alone:
// TEST_DATABASE_URL=.../rankhub_test_paybox node --test test/crm.invoice-pay-box.db.test.js. The FAKE processor stands in for Stripe:
// no network, no money. Names and figures are fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const crm = await import('../src/crm/store.js');
const pay = await import('../src/crm/payments.js');
const online = await import('../src/crm/online-pay.js');
const proc = await import('../src/crm/processor/index.js');
const { invoicePayUrl } = await import('../src/crm/invoice-pay-box.js');
const { config } = await import('../src/config.js');

const KEY = ['sk', 'test', 'abcdefghijklmnop1234'].join('_');
const WHSEC = ['whsec', 'fixture', 'secret', 'value1'].join('_');
let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { proc.useProcessorForTests(null); await app?.close(); await closePool(); });
beforeEach(async () => { proc.useProcessorForTests(proc.createFake()); await resetTables(); });

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const scope = { workspaceId, projectId: p.insertId, userId };
  const cookie = `rh_session=${signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 })}`;
  return { scope, b: createBrowser(app, { cookie }), contact: await crm.createContactTx(scope, { name: 'Ivy Invoice', email: `ivy-${email}`, phone: '(859) 555-0142' }) };
}
const turnOn = (t) => online.saveAccount(t.scope, { secret_key: KEY, webhook_secret: WHSEC, online_enabled: '1', methods: ['card'] });
async function issued(t) {
  const inv = await pay.createDocument(t.scope, { kind: 'invoice', contact_id: t.contact.id, title: 'Job', due_date: '2026-12-31' });
  await pay.addLine(t.scope, { document_id: inv.id, description: 'Work', quantity: '1', unit_price: '100.00', taxable: '0' });
  await pay.finalize(t.scope, { document_id: inv.id });
  return inv;
}
const pdfText = (buf) => { let out = buf.toString('latin1'); let at = 0; for (;;) { const a = buf.indexOf('stream', at); if (a < 0) break; const b = buf.indexOf('endstream', a); let s = a + 6; if (buf[s] === 13) s++; if (buf[s] === 10) s++; try { out += inflateSync(buf.subarray(s, b)).toString('latin1'); } catch { /* raw */ } at = b + 9; } return out; };
const publicPdf = async (t, inv) => { const { public_path } = await pay.documentLink(t.scope, { document_id: inv.id }); const r = await createBrowser(app).get(`${public_path}.pdf`); assert.equal(r.statusCode, 200); return { path: public_path, bytes: Buffer.from(r.rawPayload || r.body, r.rawPayload ? undefined : 'latin1') }; };

test('ready project: the public PDF carries that invoice\'s own /d/<token> URL and nothing internal', async () => {
  const t = await tenant('a@example.com'); await turnOn(t); const inv = await issued(t);
  const { path, bytes } = await publicPdf(t, inv);
  assert.ok(pdfText(bytes).includes(`(${config.appUrl}${path})`), 'the pay URL is the public token URL');
  assert.ok(!pdfText(bytes).includes(`/d/${inv.id}`), 'no internal id in a link');
});

test('project without keys or with the switch off: the PDF keeps today\'s text and has no link', async () => {
  const t = await tenant('b@example.com'); const inv = await issued(t);
  const off = await publicPdf(t, inv);
  assert.ok(!/\/Subtype \/Link/.test(pdfText(off.bytes)), 'no keys saved');
  await turnOn(t); await q('UPDATE crm_pay_accounts SET online_enabled=0 WHERE project_id=?', [t.scope.projectId]);
  assert.equal(await invoicePayUrl(await pay.readDocument(t.scope, inv.id)), null);
});

test('another project\'s invoice never gets this project\'s link; a paid invoice gets none', async () => {
  const a = await tenant('c@example.com'); const b = await tenant('d@example.com');
  await turnOn(a); const invA = await issued(a); const invB = await issued(b);
  const urlA = await invoicePayUrl(await pay.readDocument(a.scope, invA.id));
  assert.match(urlA, /\/d\/[a-f0-9]{32}$/);
  assert.equal(await invoicePayUrl(await pay.readDocument(b.scope, invB.id)), null, 'B has no keys, so B has no link');
  const { bytes } = await publicPdf(b, invB);
  assert.ok(!pdfText(bytes).includes('/d/'), 'B\'s PDF has no pay URL');
  const token = urlA.split('/d/')[1];
  const live = await one('SELECT workspace_id, project_id, ref_id FROM public_link_tokens WHERE token_hash=SHA2(?,256)', [token]);
  assert.equal(Number(live.workspace_id), a.scope.workspaceId); assert.equal(Number(live.ref_id), Number(invA.id));
  await pay.recordPayment(a.scope, { document_id: invA.id, amount: '100.00', method: 'cash', request_key: '11111111-1111-4111-8111-111111111111' });
  const after = await pay.readDocument(a.scope, invA.id);
  assert.equal(after.status, 'paid');
  assert.equal(await invoicePayUrl(after), null, 'paid: no pay box');
});
