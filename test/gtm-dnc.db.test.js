// GTM Executors Phase 1 — DNC-as-code (D12/D13): the scrub lives inside
// the send path itself. These tests drive deliverText — the function
// every workflow draft and campaign send releases through — with a fake
// carrier, and prove a DNC-listed number is refused by the code path,
// logged with its reason, and never reaches the carrier. No bypass flag
// exists; GTM_RUNNERS is irrelevant here and stays off.
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3307/rankhub_test_runners
//     node scripts/quiet.mjs -- node --test test/gtm-dnc.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';

process.env.CRM_TWILIO_ENABLED = '1';
process.env.CRM_SEND_ENABLED = '1';
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { saveProjectConnection } = await import('../src/connections.js');
const store = await import('../src/crm/store.js');
const msg = await import('../src/crm/messaging.js');
const P = await import('../src/crm/phone/store.js');
const M = await import('../src/crm/phone/messages.js');
const dnc = await import('../src/crm/dnc.js');
const { setProviderFactory, createFake } = await import('../src/crm/phone/provider.js');

const AC = 'AC' + 'c'.repeat(32);
const fakes = new Map();
let seq = 0;

before(async () => {
  assert.ok(ok, 'test DB unavailable');
  await resetTables();
  setProviderFactory((creds) => { if (!fakes.has(creds.auth_token)) fakes.set(creds.auth_token, createFake({ authToken: creds.auth_token })); return fakes.get(creds.auth_token); });
  config.crm.twilioEnabled = true; config.crm.sendEnabled = true;
});
after(async () => { setProviderFactory(null); await closePool(); });

async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `dnc-${seq}@example.com`, password: 'longenough123', workspaceName: `DNC ${seq}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `dnc-${seq}.example`]);
  const scope = { workspaceId, projectId: Number(p.insertId), userId };
  const tok = `tok-dnc-${workspaceId}`;
  await saveProjectConnection(workspaceId, scope.projectId, 'twilio', { account_sid: AC, auth_token: tok });
  await q("INSERT INTO crm_workspace_settings (workspace_id, quiet_start, quiet_end, quiet_tz) VALUES (?,'00:00','00:00','America/New_York') ON DUPLICATE KEY UPDATE quiet_start='00:00', quiet_end='00:00'", [workspaceId]);
  await P.saveSwitches(scope, { sms_live: 1, voice_live: 1 });
  await P.addNumber(scope, { e164: '+15025550100', label: 'Main' });
  return { scope, tok, workspaceId, projectId: scope.projectId, userId };
}

async function consentedContact(t, phone = '(502) 555-0123') {
  const c = await store.createContactTx(t.scope, { name: 'Pat Prospect', phone });
  await msg.setConsent(t.scope, { contact_id: c.id, channel: 'sms', status: 'granted', source: 'Signed form' });
  return c;
}

async function draft(t, c, body = 'Hello from the shop') {
  const { id: conversation_id } = await msg.openConversation(t.scope, { contact_id: c.id, channel: 'sms' });
  return (await msg.saveDraft(t.scope, { conversation_id, body })).id;
}

const MIDDAY = new Date('2026-12-23T18:00:00Z'); // 13:00 EST — inside the window

test('REGISTRY: a DNC-listed number with consent on file is refused by deliverText itself, logged, and never sent', async () => {
  const t = await tenant();
  const c = await consentedContact(t);
  await dnc.addDncEntry(t.scope, { phone: '(502) 555-0123', kind: 'registry', reason: 'Federal DNC match', source: 'scrub-import' });
  const id = await draft(t, c);
  const out = await M.deliverText(t.scope, id, { now: MIDDAY });
  assert.equal(out.status, 'blocked');
  assert.match(out.reason, /Do Not Call registry/);
  const m = await one('SELECT status, blocked_reason FROM crm_messages WHERE id = ?', [id]);
  assert.equal(m.status, 'blocked');
  assert.match(m.blocked_reason, /Do Not Call registry/);
  const log = await q('SELECT * FROM crm_dnc_block_log WHERE workspace_id = ? AND phone_e164 = ?', [t.workspaceId, '+15025550123']);
  assert.equal(log.length, 1);
  assert.equal(log[0].verdict, 'block');
  assert.equal(log[0].reason, 'dnc_registry');
  assert.equal((fakes.get(t.tok)?.log || []).filter((e) => e.name === 'sendMessage').length, 0, 'the carrier never saw the message');
});

test('SUPPRESSION: a project-suppressed number is refused the same way', async () => {
  const t = await tenant();
  const c = await consentedContact(t);
  await dnc.addDncEntry(t.scope, { phone: '+15025550123', kind: 'suppression', reason: 'Asked us never to text', source: 'owner' });
  const out = await M.deliverText(t.scope, await draft(t, c), { now: MIDDAY });
  assert.equal(out.status, 'blocked');
  assert.match(out.reason, /suppression list/);
  const log = await q('SELECT * FROM crm_dnc_block_log WHERE workspace_id = ? AND reason = ?', [t.workspaceId, 'suppressed']);
  assert.equal(log.length, 1);
});

test('QUIET HOURS: 9 AM recipient-local defers (blocked with the defer reason + a defer log row); midday sends', async () => {
  const t = await tenant();
  const c = await consentedContact(t);
  await q("UPDATE crm_contacts SET timezone = 'America/New_York' WHERE id = ?", [c.id]);
  const early = await M.deliverText(t.scope, await draft(t, c), { now: new Date('2026-12-23T14:00:00Z') }); // 09:00 EST
  assert.equal(early.status, 'blocked');
  assert.match(early.reason, /texting hours/);
  const log = await q('SELECT * FROM crm_dnc_block_log WHERE workspace_id = ? AND verdict = ?', [t.workspaceId, 'defer']);
  assert.equal(log.length, 1);
  assert.equal(log[0].reason, 'quiet_hours');
  const mid = await M.deliverText(t.scope, await draft(t, c), { now: MIDDAY });
  assert.equal(mid.status, 'sent', JSON.stringify(mid));
  assert.equal((fakes.get(t.tok)?.log || []).filter((e) => e.name === 'sendMessage').length, 1, 'the midday send reached the carrier');
});

test('entries: add is idempotent, remove restores sending, foreign scope cannot add or read', async () => {
  const t = await tenant();
  const a = await dnc.addDncEntry(t.scope, { phone: '5025550123', kind: 'registry', reason: 'x', source: 'test' });
  const b = await dnc.addDncEntry(t.scope, { phone: '+1 (502) 555-0123', kind: 'registry', reason: 'x', source: 'test' });
  assert.equal(a.id, b.id, 'same number + kind = same entry, however it was typed');
  const list = await dnc.listDncEntries(t.scope, {});
  assert.equal(list.length, 1);
  await dnc.removeDncEntry(t.scope, a.id);
  assert.equal((await dnc.listDncEntries(t.scope, {})).length, 0);
  const foreign = { workspaceId: 7777, projectId: t.projectId, userId: 8 };
  assert.equal((await dnc.listDncEntries(foreign, {})).length, 0);
});

test('scrubSend direct: no consent on file blocks with the legacy consent wording', async () => {
  const t = await tenant();
  const c = await store.createContactTx(t.scope, { name: 'No Consent', phone: '(502) 555-0123' });
  const verdict = await dnc.scrubSend({ get: one, all: q, run: q }, t.scope, { contactId: c.id, channel: 'sms', destination: '+15025550123', now: MIDDAY, context: 'test' });
  assert.equal(verdict.verdict, 'block');
  assert.equal(verdict.reason, 'no_consent');
  assert.match(verdict.text, /No recorded consent/);
});
