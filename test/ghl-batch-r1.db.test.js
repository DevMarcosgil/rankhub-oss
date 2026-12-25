// test/ghl-batch-r1.db.test.js - GHL Batch R1 (25 workflow rows: W4.3 steps/builder, W4.4, W4.5, W4.6 remainders)
// against MariaDB. Every R1 flag defaults off; tests turn flags on by writing config.crm directly, like the other
// flag suites. SENDING OFF: no provider is configured in the test database, the send gates stay closed, and every
// send-shaped step is asserted as a blocked outcome or a draft - never a sent or queued message. Invented data only.
// Run one file at a time on the VPS test database (TEST_DATABASE_URL=... node --test test/ghl-batch-r1.db.test.js).
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { dbAvailable, resetTables } from './helpers.js';

const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { config } = await import('../src/config.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { tx, createContact } = await import('../src/crm/store.js');
const wf = await import('../src/crm/workflows.js');
const r1 = await import('../src/crm/workflow-r1.js');
const depth = await import('../src/crm/depth.js');
const steps = await import('../src/crm/workflow-steps.js');

const FLAGS = ['workflowMultiTriggers', 'workflowParallelBranches', 'workflowFreeCanvas', 'workflowSmartListConditions',
  'workflowEmailAttachments', 'workflowSmsMediaFiles', 'workflowWebhookRetry', 'workflowSocialSteps', 'workflowCallOptions',
  'workflowVerifyEmail', 'workflowAuditReport', 'workflowSheetsOps', 'workflowPerWorkflowSettings', 'workflowMessageStats',
  'workflowRouterMerge', 'customWebhook', 'workflowRouter', 'workflowCommentRecipes', 'workflowSmsMedia', 'workflowStickyNotes'];
before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { for (const f of FLAGS) config.crm[f] = false; await closePool(); });
beforeEach(async () => { await resetTables(); for (const f of FLAGS) config.crm[f] = false; });
const on = (...fs) => { for (const f of fs) config.crm[f] = true; };

async function tenant(email) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: `WS ${email}` });
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Brand', `${email.split('@')[0]}.example`]);
  const projectId = Number(p.insertId);
  const scope = { workspaceId, projectId, userId, role: 'owner', customUrl: true };
  const contact = (name, email2, extra = {}) => tx((db) => createContact(db, scope, { name, email: email2, ...extra }));
  const flow = async (name, trigger, flowSteps, extra = {}) => {
    const { id } = await wf.createWorkflow(scope, { name });
    await wf.saveDraft(scope, { workflow_id: id, definition: { trigger, steps: flowSteps, ...extra } });
    await wf.publish(scope, { workflow_id: id });
    return id;
  };
  const draftOf = async (id) => JSON.parse((await one('SELECT draft_definition FROM crm_workflows WHERE id=?', [id])).draft_definition);
  const event = (type, cid, payload = {}) => q('INSERT INTO crm_workflow_events (workspace_id, project_id, event_type, contact_id, payload) VALUES (?,?,?,?,?)', [workspaceId, projectId, type, cid, JSON.stringify(payload)]);
  const run = (extra = {}) => ({ id: 1, seq: 0, workspace_id: workspaceId, project_id: projectId, workflow_id: 5, contact_id: null, company_id: null, record_id: null, context: '{}', ...extra });
  const go = (r, type, cfg, { dry = false, id = 's1', defSteps = null } = {}) => tx((db) => wf.executeStep(db, scope, r, { id, type, config: cfg }, { steps: defSteps || [{ id, type, config: cfg }, { id: 'y' }, { id: 'n' }] }, { dry }));
  return { workspaceId, projectId, userId, scope, contact, flow, draftOf, event, run, go };
}
const count = async (sql, args = []) => Number((await one(sql, args)).n);
const tagsOf = async (cid) => (await q('SELECT tag FROM crm_contact_tags WHERE contact_id=? ORDER BY tag', [cid])).map((r) => r.tag);
const dbShim = { get: (sql, a) => one(sql, a), all: (sql, a) => q(sql, a), run: (sql, a) => q(sql, a) };

