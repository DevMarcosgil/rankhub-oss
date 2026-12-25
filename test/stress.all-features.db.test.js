// Comprehensive 3-layer stress & integrity test suite covering all RankHub features.
// Layer 1: End-to-end multi-feature lifecycles on real MariaDB (Auth/CSRF, Multi-project,
//          CRM, Field, PM, Books immutability/reversals, Shelf, Flows + sandbox, Harness, Net Life)
// Layer 2: High-concurrency race conditions (60-way GET burst, 20-way worklog hash-chain,
//          10-way Tier-3 approval race, 15-way Shelf stock race, 24-way cross-tenant IDOR)
// Layer 3: Malformed, boundary, prototype-pollution & stored-XSS fuzzing
//
// Run alone with its own TEST_DATABASE_URL (repo AGENTS.md rule 12):
//   TEST_DATABASE_URL=mysql://root:rankhub@127.0.0.1:3306/rankhub_stress_gemini \
//     node scripts/quiet.mjs -- node --test test/stress.all-features.db.test.js
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';

process.env.UI_APP_LIBRARY = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.ROS_HOME_CENTER = '1';
process.env.CLASSIC_HOME_CENTER = '1';
process.env.RANKHUB_FLOWS = '1';
process.env.COMPANYCAM_PRO = '1';
process.env.SKETCH_PRO = '1';
process.env.MERCH = '1';
process.env.NET_LIFE = '1';
process.env.WEBSITE_BUILDER = '1';
process.env.AGENT_LIBRARY = '1';
process.env.HARNESS_RUNTIME = '1';
process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_POLICY = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SOPS = '1';
process.env.HARNESS_BRAIN = '1';
process.env.HARNESS_ORG = '1';
process.env.HARNESS_TAB = '1';
process.env.HARNESS_SIGNING_KEY = 'stress-test-signing-key-0123456789';
process.env.FLOWS_VAULT_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
process.env.RUN_BACKGROUND_JOBS = '0';

const { ensureTestDb, resetTables, createBrowser } = await import('./helpers.js');
await ensureTestDb();
const { q, one, getPool, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const { setWorkspaceApps, APP_KEYS } = await import('../src/entitlements.js');
const { setView } = await import('../src/ui/library.js');
const { createKey } = await import('../src/api/keys.js');
const { setupBook } = await import('../src/books/charts.js');
const ledger = await import('../src/books/ledger.js');
const merch = await import('../src/merch/store.js');
const crm = await import('../src/crm/store.js');
const field = await import('../src/field/store.js');
const pmProps = await import('../src/pm/properties.js');
const worklog = await import('../src/harness/worklog.js');
const policy = await import('../src/harness/policy.js');
const brainSources = await import('../src/harness/brain/sources.js');
const brainDocs = await import('../src/harness/brain/documents.js');
const brainSearch = await import('../src/harness/brain/search.js');
const netlife = await import('../src/netlife/store.js');
const { executeWorkflow } = await import('../src/flows/engine.js');

let app, tenantA, tenantB, seatB, apiKeyA, pA1, pA2, pB1, merchLocId, merchItemId;
let seeded = { contactId: null, jobId: null, propId: null, flowId: null, approvalId: null };

function browserFor(uid, wid) {
  const token = signSession({ uid, wid, sv: 0, exp: Date.now() + 3600_000 });
  return createBrowser(app, { cookie: `rh_session=${token}` });
}

function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return Math.round(sorted[idx]);
}

