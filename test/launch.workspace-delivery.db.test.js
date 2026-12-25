import { EventEmitter } from 'node:events';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables } from './helpers.js';
process.env.FEATURE_TOGGLE_PANEL = '1';
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { config } = await import('../src/config.js');
const { tenant, addUser } = await import('./agency.helpers.js');
const { q, one, closePool } = await import('../src/db.js');
const email = await import('../src/crm/email-out.js');
const root = '/settings/feature-switches';
const set = (t, key, on = false, extra = {}) => t.b.post(root + '/workspace', {
  project: t.projectId, key, expected: on ? '0' : '1', enabled: on ? '1' : '0', ...extra,
});
let app, a, b, sends = 0;
before(async () => {
  assert.ok(ok);
  await resetTables();
  Object.assign(config.crm, { sendEnabled: true, twilioEnabled: true, whatsappEnabled: true,
    workflowEmailSend: true, customWebhook: true, sheetsEnabled: true });
  app = await buildApp({ logger: false });
  a = await tenant(app, 'alpha@example.com');
  b = await tenant(app, 'beta@example.com');
  email.setTransport(async () => { sends++; return { sent: true }; }, { configured: true });
});
after(async () => { email.setTransport(null); await app?.close(); await closePool(); });

test('workspace delivery holds need a direct owner, persist beyond panel shutdown and require explicit restoration', async () => {
  const key = 'crm_outbound_email';
  const admin = await addUser(app, a.workspaceId, 'staff@example.com');
  assert.equal((await set({ ...admin, projectId: a.projectId }, key)).statusCode, 403);
  assert.equal((await set(b, key, false, { project: a.projectId })).statusCode, 404);
  assert.equal((await set(a, key)).statusCode, 303);
  assert.equal((await set(a, key)).statusCode, 409);
  const page = await a.b.get(root + '?project=' + a.projectId);
  assert.match(page.body, /data-flag="workspace-crm_outbound_email" data-state="off"/);
  assert.match(page.body, /name="confirm"/);
  assert.match(page.body, /Delivery is paused by the CRM email switch above/);
  assert.equal((await set(a, key, true)).statusCode, 400);
  const msg = { to: 'customer@example.com', subject: 'test', text: 'hello' };
  config.featureTogglePanel = false;
  try {
    assert.match((await email.sendDirect(a.workspaceId, msg)).reason, /workspace feature switches/i);
    assert.equal(sends, 0);
    assert.ok((await email.sendDirect(b.workspaceId, msg)).sent);
  } finally { config.featureTogglePanel = true; }
  assert.equal((await set(a, key, true, { confirm: '1' })).statusCode, 303);
  assert.ok((await email.sendDirect(a.workspaceId, msg)).sent);
  assert.equal(sends, 2);
  const rows = await q("SELECT detail FROM crm_activity WHERE workspace_id=? AND project_id=0 AND actor_id=? AND action='launch.workspace.changed' ORDER BY id", [a.workspaceId, a.userId]);
  assert.deepEqual(rows.map(r => JSON.parse(r.detail)), [{ key, from: true, to: false }, { key, from: false, to: true }]);
});