// ---------- D-A3-001/002: several triggers, one start step each ----------
test('multi-triggers: flag off drops them at save; flag on saves, indexes at publish and enrolls at the start step', async () => {
  const a = await tenant('r1-trig@example.com');
  const def = { trigger: { type: 'contact_tag', filters: { tag: 'hot' } },
    steps: [{ id: 's1', type: 'add_contact_tag', config: { tag: 'primary' }, next: 'end' }, { id: 's2', type: 'add_contact_tag', config: { tag: 'extra' }, next: 'end' }],
    triggers: [{ name: 'Made', type: 'contact_created', filters: {}, start_step: 's2' }] };
  const { id: wOff } = await wf.createWorkflow(a.scope, { name: 'Off' });
  await wf.saveDraft(a.scope, { workflow_id: wOff, definition: def });
  assert.equal((await a.draftOf(wOff)).triggers, undefined, 'flag off: a new trigger list is dropped');

  on('workflowMultiTriggers');
  const wid = await a.flow('Multi', def.trigger, def.steps, { triggers: def.triggers });
  const saved = await a.draftOf(wid);
  assert.equal(saved.triggers.length, 1);
  assert.equal(saved.triggers[0].start_step, 's2');
  const idx = await q('SELECT trigger_type FROM crm_workflow_trigger_index WHERE workflow_id=? ORDER BY trigger_type', [wid]);
  assert.deepEqual(idx.map((r) => r.trigger_type), ['contact_created', 'contact_tag'], 'publish wrote one index row per trigger type');

  const c = await a.contact('New Ned', 'ned@example.com');
  await a.event('contact_created', c.id, {});
  const d = await wf.dispatch(a.workspaceId);
  assert.equal(d.enrolled, 1);
  const runs = await q('SELECT id FROM crm_workflow_runs WHERE workflow_id=?', [wid]);
  assert.equal(runs.length, 1);
  await wf.advance(runs[0].id);
  assert.deepEqual(await tagsOf(c.id), ['extra'], 'the run started at the extra trigger start step, not the first step');

  const c2 = await a.contact('Hot Hana', 'hana@example.com');
  await a.event('contact_tag', c2.id, { tag: 'hot' });
  await wf.dispatch(a.workspaceId);
  const runs2 = await q('SELECT id FROM crm_workflow_runs WHERE workflow_id=? AND contact_id=?', [wid, c2.id]);
  assert.equal(runs2.length, 1, 'the primary trigger still enrolls once');
  await wf.advance(runs2[0].id);
  assert.deepEqual(await tagsOf(c2.id), ['primary']);
});

// ---------- GHL-407 + D-A3-035: smart-list and contact-field trigger filters; the smart-list condition ----------
test('smart-list filters: a trigger can require list membership; If/Else can ask the same question', async () => {
  const a = await tenant('r1-list@example.com');
  const list = await depth.saveSmartList(a.scope, { name: 'VIPs', filters: { tag: 'vip' } });
  const member = await a.contact('Vip Vic', 'vic@example.com');
  await q('INSERT INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [a.workspaceId, member.id, 'vip']);
  const plain = await a.contact('Plain Pam', 'pam@example.com');

  on('workflowSmartListConditions');
  const wid = await a.flow('VIP only', { type: 'contact_created', filters: { smart_list: String(list.id) } },
    [{ id: 's1', type: 'add_contact_tag', config: { tag: 'welcomed' }, next: 'end' }]);
  await a.event('contact_created', member.id, {});
  await a.event('contact_created', plain.id, {});
  const d = await wf.dispatch(a.workspaceId);
  assert.equal(d.enrolled, 1, 'only the list member enrolls');
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=? AND contact_id=?', [wid, member.id]), 1);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE workflow_id=? AND contact_id=?', [wid, plain.id]), 0);

  // the same test inside a run (D-A3-035): member -> then path, non-member -> else path
  const rM = a.run({ contact_id: member.id });
  const yes = await a.go(rM, 'if_else', { field: 'smart_list', op: 'has', value: String(list.id), then: 'y', else: 'n' });
  assert.equal(yes.next, 'y');
  const no = await a.go(a.run({ contact_id: plain.id }), 'if_else', { field: 'smart_list', op: 'has', value: String(list.id), then: 'y', else: 'n' });
  assert.equal(no.next, 'n');
  // flag off: the condition is inert (never true), exactly as before the batch
  config.crm.workflowSmartListConditions = false;
  const off = await a.go(rM, 'if_else', { field: 'smart_list', op: 'has', value: String(list.id), then: 'y', else: 'n' });
  assert.equal(off.next, 'n');
});

