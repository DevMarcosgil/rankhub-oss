// Failing-first MariaDB integration test for the 2029 Field-to-Search & Agentic Bridge.
// Covers k-anonymity (n>=5), PII redaction, Tier-3 approval policy, SSRF validation,
// public /pros/:domain/{llms.txt,agent.json}, closed-loop Books attribution,
// multi-tenant isolation, Classic + Guarded ROS parity, Spanish I18N_ES, and MCP envelope.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createBrowser, ensureTestDb, resetTables } from './helpers.js';

process.env.SEO_FIELD_2029 = '1';
process.env.AI_BOOKING = '1';
process.env.I18N_ES = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.ROS_GUARDED_SHELL = '1';

const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { classifyCall } = await import('../src/harness/policy.js');
const { auditLlmsTxt } = await import('../src/seo/aiseo-agentic-readiness.js');
const { toRestCall, visibleTools } = await import('../src/api/mcp-tools.js');
const { missingFor } = await import('../src/i18n.js');
const fs = await import('node:fs');

await import('../src/tools/index.js');
const { getTool } = await import('../src/tools/registry.js');

let app;
let wsA, wsB, projA, projB, memberUserId;
const ESTIMATOR_TOKEN = 'B'.repeat(43);

before(async () => {
  await ensureTestDb();
  await resetTables();
  app = await buildApp({ logger: false });

  ({ workspaceId: wsA } = await createWorkspaceWithOwner({
    workspaceName: 'Acme Roofing',
    email: 'owner-a@acmeroofing.example',
    password: 'localtestonly',
    name: 'Alex Owner',
    plan: 'internal',
  }));
  const pA = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, ?, ?)', [wsA, 'Acme Roofing', 'acmeroofing.example']);
  projA = Number(pA.insertId);
  await q(
    'INSERT INTO project_profiles (workspace_id, project_id, tagline, description, services, service_area, phone, public_enabled) VALUES (?, ?, ?, ?, ?, ?, ?, 1)',
    [wsA, projA, 'Storm & replacement roofing', 'Family-owned roofing services.', JSON.stringify(['Shingle Replacement', 'Metal Roofing']), 'Lexington, KY', '555-010-0100'],
  );

  // Member (non-owner) in Workspace A
  const mu = await q(
    "INSERT INTO users (workspace_id, email, name, password_hash, role, email_verified_at) VALUES (?, ?, ?, 'x', 'member', NOW())",
    [wsA, 'crew-a@acmeroofing.example', 'Chris Crew'],
  );
  memberUserId = Number(mu.insertId);
  await q('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)', [wsA, memberUserId, 'member']);

  ({ workspaceId: wsB } = await createWorkspaceWithOwner({
    workspaceName: 'Other Trades',
    email: 'owner-b@othertrades.example',
    password: 'localtestonly',
    name: 'Bailey Other',
    plan: 'internal',
  }));
  const pB = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?, ?, ?)', [wsB, 'Other Trades', 'othertrades.example']);
  projB = Number(pB.insertId);

  // Seed 4 locked estimates in Lexington, KY (below k=5 floor)
  for (let i = 1; i <= 4; i++) {
    const c = await q(
      'INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?, ?, ?, ?, ?)',
      [wsA, projA, `Private Customer ${i}`, `cust${i}@private.example`, `555-010-020${i}`],
    );
    const j = await q(
      `INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id, status, type, address, city, state, lead_source, squares, price_cents, created_at)
       VALUES (?, ?, ?, ?, 'Completed', 'roof', ?, 'Lexington', 'KY', ?, 20.00, ?, '2026-10-15 10:00:00')`,
      [wsA, projA, `JOB-2029-${i}`, c.insertId, `${100 + i} Secret Oak Dr`, i === 1 ? 'Perplexity AI' : 'ChatGPT Search', 900000 + i * 100000],
    );
    const rcv = 700000 + i * 100000; // $400, $450, $500, $550 per SQ on 20 SQ
    await q(
      `INSERT INTO field_estimates (workspace_id, project_id, job_id, name, kind, status, revision, layout, totals, locked_at, updated_at)
       VALUES (?, ?, ?, ?, 'structure', 'locked', 1, '{}', ?, '2026-10-20 12:00:00', '2026-10-20 12:00:00')`,
      [wsA, projA, j.insertId, `Est ${i}`, JSON.stringify({ rcv_cents: rcv, net_claim_cents: rcv - 100000 })],
    );
  }
});
after(async () => { await app?.close(); await closePool(); });