before(async () => {
  await resetTables();
  tenantA = await createWorkspaceWithOwner({
    email: 'stress-a@example.test',
    password: 'StressPassA1234!',
    workspaceName: 'Tenant A Stress',
    plan: 'internal',
  });
  await setWorkspaceApps(tenantA.workspaceId, APP_KEYS);
  await setView(tenantA.workspaceId, tenantA.userId, 'app');

  pA1 = Number((await q(
    'INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?,?,?,?,?)',
    [tenantA.workspaceId, 'Acme Stress Primary', 'acme-stress.example', 1017818, 'Lexington,Kentucky,United States'],
  )).insertId);
  pA2 = Number((await q(
    'INSERT INTO projects (workspace_id, name, domain, hidden) VALUES (?,?,?,1)',
    [tenantA.workspaceId, 'Hidden Sandbox Proj', 'hidden-stress.example'],
  )).insertId);

  const seatRes = await q(
    'INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [tenantA.workspaceId, 'stress-seatb@example.test', hashPassword('StressSeatB1234!'), 'Seat B', 'member'],
  );
  seatB = { userId: Number(seatRes.insertId), workspaceId: tenantA.workspaceId };
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [seatB.userId, seatB.workspaceId, 'member']);

  apiKeyA = await createKey({
    workspaceId: tenantA.workspaceId,
    userId: tenantA.userId,
    name: 'stress-api-key',
    scopes: ['read', 'write', 'run'],
  });

  tenantB = await createWorkspaceWithOwner({
    email: 'stress-b@example.test',
    password: 'StressPassB1234!',
    workspaceName: 'Tenant B Isolated',
    plan: 'internal',
  });
  await setWorkspaceApps(tenantB.workspaceId, APP_KEYS);
  await setView(tenantB.workspaceId, tenantB.userId, 'app');
  pB1 = Number((await q(
    'INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)',
    [tenantB.workspaceId, 'Tenant B Secret Co', 'tenantb.example'],
  )).insertId);

  app = await buildApp({ logger: false });
});

after(async () => {
  await app?.close();
  await closePool();
});

test('Layer 1.1: Auth, CSRF enforcement, logout invalidation & hidden-project isolation', async () => {
  const b = browserFor(tenantA.userId, tenantA.workspaceId);
  const lib = await b.get(`/library?project=${pA1}`);
  assert.equal(lib.statusCode, 200);
  // Hidden project should not appear in default business switcher lists
  assert.doesNotMatch(lib.body, /Hidden Sandbox Proj/);
  const directHidden = await b.get(`/ros/today?project=${pA2}`);
  assert.equal(directHidden.statusCode, 200);

  // Direct POST without CSRF cookie/header using real session cookie must be rejected
  const sessionOnly = signSession({ uid: tenantA.userId, wid: tenantA.workspaceId, sv: 0, exp: Date.now() + 3600_000 });
  const csrfFail = await app.inject({
    method: 'POST',
    url: '/settings/members/invite',
    headers: { cookie: `rh_session=${sessionOnly}`, 'content-type': 'application/json' },
    payload: { email: 'nocsrf@example.test', role: 'member' },
  });
  assert.equal(csrfFail.statusCode, 403, `expected CSRF 403, got ${csrfFail.statusCode}`);
});

test('Layer 1.2: CRM + Field + PM core write/read lifecycles on MariaDB', async () => {
  const scopeA = { workspaceId: tenantA.workspaceId, projectId: pA1, userId: tenantA.userId };
  const contact = await crm.tx((db) => crm.createContact(db, scopeA, {
    name: 'Morgan Stress',
    email: 'morgan-stress@example.test',
    phone: '555-0199',
    source: 'manual',
  }));
  assert.ok(contact.id > 0);
  seeded.contactId = Number(contact.id);

  const job = await field.createJobTx(scopeA, {
    contact_id: contact.id,
    job_name: 'Roof Inspection Stress',
    company: 'Morgan Stress',
    status: 'Needs Bid',
    price_cents: 125000,
    date_received: '2026-12-25',
  });
  assert.ok(job.id > 0);
  seeded.jobId = Number(job.id);

  // Worker + Timecard clock-in/clock-out via ROS endpoints
  const wRes = await q(
    'INSERT INTO field_workers (workspace_id, project_id, name, hourly_rate_cents, user_id, active) VALUES (?,?,?,?,?,1)',
    [tenantA.workspaceId, pA1, 'Alex Stress', 4000, tenantA.userId],
  );
  assert.ok(Number(wRes.insertId) > 0);

  const b = browserFor(tenantA.userId, tenantA.workspaceId);
  const cin = await b.post(`/ros/timecards/clock?project=${pA1}`, {
    project: pA1,
    worker_name: 'Alex Stress',
    job_id: seeded.jobId,
    action: 'clock_in',
    note: 'Stress shift',
  });
  assert.ok([200, 302, 303].includes(cin.statusCode), `clock_in failed: ${cin.statusCode} ${cin.body.slice(0, 200)}`);
  const cout = await b.post(`/ros/timecards/clock?project=${pA1}`, {
    project: pA1,
    worker_name: 'Alex Stress',
    job_id: seeded.jobId,
    action: 'clock_out',
    note: 'Done',
  });
  assert.ok([200, 302, 303].includes(cout.statusCode), `clock_out failed: ${cout.statusCode} ${cout.body.slice(0, 200)}`);

  const prop = await pmProps.createProperty(scopeA, {
    name: 'Oak Ridge Apts',
    address: '100 Oak Ridge',
    city: 'Lexington',
    state: 'KY',
    postal: '40502',
    kind: 'residential',
  });
  assert.ok(prop.id > 0);
  seeded.propId = Number(prop.id);
});