// ---------- D-A3-003/004: parallel branches and the test-run default path ----------
test('parallel branch: a child run walks the detached chain beside the parent; a test run follows the default path', async () => {
  const a = await tenant('r1-branch@example.com');
  const c = await a.contact('Branch Beth', 'beth@example.com', { city: 'Richmond' });
  const branchSteps = [
    { id: 's1', type: 'if_else', config: { field: 'city', op: 'eq', value: 'Richmond', then: 's2', else: 's2', parallel: 'yes', branch_to: 's3', default_to: 's2' }, next: 's2' },
    { id: 's2', type: 'add_contact_tag', config: { tag: 'main-path' }, next: 'end' },
    { id: 's3', type: 'add_contact_tag', config: { tag: 'branch-path' }, next: 'end' },
  ];
  // flag off: the branch marks are dropped at save and no child ever spawns
  const wOff = await a.flow('No branch', { type: 'contact_tag', filters: { tag: 'go' } }, branchSteps);
  await a.event('contact_tag', c.id, { tag: 'go' });
  await wf.dispatch(a.workspaceId);
  const offRuns = await q('SELECT id FROM crm_workflow_runs WHERE workflow_id=?', [wOff]);
  await wf.advance(offRuns[0].id);
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_workflow_runs WHERE parent_run_id=?', [offRuns[0].id]), 0);
  assert.deepEqual(await tagsOf(c.id), ['main-path']);

  on('workflowParallelBranches');
  const wid = await a.flow('Branch', { type: 'contact_tag', filters: { tag: 'go2' } }, branchSteps);
  const c2 = await a.contact('Branch Bob', 'bob@example.com', { city: 'Richmond' });
  await a.event('contact_tag', c2.id, { tag: 'go2' });
  await wf.dispatch(a.workspaceId);
  const runs = await q('SELECT id FROM crm_workflow_runs WHERE workflow_id=?', [wid]);
  assert.equal(runs.length, 1);
  await wf.advance(runs[0].id);
  const child = await one('SELECT * FROM crm_workflow_runs WHERE parent_run_id=?', [runs[0].id]);
  assert.ok(child, 'the branch spawned a child run');
  assert.equal(child.event_key, `b:${runs[0].id}:s1`);
  assert.equal(child.current_step, 's3');
  await wf.advance(child.id);
  assert.deepEqual(await tagsOf(c2.id), ['branch-path', 'main-path'], 'both paths ran for the same contact');

  // a test run follows the default path and writes nothing (D-A3-004)
  const sim = await wf.simulate(a.scope, { workflow_id: wid, contact_id: c2.id });
  assert.equal(sim.writes, 0);
  assert.ok(sim.trace.some((t) => t.step === 's2'), 'the simulation walked the default path');
  assert.equal(sim.trace.some((t) => t.step === 's3'), false, 'a test run never walks the branch chain');
});

// ---------- GHL-403: per-workflow settings ----------
test('per-workflow settings: kept at save only while the flag is on', async () => {
  const a = await tenant('r1-settings@example.com');
  const def = { trigger: { type: 'contact_created', filters: {} }, steps: [{ id: 's1', type: 'add_contact_tag', config: { tag: 'x' } }],
    settings: { time_zone: 'America/Chicago', from_name: 'The Shop', from_email: 'shop@example.com', mark_read: 'yes' } };
  const { id: wOff } = await wf.createWorkflow(a.scope, { name: 'Off' });
  await wf.saveDraft(a.scope, { workflow_id: wOff, definition: def });
  assert.equal((await a.draftOf(wOff)).settings, undefined, 'flag off: new settings are dropped');
  on('workflowPerWorkflowSettings');
  const { id: wOn } = await wf.createWorkflow(a.scope, { name: 'On' });
  await wf.saveDraft(a.scope, { workflow_id: wOn, definition: def });
  const saved = (await a.draftOf(wOn)).settings;
  assert.equal(saved.time_zone, 'America/Chicago');
  assert.equal(saved.from_name, 'The Shop');
  assert.equal(saved.from_email, 'shop@example.com');
  const bad = { ...def, settings: { time_zone: 'Not/AZone' } };
  await assert.rejects(() => wf.saveDraft(a.scope, { workflow_id: wOn, definition: bad }), /time zone/i);
});

