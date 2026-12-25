// Harness Step 6 — OpenClaw & Hermes Portable Agent Bridge + BYO-AI Connection Kit (DB + MCP + UI tests):
//   - Preview & Apply an OpenClaw / Hermes bundle into a RankHub project:
//       * Quarantines secret-bearing or dangerous shell bundles before writing a single row
//       * Never mutates live Constitution directly: queues Tier-3 constitution proposal in harness_approvals
//         (and applies cleanly once the owner approves!)
//       * Queues skills/*/SKILL.md as Tier-3 SOP proposals, writes MEMORY.md to snapshot-versioned Working Memory,
//         saves USER.md to Seat Profile note, creates an inert 'draft' Agent Package, and maps HEARTBEAT routines
//   - Exports live RankHub project state back to portable OpenClaw / Hermes bundle format (SOUL.md, USER.md,
//     MEMORY.md, HEARTBEAT.md, skills/*/SKILL.md), tenant-isolated (404 across workspaces)
//   - Live @modelcontextprotocol/sdk Client handshake simulating Hermes Agent / OpenClaw connecting with a scoped
//     RankHub API key: harness_brief -> harness_agent_bridge -> harness_sop_list -> harness_worklog
//   - Classic (/harness/bridge) + ROS (/ros/settings/agent-bridge) + Harness Tab card parity
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

for (const flag of ['TAB', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'SOPS', 'DELEGATE', 'BRAIN', 'CUSTOM_TOOLS', 'SEATS']) {
  process.env['HARNESS_' + flag] = '1';
}
process.env.FLOWS_ROUTINES = '1';
process.env.AGENT_LIBRARY = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-agent-bridge';

const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { migrate, q, one, closePool } = await import('../src/db.js');
const { buildApp } = await import('../src/app.js');
const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { createKey, composeKeyScopes } = await import('../src/api/keys.js');
const { getConstitution, saveConstitution } = await import('../src/harness/constitution.js');
const { listApprovals, executeApproval } = await import('../src/harness/policy.js');
const { listNotes } = await import('../src/harness/memory.js');
const { getSeatProfile } = await import('../src/harness/seats.js');
const { publishSop, listSops } = await import('../src/harness/sops.js');
const { buildStdioServer } = await import('../bin/rankhub-mcp.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const BRIDGE = await import('../src/harness/agent-bridge.js');

let app;
let seq = 0;
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 });
const browser = (t) => createBrowser(app, { cookie: `rh_session=${session(t.userId, t.workspaceId)}` });

async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: `bridge-${seq}@example.com`, password: 'longenough123', workspaceName: `Bridge Co ${seq}`, plan: 'agency',
  });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Bridge Roofing', `bridge-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}

before(async () => {
  assert.ok(ok, 'test database must be available');
  await migrate();
  app = await buildApp({ logger: false });
});
after(async () => {
  if (app) await app.close();
  await closePool();
});
beforeEach(async () => { await resetTables(); });