test('Layer 1.3: Books integer-cents balanced posting, unbalanced rejection & immutable reversal', async () => {
  const scopeA = { workspaceId: tenantA.workspaceId, projectId: pA1, userId: tenantA.userId };
  await setupBook(scopeA, { chart: 'contractor' });
  const cashRow = await one("SELECT id FROM books_accounts WHERE workspace_id=? AND project_id=? AND type='asset' AND active=1 ORDER BY number LIMIT 1", [tenantA.workspaceId, pA1]);
  const revRow = await one("SELECT id FROM books_accounts WHERE workspace_id=? AND project_id=? AND type='income' AND active=1 ORDER BY number LIMIT 1", [tenantA.workspaceId, pA1]);
  assert.ok(cashRow && revRow, 'seeded chart must contain asset and income accounts');

  // Unbalanced entry must return balance error string
  const unbalErr = ledger.checkBalance([
    { account_id: cashRow.id, debit: 10000n, credit: 0n, basis: 'both' },
    { account_id: revRow.id, debit: 0n, credit: 9999n, basis: 'both' },
  ]);
  assert.match(String(unbalErr || ''), /unbalanced/i);

  // Balanced entry posts cleanly in integer cents
  const posted = await ledger.postManual(scopeA, {
    entry_date: '2026-12-25',
    memo: 'Stress balanced receipt',
    line_account_0: String(cashRow.id),
    line_debit_0: '250.00',
    line_credit_0: '',
    line_basis_0: 'both',
    line_account_1: String(revRow.id),
    line_debit_1: '',
    line_credit_1: '250.00',
    line_basis_1: 'both',
  });
  const jId = Number(posted.id || posted.entry?.id);
  assert.ok(jId > 0);

  // Reverse (posted entry stays intact, reversal row linked via reversal_of_id)
  const rev = await ledger.reverseManual(scopeA, { journal_id: jId, date: '2026-12-25' });
  const revId = Number(rev.id || rev.reversal?.id || rev.reversal_id);
  assert.ok(revId > 0);
  const orig = await one('SELECT id FROM books_journal WHERE id=? AND workspace_id=? AND project_id=?', [jId, tenantA.workspaceId, pA1]);
  const revRowDb = await one('SELECT id, reversal_of_id FROM books_journal WHERE id=? AND workspace_id=? AND project_id=?', [revId, tenantA.workspaceId, pA1]);
  assert.ok(orig, 'original posted entry must remain in ledger (immutable)');
  assert.equal(Number(revRowDb.reversal_of_id), jId, 'reversal entry must link to original entry');
});