// ---------- D-A3-061: email attachments + Send test to me; D-A3-062: SMS media files ----------
test('email attachments: a library file lands on the draft message; nothing is sent', async () => {
  const a = await tenant('r1-attach@example.com');
  const c = await a.contact('Mail Mia', 'mia@example.com');
  const media = await q("INSERT INTO crm_media (workspace_id, project_id, kind, filename, mime, bytes, sha256, storage_key) VALUES (?,?, 'file', ?, 'application/pdf', 1234, ?, 'test/key1')", [a.workspaceId, a.projectId, 'quote.pdf', 'a'.repeat(64)]);
  const mediaId = Number(media.insertId);
  const run = a.run({ contact_id: c.id });
  // flag off: the attachments line is not honoured
  const off = await a.go(run, 'draft_email', { subject: 'Hi', body: 'Hello', attachments: `media:${mediaId}` });
  assert.equal(await count('SELECT COUNT(*) AS n FROM crm_message_files WHERE workspace_id=?', [a.workspaceId]), 0, JSON.stringify(off));
  on('workflowEmailAttachments');
  const res = await a.go(run, 'draft_email', { subject: 'Hi', body: 'Hello', attachments: `media:${mediaId}` });
  assert.notEqual(res.outcome, 'failed', res.detail);
  const files = await q('SELECT name, mime FROM crm_message_files WHERE workspace_id=? AND project_id=?', [a.workspaceId, a.projectId]);
  assert.equal(files.length, 1);
  assert.equal(files[0].name, 'quote.pdf');
  const msgs = await q('SELECT status FROM crm_messages WHERE workspace_id=? AND project_id=?', [a.workspaceId, a.projectId]);
  assert.ok(msgs.length >= 1);
  assert.ok(msgs.every((m) => !['sent', 'queued', 'sending'].includes(m.status)), 'sending stays off: the message is a draft');
  // a media id that is not in this project fails the step instead of attaching someone else's file
  const bad = await a.go(run, 'draft_email', { subject: 'Hi', body: 'Hello', attachments: 'media:99999' });
  assert.equal(bad.outcome, 'skipped');
  assert.match(bad.detail, /was not found/);
});

test('send test to me: refused while its flag is off', async () => {
  const a = await tenant('r1-testmail@example.com');
  const { id } = await wf.createWorkflow(a.scope, { name: 'T' });
  await wf.saveDraft(a.scope, { workflow_id: id, definition: { trigger: { type: 'contact_created', filters: {} }, steps: [{ id: 's1', type: 'draft_email', config: { subject: 'Hi', body: 'Body' } }] } });
  await assert.rejects(() => wf.sendStepTest(a.scope, { workflow_id: id, step_id: 's1' }), (e) => e.statusCode === 409);
});

test('SMS media files: a PDF blocks the draft, a PNG rides along as media:<id>, still a draft', async () => {
  const a = await tenant('r1-smsmedia@example.com');
  const c = await a.contact('Tex Ted', 'ted@example.com', { phone: '+15555550123' });
  const pdf = await q("INSERT INTO crm_media (workspace_id, project_id, kind, filename, mime, bytes, sha256, storage_key) VALUES (?,?, 'file', ?, 'application/pdf', 100, ?, 'test/k2')", [a.workspaceId, a.projectId, 'doc.pdf', 'b'.repeat(64)]);
  const png = await q("INSERT INTO crm_media (workspace_id, project_id, kind, filename, mime, bytes, sha256, storage_key) VALUES (?,?, 'image', ?, 'image/png', 100, ?, 'test/k3')", [a.workspaceId, a.projectId, 'pic.png', 'c'.repeat(64)]);
  const run = a.run({ contact_id: c.id });
  on('workflowSmsMedia', 'workflowSmsMediaFiles');
  const bad = await a.go(run, 'draft_sms', { body: 'hi', media: `media:${Number(pdf.insertId)}` });
  assert.equal(bad.outcome, 'skipped', bad.detail);
  assert.match(bad.detail, /JPEG, PNG or GIF/);
  const good = await a.go(run, 'draft_sms', { body: 'hi', media: `media:${Number(png.insertId)}` });
  assert.equal(good.outcome, 'blocked', good.detail); // the draft is made; the outcome is the send's: blocked, sending is off
  const m = await one('SELECT status, media_urls FROM crm_messages WHERE workspace_id=? AND project_id=? ORDER BY id DESC', [a.workspaceId, a.projectId]);
  assert.ok(m, 'a message was drafted');
  assert.equal(m.status, 'blocked', 'sending is off, so the text lands as a blocked draft');
  assert.ok(String(m.media_urls).includes(`media:${Number(png.insertId)}`), 'the library entry stays a media:<id> until a public file address exists (W5.6)');
});