const invokeTool = (over = {}) => getTool('seo/field-2029').handler({
  workspace: { id: wsA },
  project: { id: projA, name: 'Acme Roofing', domain: 'acmeroofing.example' },
  user: { id: 1, role: 'owner' },
  req: { auth: { user: { id: 1, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] }, body: {}, query: {}, method: 'GET' },
  input: { params: {} },
  ...over,
});

test('Policy Engine classifies seo/field-2029 reads as Tier 0, draft mine/archive as Tier 1, public approve/settings as Tier 3', () => {
  assert.equal(classifyCall({ tool: 'seo/field-2029', action: null, run: false }).tier, 0);
  assert.equal(classifyCall({ tool: 'seo/field-2029', action: 'mine-evidence', run: true }).tier, 1);
  assert.equal(classifyCall({ tool: 'seo/field-2029', action: 'archive-snapshot', run: true }).tier, 1);
  assert.equal(classifyCall({ tool: 'seo/field-2029', action: 'approve-snapshot', run: true }).tier, 3);
  assert.equal(classifyCall({ tool: 'seo/field-2029', action: 'save-agentic-settings', run: true }).tier, 3);
});

test('k-anonymity floor: 4 locked estimates returns needs and writes 0 snapshots', async () => {
  const res = await invokeTool({
    req: {
      method: 'POST',
      auth: { user: { id: 1, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] },
      body: { action: 'mine-evidence', tab: 'evidence', city: 'Lexington', state: 'KY', service_label: 'Architectural Shingle Replacement', unit_code: 'SQ' },
      query: {},
    },
  });
  assert.equal(res.state, 'needs');
  assert.equal(res.extra.mineResult.count, 4);
  assert.equal(res.extra.mineResult.required, 5);
  assert.equal(await one('SELECT id FROM seo_field_evidence_snapshots WHERE workspace_id=?', [wsA]), null);
});

