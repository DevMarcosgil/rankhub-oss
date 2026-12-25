// test/ghl-batch-r1.pure.test.js - GHL Batch R1 (25 workflow rows: W4.3, W4.4, W4.5, W4.6 remainders).
// No database, no network: the pure rules only - trigger cleaning, branch keys, canvas positions, attachment
// parsing and download, media validation (against a stub db), credential masking, the email verdict, router
// checks and interactive buttons. Every R1 flag defaults OFF; the gates are asserted by toggling config.
// Run: node scripts/quiet.mjs -- node --test test/ghl-batch-r1.pure.test.js
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const { config } = await import('../src/config.js');
const r1 = await import('../src/crm/workflow-r1.js');

const R1_KEYS = ['workflowMultiTriggers', 'workflowParallelBranches', 'workflowFreeCanvas', 'workflowSmartListConditions', 'workflowEmailAttachments', 'workflowSmsMediaFiles', 'workflowWebhookRetry', 'workflowSocialSteps', 'workflowCallOptions', 'workflowVerifyEmail', 'workflowAuditReport', 'workflowSheetsOps', 'workflowPerWorkflowSettings', 'workflowMessageStats', 'workflowRouterMerge'];
after(() => { for (const k of R1_KEYS) config.crm[k] = false; });

// ---------- flags: every R1 flag defaults off ----------
test('R1 flags: all fifteen default off', () => {
  for (const k of R1_KEYS) assert.equal(config.crm[k], false, k);
  assert.equal(r1.r1On('workflowMultiTriggers'), false);
  config.crm.workflowMultiTriggers = true;
  assert.equal(r1.r1On('workflowMultiTriggers'), true);
  config.crm.workflowMultiTriggers = false;
});

// ---------- D-A3-001/002: extra triggers ----------
const TRIG_DEF = { trigger: { type: 'form_submitted', filters: {} }, triggers: [
  { name: 'VIP tag', type: 'tag_added', filters: { tag: 'vip' }, start_step: 's2' },
  { name: 'bad', type: 'not a type', filters: {} },
  { name: 'paid', type: 'payment_received', filters: {}, start_step: 'gone' },
] };
const STEP_IDS = new Set(['s1', 's2', 's3']);

test('cleanTriggers: flag off drops a new list and keeps a stored one untouched', () => {
  assert.deepEqual(r1.cleanTriggers(TRIG_DEF, STEP_IDS), []);
  assert.deepEqual(r1.cleanTriggers(TRIG_DEF, STEP_IDS, { kept: true }), TRIG_DEF.triggers, 'kept = the raw stored list, unfiltered');
});

test('cleanTriggers: flag on cleans types, filters and start steps', () => {
  config.crm.workflowMultiTriggers = true;
  const kept = r1.cleanTriggers(TRIG_DEF, STEP_IDS);
  config.crm.workflowMultiTriggers = false;
  assert.equal(kept.length, 2, 'the malformed type is dropped');
  assert.equal(kept[0].start_step, 's2');
  assert.equal(kept[1].start_step, '', 'a start step that is not a step of the workflow is cleared');
  assert.deepEqual(kept[0].filters, { tag: 'vip' });
});

test('triggerEntries: extras join only while the flag is on', () => {
  assert.equal(r1.triggerEntries(TRIG_DEF).length, 1);
  config.crm.workflowMultiTriggers = true;
  const e = r1.triggerEntries(TRIG_DEF);
  config.crm.workflowMultiTriggers = false;
  assert.equal(e.length, 4, 'the primary plus every saved extra (the saved list was cleaned at save time)');
  assert.equal(e[0].type, 'form_submitted');
  assert.equal(e[0].start_step, '');
  assert.equal(e[1].start_step, 's2');
});