test('applyAgentImport refuses secret-bearing bundles, queues Constitution + SOPs as Tier 3 approvals, saves Memory/Seat/Draft Agent, and applies on owner approval', async () => {
  const t = await tenant();
  const ownerAuth = { kind: 'session', user: t.user, workspace: t.workspace };

  // 1. Secret-bearing bundle is refused with zero side effects
  await assert.rejects(
    () => BRIDGE.applyAgentImport(t.workspaceId, t.projectId, {
      soul_md: 'Secret token ghp_' + '1234567890abcdefghijklmnopqrstuvwxyzABCD',
    }, { userId: t.userId, auth: ownerAuth }),
    (e) => e.code === 'bundle_quarantined',
  );
  assert.equal((await listNotes(t.workspaceId, t.projectId)).length, 0);

  // 2. Clean OpenClaw / Hermes bundle imports safely under RankHub governance
  const beforeConst = await getConstitution(t.workspaceId, t.projectId);
  assert.equal(beforeConst.version, 0);

  const imported = await BRIDGE.applyAgentImport(t.workspaceId, t.projectId, {
    soul_md: [
      '# Voice',
      'Plainspoken Lexington roofing advisor.',
      '## Rules',
      '- Always confirm roof pitch from aerial measurement before quoting.',
      '- Never promise same-day insurance approval.',
    ].join('\n'),
    identity_md: 'Name: Hermes Estimator\nRole: Senior Roofing Estimator',
    user_md: 'Keep updates under 120 words; surface blockers first.',
    memory_md: 'Open hail inspection batch in Richmond KY (3 homes queued).',
    heartbeat_md: '- Every morning scan unquoted jobs and stale leads',
    agents_md: 'Boot: always read SOUL.md and MEMORY.md before replying.',
    skills: [
      {
        slug: 'flashing-checklist',
        content: '---\nname: Flashing Checklist\ndescription: Step flashing and chimney counter-flashing inspection\n---\nPhotograph all four chimney sides before estimating.',
      },
    ],
  }, { userId: t.userId, auth: ownerAuth, createDraftPackage: true });

  // Live constitution is NOT overwritten until owner approves the Tier-3 proposal!
  const midConst = await getConstitution(t.workspaceId, t.projectId);
  assert.equal(midConst.version, 0, 'live constitution must remain untouched until owner approves');
  assert.ok(imported.constitution_approval_id > 0);
  assert.equal(imported.sop_approval_ids.length, 1);
  assert.ok(imported.memory_note_id > 0);
  assert.equal(imported.seat_updated, true);
  assert.ok(imported.draft_package?.id > 0);
  assert.equal(imported.draft_package?.status, 'draft');

  // Seat note & working memory note landed cleanly
  const seat = await getSeatProfile(t.workspaceId, t.userId);
  assert.match(seat.note, /under 120 words/);
  const notes = await listNotes(t.workspaceId, t.projectId);
  assert.equal(notes.length, 1);
  assert.match(notes[0].digest, /Richmond KY/);

  // Pending approvals exist for both the constitution proposal and the SOP proposal
  const pending = await listApprovals(t.workspaceId, { projectId: t.projectId, status: 'pending' });
  assert.equal(pending.length, 2);

  // Owner approves both proposals -> live constitution and live SOP binder update!
  for (const a of pending) {
    await executeApproval(t.workspaceId, a.id, { auth: ownerAuth, projectId: t.projectId, reviewHash: a.review_hash });
  }
  const afterConst = await getConstitution(t.workspaceId, t.projectId);
  assert.equal(afterConst.version, 1);
  assert.match(afterConst.record.voice, /Plainspoken Lexington/);
  assert.ok(afterConst.record.standing_rules.some((r) => /confirm roof pitch/i.test(r)));

  const sops = await listSops(t.workspaceId, t.projectId);
  assert.ok(sops.some((s) => s.slug === 'flashing-checklist'));
});

test('exportAgentBundle produces a clean OpenClaw/Hermes portable bundle and isolates foreign workspaces (404)', async () => {
  const a = await tenant();
  const b = await tenant();
  await saveConstitution(a.workspaceId, a.projectId, {
    business: { name: 'Acme Roofing', domain: 'acmeroofing.example', phone: '859-555-0100' },
    services: ['Roof repair', 'Storm inspection'],
    service_areas: { cities: ['Richmond', 'Lexington'], zips: ['40475'] },
    voice: 'Direct Kentucky roofing pro.',
    standing_rules: ['Never invent a measurement.'],
  }, { userId: a.userId });
  await publishSop(a.workspaceId, a.projectId, {
    slug: 'leak-triage',
    title: 'Leak Triage',
    description: 'Emergency tarp and attic leak check',
    body_md: 'Check ridge, valleys, and pipe boots first.',
  }, { updatedBy: `user:${a.userId}`, via: 'owner' });

  const bundle = await BRIDGE.exportAgentBundle(a.workspaceId, a.projectId, { userId: a.userId });
  assert.equal(bundle.format, 'rankhub-portable-agent-v1');
  assert.match(bundle.files['SOUL.md'], /Direct Kentucky roofing pro/);
  assert.match(bundle.files['SOUL.md'], /Never invent a measurement/);
  assert.match(bundle.files['HEARTBEAT.md'], /estimate-aging-chase|bid-followup-cadence/);
  assert.match(bundle.files['skills/leak-triage/SKILL.md'], /name: Leak Triage/);

  // Foreign workspace cannot export workspace A's project
  await assert.rejects(() => BRIDGE.exportAgentBundle(b.workspaceId, a.projectId), (e) => e.code === 'not_found');
});