// ---------- GHL-548: webhook retry + saved credentials ----------
function fakeRequest(failures = 0) {
  const calls = [];
  const fn = (opts, cb) => {
    const req = new EventEmitter();
    req.write = () => {};
    req.destroy = () => {};
    req.end = (body) => {
      calls.push({ method: opts.method, path: opts.path, headers: opts.headers, sentBody: body });
      const status = calls.length <= failures ? 500 : 200;
      setImmediate(() => { const res = new EventEmitter(); res.statusCode = status; res.headers = {}; res.resume = () => {}; res.destroy = () => {}; cb(res); res.emit('close'); });
    };
    return req;
  };
  fn.calls = calls;
  return fn;
}
const PUBLIC = '93.184.216.34';
const hookDef = (stepCfg) => ({ trigger: { type: '', filters: {} }, steps: [{ id: 's1', type: 'webhook_custom_webhook', config: stepCfg }, { id: 's2', type: 'add_note', config: { body: 'hi' } }] });
let hookSeq = 0;
async function hookRun(a, stepCfg) {
  const wid = (await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'published','{}','manual')", [a.workspaceId, a.projectId, 'Hooks'])).insertId;
  const vid = (await q('INSERT INTO crm_workflow_versions (workspace_id, project_id, workflow_id, version, definition) VALUES (?,?,?,1,?)', [a.workspaceId, a.projectId, wid, JSON.stringify(hookDef(stepCfg))])).insertId;
  const c = await a.contact('Hook Hank', `hank${++hookSeq}@example.com`); // one contact per hook run: createContact refuses a second use of an email in the project
  const rid = (await q("INSERT INTO crm_workflow_runs (workspace_id, project_id, workflow_id, version_id, contact_id, event_key, trigger_type, status, context) VALUES (?,?,?,?,?,?,'manual','active','{}')", [a.workspaceId, a.projectId, wid, vid, c.id, `t:${wid}:${c.id}:hook`])).insertId;
  return { wid, vid, rid };
}

test('webhook retry and credential: three tries, the saved header added at send time, the secret nowhere else', async () => {
  const a = await tenant('r1-hook@example.com');
  on('customWebhook');
  const saved = await tx((db) => r1.saveCredential(db, a.scope, { name: 'Hook key', kind: 'bearer', secret: 'tok-secret-123' }));
  assert.equal(saved.ok, true);
  assert.equal(saved.mask, '••••-123');
  const creds = await tx((db) => r1.listCredentials(db, a.scope));
  assert.equal(creds.length, 1);
  assert.equal(JSON.stringify(creds).includes('tok-secret-123'), false, 'the list never carries the secret');
  const row = await one('SELECT sealed FROM crm_workflow_credentials WHERE workspace_id=?', [a.workspaceId]);
  assert.equal(String(row.sealed).includes('tok-secret-123'), false, 'the stored value is sealed');

  const cfg = { url: 'https://hooks.example.com/in', method: 'POST', body: '{"n":"x"}', retry: 'yes', credential_id: String(creds[0].id) };
  const { rid } = await hookRun(a, cfg);
  // flag off: one attempt, no credential header
  const reqOff = fakeRequest(99);
  const offOut = await wf.runCustomWebhookJob({ workspace_id: a.workspaceId, payload: { runId: rid, stepId: 's1', projectId: a.projectId } }, { lookup: async () => [{ address: PUBLIC, family: 4 }], request: reqOff, sleep: async () => {} });
  assert.equal(offOut.result.attempts, 1);
  assert.equal(reqOff.calls.length, 1);
  assert.equal(reqOff.calls[0].headers.Authorization, undefined);
  // flag on: fails twice, third try lands; the bearer header rides along
  on('workflowWebhookRetry');
  const req = fakeRequest(2);
  const out = await wf.runCustomWebhookJob({ workspace_id: a.workspaceId, payload: { runId: rid, stepId: 's1', projectId: a.projectId } }, { lookup: async () => [{ address: PUBLIC, family: 4 }], request: req, sleep: async () => {} });
  assert.equal(out.result.ok, true, JSON.stringify(out.result));
  assert.equal(out.result.attempts, 3);
  assert.equal(req.calls.length, 3);
  assert.equal(req.calls[0].headers.Authorization, 'Bearer tok-secret-123');
  // a credential that is gone stops the send before any request
  const gone = await hookRun(a, { ...cfg, credential_id: '99999' });
  const reqGone = fakeRequest(0);
  const outGone = await wf.runCustomWebhookJob({ workspace_id: a.workspaceId, payload: { runId: gone.rid, stepId: 's1', projectId: a.projectId } }, { lookup: async () => [{ address: PUBLIC, family: 4 }], request: reqGone, sleep: async () => {} });
  assert.equal(outGone.result.ok, false);
  assert.match(outGone.result.error, /credential/);
  assert.equal(reqGone.calls.length, 0);
});