// ---------- D-A3-003: parallel branch keys ----------
test('branch steps: parallel yes plus a branch target, and only with the flag on', () => {
  assert.equal(r1.branchChildKey(5, 'br'), 'b:5:br');
  const step = { type: 'if_else', config: { parallel: 'yes', branch_to: 's9' } };
  assert.equal(r1.isBranchStep(step), false, 'flag off: never a branch');
  config.crm.workflowParallelBranches = true;
  assert.equal(r1.isBranchStep(step), true);
  assert.equal(r1.isBranchStep({ type: 'if_else', config: { parallel: 'yes' } }), false, 'no branch target');
  assert.equal(r1.isBranchStep({ type: 'if_else', config: { parallel: 'no', branch_to: 's9' } }), false);
  config.crm.workflowParallelBranches = false;
});

// ---------- D-A3-006/009: canvas positions ----------
test('cleanPosition clamps to the board; tidyLayout is a fixed grid', () => {
  assert.deepEqual(r1.cleanPosition({ x: '12.6', y: -3 }), { x: 13, y: 0 });
  assert.deepEqual(r1.cleanPosition({ x: 99999, y: 5 }), { x: 4000, y: 5 });
  assert.equal(r1.cleanPosition({ x: 'nope', y: 5 }), null);
  assert.equal(r1.cleanPosition(null), null);
  const layout = r1.tidyLayout([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }]);
  assert.deepEqual(layout.a, { x: 40, y: 40 });
  assert.deepEqual(layout.b, { x: 340, y: 40 });
  assert.deepEqual(layout.d, { x: 40, y: 200 });
});

// ---------- D-A3-061: email attachments ----------
test('parseAttachments: https addresses and media ids only, five at most', () => {
  const out = r1.parseAttachments('https://example.com/a.pdf, media:12\nhttps://example.com/b.png');
  assert.equal(out.error, '');
  assert.deepEqual(out.list, [{ kind: 'url', url: 'https://example.com/a.pdf' }, { kind: 'media', id: 12 }, { kind: 'url', url: 'https://example.com/b.png' }]);
  assert.match(r1.parseAttachments('ftp://x/y.pdf').error, /not an https link/);
  assert.match(r1.parseAttachments('media:0').error, /not an https link/);
  assert.equal(r1.parseAttachments(Array(7).fill('https://e.com/a.pdf').join(',')).list.length, 5, 'extra lines are cut, not attached');
  assert.deepEqual(r1.parseAttachments(''), { list: [], error: '' });
});

test('downloadUrlAttachment: https only, size cap, errors come back as values', async () => {
  assert.match((await r1.downloadUrlAttachment('http://example.com/a.pdf', { fetchFn: async () => { throw new Error('must not fetch'); } })).error, /must be https/);
  assert.match((await r1.downloadUrlAttachment('https://user:pw@example.com/a.pdf', { fetchFn: async () => { throw new Error('must not fetch'); } })).error, /no sign-in/);
  const big = { ok: true, headers: { get: (h) => (h === 'content-length' ? String(11 * 1024 * 1024) : 'application/pdf') }, arrayBuffer: async () => new ArrayBuffer(4) };
  assert.match((await r1.downloadUrlAttachment('https://example.com/big.pdf', { fetchFn: async () => big })).error, /over 10 MB/);
  const small = { ok: true, headers: { get: (h) => (h === 'content-type' ? 'application/pdf' : null) }, arrayBuffer: async () => new TextEncoder().encode('PDF!').buffer };
  const got = await r1.downloadUrlAttachment('https://example.com/a.pdf', { fetchFn: async () => small });
  assert.equal(got.error, undefined);
  assert.equal(got.name, 'a.pdf');
  assert.equal(got.mime, 'application/pdf');
  assert.equal(Buffer.from(got.buffer).toString(), 'PDF!');
});