test('5th locked estimate mines exact cent quartiles with zero PII, gated approval, SSRF check & live /pros endpoints', async () => {
  const c5 = await q(
    'INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?, ?, ?, ?, ?)',
    [wsA, projA, 'Homer Simpson PII', 'homer@private.example', '555-019-9999'],
  );
  const j5 = await q(
    `INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id, status, type, address, city, state, lead_source, squares, price_cents, created_at)
     VALUES (?, ?, 'JOB-2029-5', ?, 'Completed', 'roof', '742 Evergreen Ter', 'Lexington', 'KY', 'Instant Estimator', 20.00, 1200000, '2026-10-25 10:00:00')`,
    [wsA, projA, c5.insertId],
  );
  await q(
    `INSERT INTO field_estimates (workspace_id, project_id, job_id, name, kind, status, revision, layout, totals, locked_at, updated_at)
     VALUES (?, ?, ?, 'Est 5', 'structure', 'locked', 1, '{}', ?, '2026-10-28 12:00:00', '2026-10-28 12:00:00')`,
    [wsA, projA, j5.insertId, JSON.stringify({ rcv_cents: 1200000 })],
  );

  // Mine snapshot (draft)
  const mined = await invokeTool({
    req: {
      method: 'POST',
      auth: { user: { id: 1, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] },
      body: { action: 'mine-evidence', tab: 'evidence', city: 'Lexington', state: 'KY', service_label: 'Architectural Shingle Replacement', unit_code: 'SQ' },
      query: {},
    },
  });
  assert.equal(mined.state, 'ok');
  const snap = await one('SELECT * FROM seo_field_evidence_snapshots WHERE workspace_id=? AND project_id=? LIMIT 1', [wsA, projA]);
  assert.ok(snap);
  assert.equal(snap.status, 'draft');
  assert.equal(Number(snap.sample_count), 5);
  assert.equal(Number(snap.q1_unit_cents), 45000);
  assert.equal(Number(snap.median_unit_cents), 50000);
  assert.equal(Number(snap.q3_unit_cents), 55000);
  const snapJson = JSON.stringify(snap);
  for (const needle of ['Homer', 'homer@private.example', '555-019-9999', '742 Evergreen', '101 Secret Oak', 'cust1@private.example']) {
    assert.equal(snapJson.includes(needle), false, `snapshot leaked PII: ${needle}`);
  }

  // Public discovery is 404 before approval and enable
  const b = createBrowser(app);
  assert.equal((await b.get('/pros/acmeroofing.example/llms.txt')).statusCode, 404);
  assert.equal((await b.get('/pros/acmeroofing.example/agent.json')).statusCode, 404);

  // Non-owner (member) refused 403 on approve and settings
  const memberApprove = await invokeTool({
    user: { id: memberUserId, role: 'member' },
    req: {
      method: 'POST',
      auth: { user: { id: memberUserId, role: 'member' }, permissions: ['jobs.view', 'money.view'] },
      body: { action: 'approve-snapshot', snapshot_id: String(snap.id) },
      query: {},
    },
  });
  assert.equal(memberApprove.statusCode, 403);

  const memberSettings = await invokeTool({
    user: { id: memberUserId, role: 'member' },
    req: {
      method: 'POST',
      auth: { user: { id: memberUserId, role: 'member' }, permissions: ['jobs.view', 'money.view'] },
      body: { action: 'save-agentic-settings', agent_discovery_enabled: '1' },
      query: {},
    },
  });
  assert.equal(memberSettings.statusCode, 403);

  // Off-domain SSRF URL refused 400
  const ssrf = await invokeTool({
    req: {
      method: 'POST',
      auth: { user: { id: 1, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] },
      body: { action: 'save-agentic-settings', agent_discovery_enabled: '1', public_estimator_url: 'https://evil.example/steal' },
      query: {},
    },
  });
  assert.equal(ssrf.statusCode, 400);

  // Owner approves snapshot and enables agentic discovery with valid relative estimator path
  const approved = await invokeTool({
    req: {
      method: 'POST',
      auth: { user: { id: 1, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] },
      body: { action: 'approve-snapshot', snapshot_id: String(snap.id) },
      query: {},
    },
  });
  assert.equal(approved.statusCode, undefined);

  const saved = await invokeTool({
    req: {
      method: 'POST',
      auth: { user: { id: 1, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] },
      body: {
        action: 'save-agentic-settings',
        agent_discovery_enabled: '1',
        public_estimator_url: `/estimate/${ESTIMATOR_TOKEN}`,
        robots_txt_snapshot: 'User-agent: *\nAllow: /\n',
      },
      query: {},
    },
  });
  assert.equal(saved.statusCode, undefined);

  const llmsRes = await b.get('/pros/acmeroofing.example/llms.txt');
  assert.equal(llmsRes.statusCode, 200);
  assert.match(llmsRes.headers['content-type'], /text\/plain/);
  assert.equal(auditLlmsTxt(llmsRes.body).valid, true);
  assert.match(llmsRes.body, /\$450\.00–\$550\.00/);
  assert.equal(llmsRes.body.includes('742 Evergreen'), false);
  assert.equal(llmsRes.body.includes('Homer'), false);

  const agentRes = await b.get('/pros/acmeroofing.example/agent.json');
  assert.equal(agentRes.statusCode, 200);
  const card = JSON.parse(agentRes.body);
  assert.equal(card.name, 'Acme Roofing');
  assert.equal(card.verified_price_bands[0].q1_unit_cents, 45000);
  assert.equal(card.verified_price_bands[0].median_unit_cents, 50000);
  assert.equal(card.verified_price_bands[0].q3_unit_cents, 55000);
  assert.equal(card.verified_price_bands[0].provenance_sha256, snap.provenance_sha256);
  assert.equal(agentRes.body.includes('homer@private.example'), false);

  // Workspace B isolation
  const bRead = await invokeTool({
    workspace: { id: wsB },
    project: { id: projB, name: 'Other Trades', domain: 'othertrades.example' },
    req: {
      method: 'POST',
      auth: { user: { id: 2, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] },
      body: { action: 'approve-snapshot', snapshot_id: String(snap.id) },
      query: {},
    },
  });
  assert.equal(bRead.statusCode, 404);
});