// ---------- D-A3-052 / D-A3-055: Verify Email and Generate Marketing Audit Report ----------
test('verify email step: valid takes the then path, invalid the else path, verdict saved on the contact', async () => {
  const a = await tenant('r1-verify@example.com');
  const good = await a.contact('Good Gail', 'gail@example.com');
  const badC = await a.contact('Bad Bill', 'bill@example.com');
  await q("UPDATE crm_contacts SET email='not-an-email' WHERE id=?", [badC.id]); // createContact refuses a bad address (store.js emailOf); a malformed one still lands on file via imports, so set it directly
  badC.email = 'not-an-email';
  await q("INSERT INTO crm_custom_fields (workspace_id, project_id, object_type, field_key, label, field_type) VALUES (?,?, 'contact', 'email_verification', 'Email verification', 'text')", [a.workspaceId, a.projectId]);
  const runG = a.run({ contact_id: good.id });
  const off = await a.go(runG, 'verify_email', { then: 'y', else: 'n' });
  assert.equal(off.outcome, 'blocked');
  on('workflowVerifyEmail');
  const v = await a.go(runG, 'verify_email', { then: 'y', else: 'n', out: 'email_check' });
  assert.equal(v.outcome, 'branch');
  assert.equal(v.next, 'y');
  const savedV = await one("SELECT v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE f.field_key='email_verification' AND v.record_id=?", [good.id]);
  assert.equal(savedV.value_text, 'valid');
  const vBad = await a.go(a.run({ contact_id: badC.id }), 'verify_email', { then: 'y', else: 'n' });
  assert.equal(vBad.next, 'n');
});

test('audit report step: queues the site audit and writes the newest finished score back', async () => {
  const a = await tenant('r1-audit@example.com');
  const c = await a.contact('Audit Amy', 'amy@example.com');
  const run = a.run({ contact_id: c.id });
  const off = await a.go(run, 'generate_audit_report', {});
  assert.equal(off.outcome, 'blocked');
  on('workflowAuditReport');
  await q('INSERT INTO crm_custom_values (workspace_id, project_id, value_key, label, value_text) VALUES (?,?,?,?,?)', [a.workspaceId, a.projectId, 'audit_report_url', 'Audit report', '']);
  await q('INSERT INTO crm_custom_values (workspace_id, project_id, value_key, label, value_text) VALUES (?,?,?,?,?)', [a.workspaceId, a.projectId, 'audit_score', 'Audit score', '']);
  await q("INSERT INTO crawls (workspace_id, project_id, state, health_score) VALUES (?,?, 'done', 87)", [a.workspaceId, a.projectId]);
  const res = await a.go(run, 'generate_audit_report', { out_url: 'audit_link', out_score: 'audit_pts' });
  assert.equal(res.outcome, 'ok', res.detail);
  assert.equal(await count("SELECT COUNT(*) AS n FROM jobs WHERE type='site_audit' AND workspace_id=?", [a.workspaceId]), 1);
  const score = await one("SELECT value_text FROM crm_custom_values WHERE workspace_id=? AND value_key='audit_score'", [a.workspaceId]);
  assert.equal(score.value_text, '87');
});

// ---------- D-A3-065: Sheets many-ops are gated and validated ----------
test('sheets many-ops: the new operations need their flag and their inputs', async () => {
  const stepOf = (cfg) => ({ id: 's1', type: 'google_sheets', config: { spreadsheet_id: 'test-sheet-1234567890ab', sheet: 'Leads', ...cfg } }); // an id in the real format: SHEET_ID wants 20-100 word characters
  assert.ok(steps.extraConfigErrors(stepOf({ op: 'append_many', rows: 'a,b' }), 'Sheets').some((e) => /CRM_WORKFLOW_SHEETS_OPS/.test(e)), 'flag off: append many is refused');
  on('workflowSheetsOps');
  assert.ok(steps.extraConfigErrors(stepOf({ op: 'append_many' }), 'Sheets').some((e) => /rows/i.test(e)), 'no rows typed: refused');
  assert.deepEqual(steps.extraConfigErrors(stepOf({ op: 'append_many', rows: 'a,b\nc,d' }), 'Sheets'), []);
  assert.ok(steps.extraConfigErrors(stepOf({ op: 'lookup_many', match_column: 'A' }), 'Sheets').some((e) => /match values/i.test(e)));
  assert.deepEqual(steps.extraConfigErrors(stepOf({ op: 'delete_row', row_number: '3' }), 'Sheets'), []);
});