test('live Hermes / OpenClaw MCP client handshake works end to end with a scoped RankHub API key', async () => {
  const t = await tenant();
  const scopes = composeKeyScopes({
    scopes: ['read', 'run', 'write'],
    toolkits: ['harness', 'crm'],
    label: 'hermes-estimator',
  });
  const key = await createKey({
    workspaceId: t.workspaceId,
    userId: t.userId,
    name: 'Hermes BYO-AI Key',
    scopes: [...scopes, 'role:roofing-estimator'],
    maxSpendUsdMonth: 25,
  });

  // Connect real MCP SDK Client through RankHub stdio proxy -> Fastify /api/v1 REST dispatch
  const server = buildStdioServer(async (rest) => {
    const res = await app.inject({
      method: rest.method,
      url: rest.path,
      headers: { authorization: `Bearer ${key.raw}`, 'content-type': 'application/json' },
      payload: rest.body ? JSON.stringify(rest.body) : undefined,
    });
    return { status: res.statusCode, body: JSON.parse(res.body) };
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 'hermes-agent', version: '0.9.0' });
  await client.connect(ct);

  const listed = new Set((await client.listTools()).tools.map((x) => x.name));
  for (const expected of ['harness_brief', 'harness_agent_bridge', 'harness_sop_list', 'harness_routines', 'harness_worklog']) {
    assert.ok(listed.has(expected), `Hermes client must see ${expected}`);
  }

  // 1. Session start: call harness_brief
  const briefRes = await client.callTool({ name: 'harness_brief', arguments: { project: t.projectId } });
  const briefJson = JSON.parse(briefRes.content[0].text);
  assert.equal(briefJson.state, 'ok');
  assert.ok(briefJson.brief?.constitution);

  // 2. Check BYO-AI readiness & client connection kit via harness_agent_bridge
  const readyRes = await client.callTool({
    name: 'harness_agent_bridge',
    arguments: { project: t.projectId, action: 'readiness' },
  });
  const readyJson = JSON.parse(readyRes.content[0].text);
  assert.equal(readyJson.state, 'ok');
  assert.equal(readyJson.readiness.ready, true);
  assert.equal(readyJson.readiness.checks.brief, true);
  assert.equal(readyJson.readiness.checks.worklog_chain_valid, true);

  // 3. Dry-run preview an OpenClaw skill import over MCP
  const previewRes = await client.callTool({
    name: 'harness_agent_bridge',
    arguments: {
      project: t.projectId,
      action: 'preview',
      bundle: {
        soul_md: '# Voice\nCalm estimator.',
        skills: [{ slug: 'valley-check', content: '---\nname: Valley Check\ndescription: Open metal valley inspection\n---\nInspect 24-gauge W-valley.' }],
      },
    },
  });
  const previewJson = JSON.parse(previewRes.content[0].text);
  assert.equal(previewJson.state, 'ok');
  assert.equal(previewJson.preview.sops.length, 1);

  // 4. Verify work log recorded the session calls in the hash chain
  const wlRes = await client.callTool({ name: 'harness_worklog', arguments: { project: t.projectId, limit: 10 } });
  const wlJson = JSON.parse(wlRes.content[0].text);
  assert.equal(wlJson.state, 'ok');
  assert.ok(wlJson.entries.some((e) => e.tool === 'harness/brief'));
  assert.ok(wlJson.entries.some((e) => e.tool === 'harness/agent-bridge'));

  await client.close();
});

test('Classic /harness/bridge, ROS /ros/settings/agent-bridge, and Harness Tab render and import bundles in parity', async () => {
  const t = await tenant();
  const b = browser(t);

  for (const tabUrl of [`/harness?project=${t.projectId}`, `/ros/harness?project=${t.projectId}`]) {
    const res = await b.get(tabUrl);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Portable Agent Bridge/);
  }

  for (const pageUrl of [`/harness/bridge?project=${t.projectId}`, `/ros/settings/agent-bridge?project=${t.projectId}`]) {
    const res = await b.get(pageUrl);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /Hermes Agent/);
    assert.match(res.body, /OpenClaw/);
    assert.match(res.body, /&lt;YOUR_RANKHUB_API_KEY&gt;/);
  }

  const importPost = await b.post(`/ros/settings/agent-bridge?project=${t.projectId}`, {
    bridge_action: 'apply',
    soul_md: '# Voice\nClear and factual.\n- Never guess a roof square count.',
    memory_md: 'Imported from OpenClaw workspace during onboarding.',
    skill_slug: 'gutter-apron-check',
    skill_content: '---\nname: Gutter Apron Check\ndescription: Check drip edge and gutter apron\n---\nVerify ice-and-water tuck.',
  });
  assert.equal(importPost.statusCode, 303);
  assert.doesNotMatch(importPost.headers.location || '', /error=/);

  const notes = await listNotes(t.workspaceId, t.projectId);
  assert.ok(notes.some((n) => /OpenClaw workspace/.test(n.digest)));
  const pending = await listApprovals(t.workspaceId, { projectId: t.projectId, status: 'pending' });
  assert.equal(pending.length, 2, 'both Constitution and SKILL.md proposals queue for owner approval');
});