test('closed-loop attribution reconciles Search/AI -> Estimate RCV -> Signed Proposal -> Books ledger', async () => {
  const jobPerp = await one("SELECT id, contact_id FROM field_jobs WHERE workspace_id=? AND job_code='JOB-2029-1'", [wsA]);
  const doc = await q(
    "INSERT INTO crm_documents (workspace_id, project_id, kind, number, status, contact_id, public_token, total_cents) VALUES (?, ?, 'proposal', 'P-2029-1', 'signed', ?, ?, 950000)",
    [wsA, projA, jobPerp.contact_id, '1'.repeat(32)],
  );
  await q(
    `INSERT INTO field_proposals (workspace_id, project_id, document_id, job_id, options, status, chosen_option, signed_at)
     VALUES (?, ?, ?, ?, ?, 'signed', 'better', '2026-10-22 12:00:00')`,
    [wsA, projA, doc.insertId, jobPerp.id, JSON.stringify([{ key: 'better', total_cents: 950000 }])],
  );

  // Books accounts, journal income, and marketing spend
  const acct = await q(
    "INSERT INTO books_accounts (workspace_id, project_id, number, name, type, detail_type, active) VALUES (?, ?, '4000', 'Roofing Revenue', 'income', 'service_income', 1)",
    [wsA, projA],
  );
  const jrnl = await q(
    "INSERT INTO books_journal (workspace_id, project_id, entry_date, memo, source_kind, source_id) VALUES (?, ?, '2026-10-25', 'Job revenue', 'manual', 1)",
    [wsA, projA],
  );
  await q(
    "INSERT INTO books_journal_lines (workspace_id, project_id, journal_id, account_id, job_id, basis, debit_cents, credit_cents) VALUES (?, ?, ?, ?, ?, 'both', 0, 950000)",
    [wsA, projA, jrnl.insertId, acct.insertId, jobPerp.id],
  );
  await q(
    "INSERT INTO books_marketing_spend (workspace_id, project_id, month, channel, spend_cents, note) VALUES (?, ?, '2026-10', 'Perplexity AI', 190000, 'Content test')",
    [wsA, projA],
  );

  const res = await invokeTool({
    req: {
      method: 'GET',
      auth: { user: { id: 1, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] },
      body: {},
      query: { mode: 'attribution', from: '2026-10', to: '2026-10', basis: 'accrual' },
    },
  });
  assert.equal(res.state, 'ok');
  const perp = res.extra.attribution.surfaces.find((s) => s.surface === 'ai_perplexity');
  assert.ok(perp);
  assert.equal(perp.leads, 1);
  assert.equal(perp.estimated_rcv_cents, '800000');
  assert.equal(perp.signed_proposal_cents, '950000');
  assert.equal(perp.posted_revenue_cents, '950000');
  assert.equal(perp.spend_cents, '190000');
  assert.equal(perp.net_roi_bp, 40000); // (950000-190000)/190000 = 400%
});