// ---------- D-A3-062: SMS media files ----------
test('checkMediaEntries: only JPEG/PNG/GIF library files at most 5 MB pass', async () => {
  const rows = new Map([[7, { id: 7, mime: 'image/png', bytes: 100 }], [8, { id: 8, mime: 'application/pdf', bytes: 100 }], [9, { id: 9, mime: 'image/jpeg', bytes: 6 * 1024 * 1024 }]]);
  const db = { get: async (sql, [id]) => rows.get(id) || null };
  const scope = { workspaceId: 1, projectId: 2 };
  assert.deepEqual((await r1.checkMediaEntries(db, scope, ['media:7'])).list, ['media:7']);
  assert.match((await r1.checkMediaEntries(db, scope, ['media:8'])).error, /not a JPEG, PNG or GIF/);
  assert.match((await r1.checkMediaEntries(db, scope, ['media:9'])).error, /over 5 MB/);
  assert.match((await r1.checkMediaEntries(db, scope, ['media:42'])).error, /was not found/);
  assert.deepEqual((await r1.checkMediaEntries(db, scope, ['https://example.com/a.png'])).list, ['https://example.com/a.png'], 'a public address passes through');
});

// ---------- GHL-548: saved webhook credentials ----------
test('credentialMask and credentialHeader: only a tail shows, never the secret', () => {
  assert.equal(r1.credentialMask('bearer', 'supersecretvalue'), '••••alue');
  assert.equal(r1.credentialMask('bearer', 'abc'), '••••');
  assert.equal(r1.credentialMask('basic', 'marcos:pw123'), 'marcos:••••');
  assert.deepEqual(r1.credentialHeader('bearer', 'tok123'), { name: 'Authorization', value: 'Bearer tok123' });
  assert.deepEqual(r1.credentialHeader('basic', 'u:p'), { name: 'Authorization', value: `Basic ${Buffer.from('u:p').toString('base64')}` });
  assert.deepEqual(r1.credentialHeader('apikey', 'k', 'X-Key'), { name: 'X-Key', value: 'k' });
  assert.deepEqual(r1.credentialHeader('apikey', 'k'), { name: 'X-API-Key', value: 'k' });
});

// ---------- D-A3-052: the verify-email verdict ----------
test('verifyEmailVerdict: valid, invalid, risky and missing', async () => {
  assert.equal((await r1.verifyEmailVerdict('person@example.com')).verdict, 'valid');
  assert.equal((await r1.verifyEmailVerdict('not-an-email')).verdict, 'invalid');
  assert.equal((await r1.verifyEmailVerdict('')).verdict, 'missing');
  assert.equal((await r1.verifyEmailVerdict('x@mailinator.com')).verdict, 'risky');
  assert.equal((await r1.verifyEmailVerdict('admin@example.com')).verdict, 'risky');
});

// ---------- D-A3-051: router checks ----------
test('routerRuleChecks: the third check is honoured only with the merge flag on', () => {
  const cfg = { r1_field: 'city', r1_op: 'is', r1_value: '{{contact.city}}', r1_field2: 'state', r1_field3: 'zip', r1_join3: 'or' };
  const off = r1.routerRuleChecks(cfg, 1);
  assert.equal(off.length, 2);
  assert.equal(off[0].value, '{{contact.city}}', 'merge text in a value is kept for the engine to fill');
  config.crm.workflowRouterMerge = true;
  const on = r1.routerRuleChecks(cfg, 1);
  config.crm.workflowRouterMerge = false;
  assert.equal(on.length, 3);
  assert.equal(on[2].join, 'or');
});

// ---------- GHL-543/544: interactive buttons ----------
test('parseInteractiveButtons: Label | id | step lines, three at most', () => {
  const b = r1.parseInteractiveButtons('Yes please | yes | s2\nNo thanks | no |');
  assert.deepEqual(b.options, [{ title: 'Yes please', payload: 'yes' }, { title: 'No thanks', payload: 'no' }]);
  assert.deepEqual(b.targets, { yes: 's2' });
  const bare = r1.parseInteractiveButtons('Tell me more');
  assert.deepEqual(bare.options, [{ title: 'Tell me more', payload: 'tell_me_more' }], 'the id defaults to a slug of the label');
  assert.equal(r1.parseInteractiveButtons('a|1|\nb|2|\nc|3|\nd|4|').options.length, 3);
  assert.deepEqual(r1.parseInteractiveButtons(''), { options: [], targets: {} });
});