async function queued(channel, source = 'workflow') {
  const args = [a.workspaceId, a.projectId];
  const contact = await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email) VALUES (?,?,'Test',?)", [...args, source + channel + '@example.com']);
  if (channel === 'email') await q("INSERT INTO crm_consent (contact_id, channel, workspace_id, project_id, address, status, suppressed, source) VALUES (?,'email',?,?,'customer@example.com','granted',0,'test')", [contact.insertId, ...args]);
  const cv = await q('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [...args, contact.insertId, channel]);
  return (await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, destination, subject, body, status, source_type) VALUES (?,?,?,?,'outbound',?,'Test','Draft',?,?)",
    [...args, cv.insertId, channel, channel === 'email' ? 'customer@example.com' : '+13125550155', channel === 'email' ? 'queued' : 'draft', source])).insertId;
}
test('workflow mail respects both limits after enqueue, document jobs remain scoped', async () => {
  const doc = await import('../src/crm/doc-email.js');
  await doc.setOutboundEmail(a, true);
  const workflow = await queued('email');
  const document = await queued('email', 'invoice');
  const key = 'crm_workflow_email';
  assert.equal((await set(a, key)).statusCode, 303);
  assert.match((await email.deliver(a.workspaceId, workflow, { fromJob: true })).reason, /Workflow email paused/);
  assert.equal(await doc.outboundEmailOn(null, a.workspaceId), true);
  config.crm.workflowEmailSend = false;
  assert.equal((await set(a, key, true, { confirm: '1' })).statusCode, 409);
  assert.match((await email.deliver(a.workspaceId, workflow, { fromJob: true })).reason, /off on this server/);
  config.crm.workflowEmailSend = true;
  assert.equal((await set(a, 'crm_outbound_email')).statusCode, 303);
  assert.match((await email.emailStatus(a.workspaceId)).reason, /workspace feature switches/);
  const send = () => assert.fail('unexpected document send');
  assert.ok((await doc.sendQueued(document, { workspaceId: b.workspaceId, send })).skipped);
  assert.ok((await doc.sendQueued(document, { workspaceId: a.workspaceId, send })).blocked);
  assert.equal(await doc.outboundEmailOn(null, a.workspaceId), false);
  assert.equal((await one('SELECT outbound_email FROM crm_workspace_settings WHERE workspace_id=?', [a.workspaceId])).outbound_email, 1);
});
test('phone pauses cover queued texts, replies, outbound calls, old softphone tokens and status', async () => {
  const { deliverText } = await import('../src/crm/phone/messages.js');
  const { placeCall, clientVoice, transferCall } = await import('../src/crm/phone/calls.js');
  const { status } = await import('../src/crm/phone/store.js');
  for (const channel of ['sms', 'whatsapp']) {
    const id = await queued(channel);
    assert.equal((await set(a, 'crm_outbound_' + channel)).statusCode, 303);
    const result = await deliverText(a, id, { reply: channel === 'whatsapp' });
    assert.equal(result.status, 'blocked');
    assert.match(result.reason, /workspace feature switches/);
    assert.match((await status(a)).channels[channel].reason, /workspace feature switches/);
    assert.doesNotMatch((await status(b)).channels[channel].reason, /workspace feature switches/);
  }
  assert.equal((await set(a, 'crm_outbound_calls')).statusCode, 303);
  assert.match((await placeCall(a, {})).reason, /workspace feature switches/);
  assert.match((await transferCall(a, {})).reason, /workspace feature switches/);
  const res = await clientVoice({ workspace_id: a.workspaceId, project_id: a.projectId }, { To: '+13125550155', CallSid: 'CA123' });
  assert.match(res.twiml, /paused/);
  assert.doesNotMatch(res.twiml, /<Dial/);
});
test('signed endpoints and custom jobs stop before requests, with a skipped delivery log', async () => {
  const hooks = await import('../src/crm/webhooks.js');
  const { runCustomWebhookJob, executeStep } = await import('../src/crm/workflows.js');
  const ep = await q("INSERT INTO crm_webhook_endpoints (workspace_id, project_id, name, url, secret, active) VALUES (?,?,'Test','https://hooks.example/in',?,1)", [a.workspaceId, a.projectId, 'abcd'.repeat(16)]);
  const job = { workspace_id: a.workspaceId, payload: { projectId: a.projectId, endpointId: ep.insertId, deliveryKey: 'paused', event: 'contact' } };
  assert.equal((await set(a, 'crm_workflow_webhooks')).statusCode, 303);
  const denied = () => assert.fail('unexpected network request');
  assert.ok((await hooks.deliver(job, { post: denied })).result.skipped);
  assert.match((await one("SELECT error FROM crm_webhook_deliveries WHERE workspace_id=? AND endpoint_id=? AND status='skipped'", [a.workspaceId, ep.insertId])).error, /workspace feature switches/);
  assert.ok((await runCustomWebhookJob(job, { request: denied })).result.skipped);
  const step = { type: 'webhook_custom_webhook', id: 's1' };
  assert.match((await executeStep({ get: one }, a, {}, step, { steps: [step] })).detail, /workspace feature switches/);
});
test('marketing worker checks the destination again after enqueue and on stale jobs', async () => {
  const mk = await import('../src/crm/marketing-outbox.js');
  const payload = JSON.stringify({ op: 'append', spreadsheet_id: 'z'.repeat(24), tab: 'Test', values: ['a'] });
  const id = (await q("INSERT INTO crm_marketing_outbox (workspace_id,project_id,provider,action,payload) VALUES (?,?,'sheets','google_sheets',?)", [a.workspaceId, a.projectId, payload])).insertId;
  const old = mk.adapters.sheets;
  let attempted = 0;
  mk.adapters.sheets = () => ({ appendRow: () => { attempted++; } });
  try {
    assert.equal((await set(a, 'crm_workflow_sheets')).statusCode, 303);
    assert.ok((await mk.sendOne(id, b.workspaceId)).skipped);
    const r = await mk.sendOne(id, a.workspaceId);
    assert.equal(r.status, 'blocked');
    assert.match(r.error, /workspace feature switches/);
    assert.equal((await set(a, 'crm_workflow_sheets', true, { confirm: '1' })).statusCode, 303);
    assert.ok((await mk.sendOne(id, a.workspaceId)).skipped);
    assert.equal(attempted, 0);
  } finally { mk.adapters.sheets = old; }
});
test('custom webhook retries stop when the owner pauses during backoff', async () => {
  const { runCustomWebhookJob } = await import('../src/crm/workflows.js');
  config.crm.workflowWebhookRetry = true;
  const scope = [b.workspaceId, b.projectId];
  const definition = { steps: [{ id: 's1', type: 'webhook_custom_webhook', config: { url: 'https://hooks.example.com/in', method: 'POST', body: '{}', retry: 'yes' } }] };
  const wid = (await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,'Hook','published','{}','manual')", scope)).insertId;
  const vid = (await q('INSERT INTO crm_workflow_versions (workspace_id, project_id, workflow_id, version, definition) VALUES (?,?,?,1,?)', [...scope, wid, JSON.stringify(definition)])).insertId;
  const runId = (await q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, event_key, trigger_type, status, context) VALUES (?,?,?,?,'retry','manual','active','{}')", [...scope, wid, vid])).insertId;
  let count = 0;
  const request = (opts, cb) => {
    count++;
    return Object.assign(new EventEmitter(), {
      write() {}, destroy() {},
      end() {
        const res = Object.assign(new EventEmitter(), { statusCode: 500, headers: {}, resume() {}, destroy() {} });
        setImmediate(() => { cb(res); res.emit('close'); });
      },
    });
  };
  const out = await runCustomWebhookJob({ workspace_id: b.workspaceId, payload: { runId, stepId: 's1', projectId: b.projectId } }, {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }], request,
    sleep: async () => assert.equal((await set(b, 'crm_workflow_webhooks')).statusCode, 303),
  });
  assert.equal(count, 1);
  assert.ok(out.result.skipped);
  assert.match(out.result.error, /workspace feature switches/);
});
test('each marketing destination and custom code stop at the workflow step, before any outbox work', async () => {
  const { executeStep } = await import('../src/crm/workflows.js');
  const { DESTINATIONS } = await import('../src/crm/marketing-outbox.js');
  Object.assign(config.crm, { metaEnabled: true, googleAdsEnabled: true, analyticsEnabled: true, appConnectors: true, codeEnabled: true });
  for (const suffix of ['analytics', 'google_ads', 'apps', 'meta', 'sheets', 'code']) {
    const key = 'crm_workflow_' + suffix;
    const body = { project: b.projectId, key, expected: '1', enabled: '0' };
    assert.equal((await b.b.post(root, body)).statusCode, 400);
    assert.equal((await set(b, key)).statusCode, 303);
  }
  for (const type of [...Object.keys(DESTINATIONS), 'custom_code', 'custom_code_ai']) {
    const step = { type, id: 's1', config: {} };
    const r = await executeStep({ get: one }, b, {}, step, { steps: [step] });
    assert.equal(r.outcome, 'blocked', type);
    assert.match(r.detail, /workspace feature switches/, type);
  }
  assert.equal((await q('SELECT id FROM crm_marketing_outbox WHERE workspace_id=?', [b.workspaceId])).length, 0);
});