test('Guarded ROS, Classic, MCP envelope parity, and Spanish I18N_ES completeness', async () => {
  const b = createBrowser(app);
  const login = await b.post('/login', { email: 'owner-a@acmeroofing.example', password: 'localtestonly' });
  assert.ok([200, 302, 303].includes(login.statusCode));
  const classic = await b.get('/seo/field-2029?project=' + projA);
  assert.equal(classic.statusCode, 200);
  assert.match(classic.body, /Field-to-Search|Centro del campo/);
  const ros = await b.get('/ros/grow/field-2029?project=' + projA);
  assert.equal(ros.statusCode, 200);
  assert.match(ros.body, /Field-to-Search|Centro del campo/);

  const mcpNames = visibleTools((k) => k === 'field2029').map((t) => t.name);
  assert.ok(mcpNames.includes('seo_field_2029_readiness'));
  assert.ok(mcpNames.includes('seo_field_2029_attribution'));
  assert.ok(mcpNames.includes('seo_field_2029_mine_evidence'));
  assert.ok(mcpNames.includes('seo_field_2029_agent_settings'));

  const call = toRestCall('seo_field_2029_mine_evidence', {
    project: projA,
    city: 'Lexington',
    state: 'KY',
    service_label: 'Shingle Replacement',
    unit_code: 'SQ',
    confirm: true,
    session: 'sess-123',
    brief_receipt: 'rcpt-456',
  });
  assert.equal(call.method, 'POST');
  assert.equal(call.path, '/api/v1/tools/seo/field-2029');
  assert.equal(call.body.session, 'sess-123');
  assert.equal(call.body.brief_receipt, 'rcpt-456');

  // Verify every literal tr('...') string in both new templates has a Spanish translation
  const keys = new Set();
  for (const file of ['views/tools/seo-field-2029.ejs', 'views/ros/page-grow-field-2029.ejs']) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/\btr\('((?:\\'|[^'])+)'\)/g)) keys.add(m[1].replace(/\\'/g, "'"));
  }
  assert.ok(keys.size > 10);
  assert.deepEqual(missingFor('es', [...keys]), [], 'every tr() label must exist in ES_APP');
});

test('Bug fixes: JSON-LD uses project name, member without money.view gets redacted drafts, cross-month lead_events attribution reconciles', async () => {
  const snap = await one('SELECT * FROM seo_field_evidence_snapshots WHERE workspace_id=? AND project_id=? LIMIT 1', [wsA, projA]);
  assert.ok(snap);
  const ld = typeof snap.jsonld_graph === 'string' ? JSON.parse(snap.jsonld_graph) : snap.jsonld_graph;
  assert.equal(ld['@graph'][0].name, 'Acme Roofing', 'JSON-LD business name must use projects.name, not domain');

  // Member WITHOUT money.view must see redacted prices on draft snapshots and redacted attribution
  const unapproved = await q(
    `INSERT INTO seo_field_evidence_snapshots
      (workspace_id, project_id, city, state, service_label, unit_code, sample_count,
       period_start, period_end, min_unit_cents, q1_unit_cents, median_unit_cents,
       q3_unit_cents, max_unit_cents, total_quantity_milli, provenance_sha256, status)
     VALUES (?, ?, 'Richmond', 'KY', 'Private Draft Band', 'SQ', 5, '2026-10-01', '2026-10-30', 30000, 35000, 40000, 45000, 50000, 50000, ?, 'draft')`,
    [wsA, projA, 'd'.repeat(64)],
  );
  const memberView = await invokeTool({
    user: { id: memberUserId, role: 'member' },
    req: {
      method: 'GET',
      auth: { user: { id: memberUserId, role: 'member' }, permissions: ['jobs.view'] },
      body: {},
      query: { mode: 'evidence' },
    },
  });
  const draftRow = memberView.extra.snapshots.find((s) => s.id === Number(unapproved.insertId));
  assert.ok(draftRow);
  assert.equal(draftRow.q1_unit_cents, null);
  assert.equal(draftRow.median_unit_cents, null);
  assert.equal(draftRow.q3_unit_cents, null);
  assert.equal(memberView.extra.attribution.redacted, true);
  assert.equal(memberView.extra.attribution.totals.posted_revenue_cents, null);

  // Cross-month job created in Nov 2026 with blank lead_source + lead_events phone_receptionist, income posted Dec 2026
  const cNov = await q(
    'INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?, ?, ?, ?, ?)',
    [wsA, projA, 'Nov Caller', 'nov@private.example', '555-010-0999'],
  );
  const jNov = await q(
    `INSERT INTO field_jobs (workspace_id, project_id, job_code, contact_id, status, type, address, city, state, lead_source, squares, price_cents, created_at)
     VALUES (?, ?, 'JOB-NOV-REV', ?, 'Completed', 'roof', '55 Pine St', 'Lexington', 'KY', '', 15.00, 600000, '2026-11-10 09:00:00')`,
    [wsA, projA, cNov.insertId],
  );
  await q(
    `INSERT INTO lead_events (workspace_id, project_id, source, channel, status, contact_id, job_id, ref_type, ref_id, created_at)
     VALUES (?, ?, 'phone_receptionist', 'call', 'booked', ?, ?, 'job', ?, '2026-11-10 09:00:00')`,
    [wsA, projA, cNov.insertId, jNov.insertId, jNov.insertId],
  );
  const acct = await one("SELECT id FROM books_accounts WHERE workspace_id=? AND project_id=? AND type='income' LIMIT 1", [wsA, projA]);
  const jrnlDec = await q(
    "INSERT INTO books_journal (workspace_id, project_id, entry_date, memo, source_kind, source_id) VALUES (?, ?, '2026-12-05', 'Dec job income', 'manual', 2)",
    [wsA, projA],
  );
  await q(
    "INSERT INTO books_journal_lines (workspace_id, project_id, journal_id, account_id, job_id, basis, debit_cents, credit_cents) VALUES (?, ?, ?, ?, ?, 'both', 0, 600000)",
    [wsA, projA, jrnlDec.insertId, acct.id, jNov.insertId],
  );
  const decAttr = await invokeTool({
    req: {
      method: 'GET',
      auth: { user: { id: 1, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] },
      body: {},
      query: { mode: 'attribution', from: '2026-12', to: '2026-12', basis: 'accrual' },
    },
  });
  const voice = decAttr.extra.attribution.surfaces.find((s) => s.surface === 'ai_voice_receptionist');
  assert.ok(voice, 'Dec revenue from Nov phone_receptionist job must attribute');
  assert.equal(voice.leads, 0, 'Nov job must not double-count as a Dec lead');
  assert.equal(voice.posted_revenue_cents, '600000');
});