// ---------- GHL-536/537/543/544/545: the social steps are real but send nothing with the gates closed ----------
test('social steps: with the gates closed they block and no message is sent or queued', async () => {
  const a = await tenant('r1-social@example.com');
  const c = await a.contact('Social Sue', 'sue@example.com');
  const run = a.run({ contact_id: c.id });
  // the DM steps act in an existing conversation and the comment reply needs the comment that started the run;
  // without those the steps honestly skip — so set them up, and what stops every step below is the closed gate
  await q('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [a.workspaceId, a.projectId, c.id, 'fb']);
  await q('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [a.workspaceId, a.projectId, c.id, 'ig']);
  const commentRun = a.run({ contact_id: c.id, context: JSON.stringify({ comment_id: 'cmt-1' }) });
  on('workflowSocialSteps');
  const dm = await a.go(run, 'messenger', { text: 'Hello there' });
  assert.equal(dm.outcome, 'blocked', dm.detail);
  const ig = await a.go(run, 'instagram_dm', { text: 'Hello there' });
  assert.equal(ig.outcome, 'blocked', ig.detail);
  const inter = await a.go(run, 'facebook_interactive_messenger', { text: 'Pick one', buttons: 'Yes | yes | n' });
  assert.equal(inter.outcome, 'blocked', inter.detail);
  const reply = await a.go(commentRun, 'reply_in_comments', { text: 'Thanks!' });
  assert.equal(reply.outcome, 'blocked', reply.detail);
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND status IN ('sent','queued','sending')", [a.workspaceId]), 0);
});

// ---------- GHL-401: per-workflow message stats ----------
test('message stats: counts come from the messages this workflow stamped', async () => {
  const a = await tenant('r1-stats@example.com');
  const c = await a.contact('Stats Stan', 'stan@example.com');
  const wid = await a.flow('Stats', { type: 'contact_created', filters: {} }, [{ id: 's1', type: 'add_contact_tag', config: { tag: 'x' }, next: 'end' }]);
  await a.event('contact_created', c.id, {});
  await wf.dispatch(a.workspaceId);
  const runRow = await one('SELECT id FROM crm_workflow_runs WHERE workflow_id=?', [wid]);
  const conv = await q('INSERT INTO crm_conversations (workspace_id, project_id, contact_id, channel) VALUES (?,?,?,?)', [a.workspaceId, a.projectId, c.id, 'email']);
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, direction, channel, body, status, workflow_run_id, opened_at) VALUES (?,?,?,'outbound','email','','delivered',?, NOW())", [a.workspaceId, a.projectId, conv.insertId, runRow.id]);
  await q("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, direction, channel, body, status) VALUES (?,?,?,'inbound','email','','received')", [a.workspaceId, a.projectId, conv.insertId]);
  const s = await r1.workflowMessageStats(dbShim, a.scope, wid);
  assert.deepEqual(s, { sent: 1, delivered: 1, opened: 1, clicked: 0, replied: 1 });
  const listOff = await wf.listWorkflows(a.scope);
  assert.equal(listOff.find((w) => w.id === wid).message_stats, undefined, 'flag off: the list carries no stats');
  on('workflowMessageStats');
  const listOn = await wf.listWorkflows(a.scope);
  assert.deepEqual(listOn.find((w) => w.id === wid).message_stats, s);
});

// ---------- D-A3-051: router merge values and the third check ----------
test('router: merge values fill at run time; the third check counts only with its flag', async () => {
  const a = await tenant('r1-router@example.com');
  const c = await a.contact('Router Ruth', 'ruth@example.com', { company: 'Richmond' }); // 'company' is a core contact field (condition() and {{contact.*}} both read it); there is no core 'city'
  const run = a.run({ contact_id: c.id });
  on('workflowRouter', 'workflowRouterMerge'); // merge-filled values are the CRM_WORKFLOW_ROUTER_MERGE feature, like the third check
  const mergeCfg = { r1_field: 'company', r1_op: 'eq', r1_value: '{{contact.company}}', r1_then: 'y', else: 'n' };
  const m = await a.go(run, 'router', mergeCfg, { defSteps: [{ id: 's1', type: 'router', config: mergeCfg }, { id: 'y' }, { id: 'n' }] });
  assert.equal(m.next, 'y', 'the value was filled from the contact before the check');
  const thirdCfg = { r1_field: 'company', r1_op: 'eq', r1_value: 'Nowhere', r1_field2: 'company', r1_op2: 'eq', r1_value2: 'Nowhere', r1_join2: 'or', r1_field3: 'company', r1_op3: 'eq', r1_value3: 'Richmond', r1_join3: 'or', r1_then: 'y', else: 'n' };
  config.crm.workflowRouterMerge = false;
  const twoOnly = await a.go(run, 'router', thirdCfg, { defSteps: [{ id: 's1', type: 'router', config: thirdCfg }, { id: 'y' }, { id: 'n' }] });
  assert.equal(twoOnly.next, 'n', 'flag off: the third check is not matched');
  on('workflowRouterMerge');
  const three = await a.go(run, 'router', thirdCfg, { defSteps: [{ id: 's1', type: 'router', config: thirdCfg }, { id: 'y' }, { id: 'n' }] });
  assert.equal(three.next, 'y', 'flag on: the third check holds the rule');
});

// ---------- D-A3-009/006: the free canvas ----------
test('free canvas: tidy lays out a grid, sticky positions are kept, the model carries the stickies', async () => {
  const a = await tenant('r1-canvas@example.com');
  on('workflowStickyNotes'); // stickies are the W4.4 feature (kept only while its flag is on); R1 adds their positions
  const { id } = await wf.createWorkflow(a.scope, { name: 'Canvas' });
  await wf.saveDraft(a.scope, { workflow_id: id, definition: { trigger: { type: 'contact_created', filters: {} },
    steps: [{ id: 's1', type: 'add_contact_tag', config: { tag: 'a' } }, { id: 's2', type: 'add_contact_tag', config: { tag: 'b' } }],
    stickies: [{ id: 'n1', text: 'Remember this', color: 'yellow' }] } });
  const w = await wf.readWorkflow(a.scope, id);
  const offModel = await wf.canvasFor(a.scope, w);
  assert.equal(offModel.free_canvas, undefined, 'flag off: no free-canvas model');
  on('workflowFreeCanvas');
  const tidy = await wf.saveCanvas(a.scope, { workflow_id: id, revision: w.revision, tidy: '1' });
  const layout = JSON.parse((await one('SELECT canvas_layout FROM crm_workflows WHERE id=?', [id])).canvas_layout);
  assert.deepEqual(layout.s1, { x: 40, y: 40 });
  assert.deepEqual(layout.s2, { x: 340, y: 40 });
  assert.ok(tidy.revision !== undefined);
  const w2 = await wf.readWorkflow(a.scope, id);
  await wf.saveCanvas(a.scope, { workflow_id: id, revision: w2.revision, positions: { s1: { x: 500, y: 300 } }, sticky_positions: { n1: { x: 700, y: 90 } } });
  const draft = await a.draftOf(id);
  assert.deepEqual(draft.stickies[0].x, 700);
  assert.deepEqual(draft.stickies[0].y, 90);
  const model = await wf.canvasFor(a.scope, await wf.readWorkflow(a.scope, id));
  assert.equal(model.free_canvas, true);
  assert.deepEqual(model.stickies[0], { id: 'n1', text: 'Remember this', color: 'yellow', x: 700, y: 90 });
  assert.deepEqual({ x: model.nodes[0].x, y: model.nodes[0].y }, { x: 500, y: 300 });
});

// ---------- D-A3-048: the comment recipes gained the Meta steps ----------
test('comment recipes: the Facebook draft replies in the comments; the Instagram draft asks with a button', async () => {
  const a = await tenant('r1-recipes@example.com');
  on('workflowCommentRecipes');
  const fb = await wf.createFromRecipe(a.scope, { recipe: 'fb_comment_keyword_tag' });
  const fbDef = await a.draftOf(fb.id);
  assert.ok(fbDef.steps.some((s) => s.type === 'reply_in_comments'), 'the Facebook recipe carries Reply in Comments');
  const ig = await wf.createFromRecipe(a.scope, { recipe: 'ig_comment_keyword_tag' });
  const igDef = await a.draftOf(ig.id);
  assert.ok(igDef.steps.some((s) => s.type === 'instagram_interactive_messenger'), 'the Instagram recipe carries the interactive message');
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_workflows WHERE status='published'"), 0, 'recipes load as drafts only');
  assert.equal(await count("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND status IN ('sent','queued','sending')", [a.workspaceId]), 0);
});