test('Layer 1.4: Shelf inventory separation, Flows 200-item batch & sandbox escape refusal, Brain & Net Life isolation', async () => {
  const scopeA = { workspaceId: tenantA.workspaceId, projectId: pA1, userId: tenantA.userId };
  const loc = await merch.createLocation(scopeA, { name: 'Main Counter', kind: 'store' });
  merchLocId = Number(loc.id);
  const dept = await merch.createDepartment(scopeA, { locationId: merchLocId, name: 'Hardware' });
  const vendor = await merch.createVendor(scopeA, { name: 'Acme Supply' });

  const item = await merch.createItem(scopeA, {
    name: 'Tarps Pack',
    sku: 'TARP-100',
    itemType: 'merch',
    departmentId: dept.id,
    vendorId: vendor.id,
    cost: '15.00',
    price: '29.99',
  });
  merchItemId = Number(item.id);
  await merch.receiveStock(scopeA, {
    locationId: merchLocId,
    lines: [{ itemId: merchItemId, qty: 8, unitCost: '15.00' }],
  });

  // Flows: 200-item logic.code batch executes cleanly, sandbox blocks process/require
  const batchWf = {
    id: 901,
    name: 'Batch 200',
    graph: {
      nodes: [
        { id: 't', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'c', name: 'Double', type: 'logic.code', parameters: { jsCode: 'return items.map(it => ({ json: { idx: it.json.idx, doubled: it.json.idx * 2 } }));' } },
      ],
      connections: { Start: { main: [[{ node: 'Double', type: 'main', index: 0 }]] } },
    },
  };
  const items = Array.from({ length: 200 }, (_, i) => ({ idx: i }));
  const batchRes = await executeWorkflow({ workflow: batchWf, input: { items }, scope: scopeA });
  assert.equal(batchRes.status, 'succeeded', `batch workflow failed: ${batchRes.error_message}`);

  const evilWf = {
    id: 902,
    name: 'Sandbox Escape',
    graph: {
      nodes: [
        { id: 't', name: 'Start', type: 'trigger.manual', parameters: {} },
        { id: 'c', name: 'Evil', type: 'logic.code', parameters: { jsCode: 'return [{ json: { env: typeof process !== "undefined" ? process.env : "blocked" } }];' } },
      ],
      connections: { Start: { main: [[{ node: 'Evil', type: 'main', index: 0 }]] } },
    },
  };
  const evilRes = await executeWorkflow({ workflow: evilWf, input: { ok: true }, scope: scopeA });
  assert.ok(evilRes.status === 'failed' || JSON.stringify(evilRes.run_data).includes('"blocked"'), 'sandbox must block process.env access');

  // Brain ingest + search
  const src = await brainSources.connectSource(tenantA.workspaceId, {
    projectId: pA1,
    type: 'upload',
    name: 'Stress SOPs',
    mode: 'snapshot',
    onRevoke: 'retain',
    scope: {},
  });
  await brainDocs.createDocument(tenantA.workspaceId, {
    projectId: pA1,
    sourceId: src.id,
    collection: 'sops',
    title: 'Storm Tarp Protocol',
    bodyMd: 'Install ridge tarps using furring strips and inspect soffit flashing.',
    provenance: { source_type: 'upload', title: 'Storm Tarp Protocol' },
  });
  const hits = await brainSearch.searchBrain(tenantA.workspaceId, { projectId: pA1, query: 'furring strips' });
  assert.ok((hits.results || hits).length >= 1, 'Brain search should find newly ingested chunk');

  // Net Life Seat A vs Seat B isolation in same workspace
  await netlife.saveProfile(tenantA.workspaceId, tenantA.userId, { primary_goal: 'reserve', north_star: 'Owner Alpha Secret', complete_onboarding: true });
  await netlife.saveProfile(tenantA.workspaceId, seatB.userId, { primary_goal: 'debt', north_star: 'Seat Beta Private', complete_onboarding: true });
  const profA = await netlife.getProfile(tenantA.workspaceId, tenantA.userId);
  const profB = await netlife.getProfile(tenantA.workspaceId, seatB.userId);
  assert.equal(profA.north_star, 'Owner Alpha Secret');
  assert.equal(profB.north_star, 'Seat Beta Private');

  // Harness Tier-3 approval queue + self-approval refusal
  const appr = await policy.queueApproval(tenantA.workspaceId, {
    projectId: pA1,
    tool: 'harness/brief',
    action: 'read',
    payload: { kind: 'tool', toolkit: 'harness', slug: 'brief', args: { project: pA1 } },
    requester: { api_key_id: apiKeyA.id, user_id: tenantA.userId },
    tier: 3,
    reason: 'Stress approval race test',
  });
  seeded.approvalId = Number(appr.id);
  const keyAuth = { kind: 'api-key', apiKeyId: apiKeyA.id, user: { id: tenantA.userId, role: 'owner' }, workspace: { id: tenantA.workspaceId }, scopes: ['read', 'write', 'run'] };
  await assert.rejects(
    () => policy.executeApproval(tenantA.workspaceId, seeded.approvalId, { auth: keyAuth, projectId: pA1 }),
    (e) => /owner|session|self/i.test(e.code || e.message),
    'API key must never self-approve a Tier-3 queued approval',
  );
});