test('Wave-2: City Geo-Proof (<3 refused, >=3 approved), proof.json, evidence.jsonld, G-01 AI Booking bridge & ROS parity', async () => {
  // Policy tiers for new actions
  assert.equal(classifyCall({ tool: 'seo/field-2029', action: 'mine-city-proof', run: true }).tier, 1);
  assert.equal(classifyCall({ tool: 'seo/field-2029', action: 'archive-city-proof', run: true }).tier, 1);
  assert.equal(classifyCall({ tool: 'seo/field-2029', action: 'approve-city-proof', run: true }).tier, 3);
  assert.equal(classifyCall({ tool: 'seo/field-2029', action: 'push-wp-draft', run: true }).tier, 3);

  // < 3 jobs in Richmond refuses
  const smallCity = await invokeTool({
    req: {
      method: 'POST',
      auth: { user: { id: 1, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] },
      body: { action: 'mine-city-proof', city: 'Richmond', state: 'KY', service_label: 'Roof Replacement' },
      query: {},
    },
  });
  assert.equal(smallCity.state, 'needs');

  // Seed field_photos + final vendor field_measure + passing gate run on Lexington jobs
  const lexJobs = await q("SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND city='Lexington' ORDER BY id LIMIT 3", [wsA, projA]);
  for (let i = 0; i < lexJobs.length; i++) {
    const jid = lexJobs[i].id;
    await q(
      "INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, sha256, upload_status) VALUES (?, ?, ?, ?, 'before', ?, 'stored')",
      [wsA, projA, jid, `00000000-0000-4000-8000-0000000000${i}1`, String(i + 1).repeat(64)],
    );
    await q(
      "INSERT INTO field_photos (workspace_id, project_id, job_id, client_uuid, stage, sha256, upload_status) VALUES (?, ?, ?, ?, 'after', ?, 'mirrored')",
      [wsA, projA, jid, `00000000-0000-4000-8000-0000000000${i}2`, String(i + 4).repeat(64)],
    );
  }
  await q(
    "INSERT INTO field_measures (workspace_id, project_id, job_id, source, status, facets, edges, totals) VALUES (?, ?, ?, 'import_eagleview', 'final', '[]', '[]', '{}')",
    [wsA, projA, lexJobs[0].id],
  );
  await q(
    "INSERT INTO field_estimator_gate_runs (workspace_id, source, dry_run, benchmark_count, passed_count, gate_pass) VALUES (?, 'vendor_measures', 0, 4, 4, 1)",
    [wsA],
  );

  // Mine city proof via Guarded ROS POST
  const b = createBrowser(app);
  const login = await b.post('/login', { email: 'owner-a@acmeroofing.example', password: 'localtestonly' });
  assert.ok([200, 302, 303].includes(login.statusCode));
  const rosMine = await b.post(`/ros/grow/field-2029?project=${projA}`, {
    action: 'mine-city-proof', city: 'Lexington', state: 'KY', service_label: 'Architectural Shingle Replacement',
  });
  assert.equal(rosMine.statusCode, 200);
  const proof = await one('SELECT * FROM seo_field_city_proofs WHERE workspace_id=? AND project_id=? LIMIT 1', [wsA, projA]);
  assert.ok(proof);
  assert.equal(proof.status, 'draft');
  assert.equal(Number(proof.job_count), 6);
  assert.equal(Number(proof.photo_count), 6);
  assert.equal(Number(proof.before_after_count), 3);
  assert.equal(Number(proof.verified_measure_count), 1);
  assert.equal(Number(proof.gate_verified), 1);

  // Member refused 403 on approve-city-proof
  const memberRes = await invokeTool({
    user: { id: memberUserId, role: 'member' },
    req: {
      method: 'POST',
      auth: { user: { id: memberUserId, role: 'member' }, permissions: ['jobs.view'] },
      body: { action: 'approve-city-proof', proof_id: String(proof.id) },
      query: {},
    },
  });
  assert.equal(memberRes.statusCode, 403);

  // Owner approves city proof via ROS
  const rosApprove = await b.post(`/ros/grow/field-2029?project=${projA}`, { action: 'approve-city-proof', proof_id: String(proof.id) });
  assert.equal(rosApprove.statusCode, 200);
  const approvedProof = await one('SELECT status FROM seo_field_city_proofs WHERE id=?', [proof.id]);
  assert.equal(approvedProof.status, 'approved');

  // Seed G-01 booking key + active calendar and enable expose_ai_booking
  await q('INSERT INTO crm_booking_keys (workspace_id, public_key) VALUES (?, ?)', [wsA, 'BOOKKEY2029']);
  const cal = await import('../src/crm/calendar.js');
  const createdCal = await cal.createCalendar({ workspaceId: wsA, projectId: projA, userId: 1 }, { name: 'Roof Inspection', duration_minutes: 45 });
  await q("UPDATE crm_calendars SET slug='roof-inspect', active=1 WHERE id=?", [createdCal.id]);
  await invokeTool({
    req: {
      method: 'POST',
      auth: { user: { id: 1, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] },
      body: { action: 'save-agentic-settings', agent_discovery_enabled: '1', expose_ai_booking: '1', public_estimator_url: `/estimate/${ESTIMATOR_TOKEN}` },
      query: {},
    },
  });

  // Public proof.json, evidence.jsonld, agent.json & human /pros/ HTML stays price-free
  const proofRes = await b.get('/pros/acmeroofing.example/proof.json');
  assert.equal(proofRes.statusCode, 200);
  const proofJson = JSON.parse(proofRes.body);
  assert.equal(proofJson.schema_version, 'rankhub-proof-feed-v1');
  assert.equal(proofJson.city_proofs[0].photo_count, 6);
  assert.equal(proofJson.gate_summary.gate_pass, true);
  assert.match(proofJson.ai_booking.feed_url, /\/api\/ai-booking\/BOOKKEY2029\/feed$/);
  assert.equal(proofRes.body.includes('Homer'), false);

  const ldRes = await b.get('/pros/acmeroofing.example/evidence.jsonld');
  assert.equal(ldRes.statusCode, 200);
  assert.match(ldRes.headers['content-type'], /application\/ld\+json/);
  assert.ok(JSON.parse(ldRes.body)['@graph'].some((n) => n['@type'] === 'Offer'));

  const agentRes = await b.get('/pros/acmeroofing.example/agent.json');
  const card = JSON.parse(agentRes.body);
  assert.equal(card.endpoints.proof_feed.endsWith('/pros/acmeroofing.example/proof.json'), true);
  assert.match(card.endpoints.ai_booking_feed, /\/api\/ai-booking\/BOOKKEY2029\/feed$/);

  const humanRes = await b.get('/pros/acmeroofing.example/');
  assert.equal(humanRes.statusCode, 200);
  assert.doesNotMatch(humanRes.body, /\$\s?\d/);
});

test('Wave-2: quantity calculator, drift check, and verified WordPress draft push (honest needs + stubbed read-back)', async () => {
  const { saveProjectConnection } = await import('../src/connections.js');
  const { fieldSeo2029Deps } = await import('../src/seo/field-seo-2029.js');
  const snap = await one("SELECT * FROM seo_field_evidence_snapshots WHERE workspace_id=? AND project_id=? AND status='approved' LIMIT 1", [wsA, projA]);
  assert.ok(snap);

  // Quantity calculator
  const calc = await invokeTool({
    req: {
      method: 'GET',
      auth: { user: { id: 1, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] },
      body: {},
      query: { mode: 'calculate', snapshot_id: String(snap.id), quantity: '24.5' },
    },
  });
  assert.equal(calc.extra.calcResult.low_cents, '1102500'); // 45000 * 24.5
  assert.equal(calc.extra.calcResult.median_cents, '1225000'); // 50000 * 24.5
  assert.equal(calc.extra.calcResult.high_cents, '1347500'); // 55000 * 24.5

  // Without WP connection -> honest needs_connection
  const noWp = await invokeTool({
    req: {
      method: 'POST',
      auth: { user: { id: 1, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] },
      body: { action: 'push-wp-draft', snapshot_id: String(snap.id) },
      query: {},
    },
  });
  assert.equal(noWp.state, 'needs');

  // With WP connection + stubbed fetch -> draft created & read-back verified
  await saveProjectConnection(wsA, projA, 'wordpress', { url: 'https://acmeroofing.example', username: 'editor', password: 'synthetic-app-password' });
  const origFetch = fieldSeo2029Deps.fetch;
  let postedBody = null;
  fieldSeo2029Deps.fetch = async (url, opts = {}) => {
    if (opts.method === 'POST' && url.includes('/wp-json/wp/v2/posts')) {
      postedBody = JSON.parse(opts.body);
      return new Response(JSON.stringify({ id: 77, status: 'draft', title: { raw: postedBody.title }, content: { raw: postedBody.content } }), { status: 201, headers: { 'content-type': 'application/json' } });
    }
    if (url.includes('/wp-json/wp/v2/posts/77?context=edit')) {
      return new Response(JSON.stringify({ id: 77, status: 'draft', title: { raw: postedBody.title }, content: { raw: postedBody.content } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('{}', { status: 404 });
  };
  try {
    const pushed = await invokeTool({
      req: {
        method: 'POST',
        auth: { user: { id: 1, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] },
        body: { action: 'push-wp-draft', snapshot_id: String(snap.id) },
        query: {},
      },
    });
    assert.equal(pushed.statusCode, undefined);
    assert.equal(postedBody.status, 'draft');
    const updated = await one('SELECT wp_draft_post_id, wp_draft_state FROM seo_field_evidence_snapshots WHERE id=?', [snap.id]);
    assert.equal(updated.wp_draft_post_id, '77');
    assert.equal(updated.wp_draft_state, 'applied_verified');

    // Duplicate send refused
    const dup = await invokeTool({
      req: {
        method: 'POST',
        auth: { user: { id: 1, role: 'owner' }, permissions: ['admin', 'jobs.view', 'money.view'] },
        body: { action: 'push-wp-draft', snapshot_id: String(snap.id) },
        query: {},
      },
    });
    assert.equal(dup.statusCode, 409);
  } finally {
    fieldSeo2029Deps.fetch = origFetch;
  }

  // Verify new Wave-2 MCP tools exist
  const mcpNames = visibleTools((k) => k === 'field2029').map((t) => t.name);
  assert.ok(mcpNames.includes('seo_field_2029_city_proof'));
  assert.ok(mcpNames.includes('seo_field_2029_calculate'));
  assert.ok(mcpNames.includes('seo_field_2029_wp_draft'));
});