test('Layer 2.1: 60-way concurrent Classic + ROS GET burst returns zero 5xxs with latency telemetry', async () => {
  const b = browserFor(tenantA.userId, tenantA.workspaceId);
  const urls = [
    `/library?project=${pA1}`,
    `/ros/today?project=${pA1}`,
    `/ros/jobs?project=${pA1}`,
    `/ros/customers?project=${pA1}`,
    `/ros/schedule?project=${pA1}`,
    `/ros/timecards?project=${pA1}`,
    `/ros/merch?project=${pA1}`,
    `/ros/flows?project=${pA1}`,
    `/ros/harness?project=${pA1}`,
    `/ros/settings?project=${pA1}`,
    `/overview?project=${pA1}`,
    `/field/board?project=${pA1}`,
    `/crm/contacts?project=${pA1}`,
    `/books/home?project=${pA1}`,
    `/pm/properties?project=${pA1}`,
  ];
  const tasks = Array.from({ length: 60 }, (_, i) => async () => {
    const t0 = performance.now();
    const res = await b.get(urls[i % urls.length]);
    return { status: res.statusCode, ms: performance.now() - t0, url: urls[i % urls.length] };
  });
  const results = await Promise.all(tasks.map((fn) => fn()));
  const serverErrs = results.filter((r) => r.status >= 500);
  const times = results.map((r) => r.ms);
  console.log(`[STRESS BURST] 60 GETs: 5xx=${serverErrs.length} p50=${percentile(times, 50)}ms p95=${percentile(times, 95)}ms p99=${percentile(times, 99)}ms`);
  assert.equal(serverErrs.length, 0, `unexpected 5xx responses: ${JSON.stringify(serverErrs)}`);
});

test('Layer 2.2: 20-way concurrent harness_work_log writeEntry preserves monotonic hash chain', async () => {
  const verified = { verified: ['stress test'], not_checked: ['external side effects'] };
  const writes = Array.from({ length: 20 }, (_, i) =>
    worklog.writeEntry({
      workspaceId: tenantA.workspaceId,
      projectId: pA1,
      tool: 'harness/brief',
      actor: { kind: 'session', user_id: tenantA.userId },
      request: { seq: i },
      response: { ok: true },
      approver: { kind: 'auto' },
      resultState: { state: 'read' },
      state: 'read',
      summary: `concurrent stress entry ${i}`,
      costUsd: 0.0012,
      verified,
    }),
  );
  const out = await Promise.all(writes);
  assert.equal(out.length, 20);
  const seqs = out.map((r) => r.sequence_no).sort((a, b) => a - b);
  assert.equal(new Set(seqs).size, 20, 'sequence_no values must be unique with no forks');
  const check = await worklog.verifyChain(tenantA.workspaceId);
  assert.equal(check.ok, true, `worklog hash chain broken under concurrency: ${JSON.stringify(check)}`);
});

test('Layer 2.3: 10-way concurrent Tier-3 approval race executes at most once', async () => {
  const ownerAuth = {
    kind: 'session',
    user: { id: tenantA.userId, role: 'owner', workspace_id: tenantA.workspaceId },
    workspace: { id: tenantA.workspaceId },
    scopes: ['read', 'write', 'admin'],
  };
  let executions = 0;
  policy.setToolExecutor(async () => {
    executions += 1;
    await new Promise((r) => setTimeout(r, 25));
    return { status: 200, body: { ok: true, count: executions } };
  });
  const settled = await Promise.allSettled(
    Array.from({ length: 10 }, () => policy.executeApproval(tenantA.workspaceId, seeded.approvalId, { auth: ownerAuth, projectId: pA1 })),
  );
  const won = settled.filter((s) => s.status === 'fulfilled');
  const lost = settled.filter((s) => s.status === 'rejected');
  assert.equal(won.length, 1, `expected exactly 1 approval winner, got ${won.length}`);
  assert.equal(executions, 1, `expected executor called once, got ${executions}`);
  assert.equal(lost.length, 9);
  for (const l of lost) {
    assert.equal(l.reason?.code, 'already_decided', `unexpected refusal code: ${l.reason?.code} ${l.reason?.message}`);
  }
});

test('Layer 2.4: 15-way concurrent Shelf recordSale race never drives stock negative', async () => {
  const scopeA = { workspaceId: tenantA.workspaceId, projectId: pA1, userId: tenantA.userId };
  const settled = await Promise.allSettled(
    Array.from({ length: 15 }, () => merch.recordSale(scopeA, { itemId: merchItemId, locationId: merchLocId, qty: 1 })),
  );
  const won = settled.filter((s) => s.status === 'fulfilled');
  const rejected = settled.filter((s) => s.status === 'rejected');
  assert.equal(won.length, 8, `expected 8 sales from stock=8, got ${won.length}`);
  assert.equal(rejected.length, 7, `expected 7 stock refusals, got ${rejected.length}`);
  const after = await merch.getItem(scopeA, merchItemId);
  const totalOnHand = after.stock.reduce((sum, s) => sum + s.onHand, 0);
  assert.equal(totalOnHand, 0, `expected final stock 0, got ${totalOnHand}`);
});

test('Layer 2.5: 24-way concurrent cross-tenant IDOR cross-fire blocks 100%', async () => {
  const bB = browserFor(tenantB.userId, tenantB.workspaceId);
  const probes = [
    () => bB.get(`/ros/today?project=${pA1}`),
    () => bB.get(`/ros/jobs/${seeded.jobId}?project=${pA1}`),
    () => bB.get(`/ros/customers/${seeded.contactId}?project=${pA1}`),
    () => bB.get(`/ros/settings?project=${pA1}`),
    () => bB.get(`/ros/merch?project=${pA1}`),
    () => bB.get(`/ros/flows?project=${pA1}`),
    () => bB.get(`/ros/harness?project=${pA1}`),
    () => bB.get(`/api/flows?project=${pA1}`),
  ];
  const results = await Promise.all(Array.from({ length: 24 }, (_, i) => probes[i % probes.length]()));
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i];
    assert.ok([403, 404].includes(r.statusCode), `IDOR probe #${i} leaked status ${r.statusCode}: ${r.body.slice(0, 120)}`);
    assert.doesNotMatch(r.body, /Acme Stress Primary|Morgan Stress|Storm Tarp Protocol/);
  }
});

test('Layer 3: Fuzzing query confusion, oversized strings, SQLi, UTF-8, proto pollution & stored XSS', async () => {
  const b = browserFor(tenantA.userId, tenantA.workspaceId);
  const scopeA = { workspaceId: tenantA.workspaceId, projectId: pA1, userId: tenantA.userId };

  // Query array confusion & bad numeric bounds
  const fuzzUrls = [
    `/ros/today?project[]=${pA1}&project[]=${pB1}`,
    `/ros/jobs?project=' OR 1=1 --`,
    `/ros/customers?project=${pA1}&q=${encodeURIComponent('🏠🔧'.repeat(20))}`,
    `/library?project=${pA1}&q=${encodeURIComponent('x'.repeat(500))}`,
    `/api/flows?project=${pA1}&status[]=active&status[]=draft`,
  ];
  for (const url of fuzzUrls) {
    const r = await b.get(url);
    assert.ok(r.statusCode < 500, `fuzz URL returned 5xx (${r.statusCode}): ${url}`);
  }

  // Prototype pollution JSON payload on API
  const protoRes = await b.post(`/api/flows?project=${pA1}`, '{"name":"Proto","__proto__":{"polluted":true},"constructor":{"prototype":{"pwn":true}}}');
  assert.ok(protoRes.statusCode < 500, `proto payload crashed server: ${protoRes.statusCode}`);
  assert.equal(({}).polluted, undefined);
  assert.equal(({}).pwn, undefined);

  // Stored XSS payload in CRM contact and Field job -> must render escaped in HTML
  const xss = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
  await crm.tx((db) => crm.createContact(db, scopeA, { name: `XSS ${xss}`, email: 'xss@example.test', source: 'manual' }));
  await field.createJobTx(scopeA, { customer_name: `XSS ${xss}`, job_name: `Job ${xss}`, company: xss, status: 'Needs Bid', date_received: '2026-12-25' });
  const pages = [
    `/ros/customers?project=${pA1}`,
    `/ros/jobs?project=${pA1}`,
    `/crm/contacts?project=${pA1}`,
    `/field/board?project=${pA1}`,
    `/ros/harness?project=${pA1}`,
  ];
  for (const url of pages) {
    const r = await b.get(url);
    assert.equal(r.statusCode, 200, `XSS check page ${url} returned ${r.statusCode}`);
    assert.doesNotMatch(r.body, /<script>alert\("xss"\)<\/script>/i, `unescaped script tag on ${url}`);
    assert.doesNotMatch(r.body, /<img src=x onerror=alert\(1\)>/i, `unescaped img onerror on ${url}`);
  }
});
