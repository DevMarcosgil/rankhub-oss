// Harness Classic <-> ROS shell parity + Wave 8c landing.lead section reordering.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

for (const flag of ['TAB', 'BRIEF', 'WORKLOG', 'POLICY', 'KEYS', 'SOPS', 'DELEGATE', 'BRAIN', 'CUSTOM_TOOLS', 'SEATS', 'ORG']) {
  process.env['HARNESS_' + flag] = '1';
}
process.env.AGENT_LIBRARY = '1';
process.env.ROS_FULL_SUITE = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-shell-parity';

const { dbAvailable, resetTables, createBrowser } = await import('./helpers.js');
const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, hashPassword, signSession } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const { getConstitution, getOwnerProfile } = await import('../src/harness/constitution.js');
const { getPolicy, listApprovals } = await import('../src/harness/policy.js');
const { getSopSettings } = await import('../src/harness/sops.js');
const { getSeatProfile, saveSeatProfile } = await import('../src/harness/seats.js');
const { writeEntry } = await import('../src/harness/worklog.js');

let app;
let seq = 0;
const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 7 * 86400000 });
const browser = (t) => createBrowser(app, { cookie: `rh_session=${session(t.userId, t.workspaceId)}` });

async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({
    email: `parity-${seq}@example.com`, password: 'longenough123', workspaceName: `Parity Co ${seq}`, plan: 'agency',
  });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Parity Roofing', `parity-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}

async function addMember(t) {
  seq += 1;
  const u = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())',
    [t.workspaceId, `parity-member-${seq}@example.com`, hashPassword('longenough123'), `Member ${seq}`, 'member']);
  const userId = Number(u.insertId);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [userId, t.workspaceId, 'member']);
  return { userId, workspaceId: t.workspaceId };
}

before(async () => {
  assert.ok(ok, 'test database must be available');
  app = await buildApp({ logger: false });
});
after(async () => {
  if (app) await app.close();
  await closePool();
});
beforeEach(async () => { await resetTables(); });

test('Classic /harness/constitution provides full save, owner-profile, and restore parity with ROS /ros/settings/harness', async () => {
  const t = await tenant();
  const other = await tenant();
  const b = browser(t);

  const getRes = await b.get(`/harness/constitution?project=${t.projectId}`);
  assert.equal(getRes.statusCode, 200);
  assert.match(getRes.body, /AI constitution/);
  assert.match(getRes.body, new RegExp(`href="/harness\\?project=${t.projectId}"`));
  assert.equal((await b.get(`/harness/constitution?project=${other.projectId}`)).statusCode, 404);

  const saveRes = await b.post(`/harness/constitution?project=${t.projectId}`, {
    action: 'constitution',
    name: 'Parity Roofing LLC',
    services: 'TPO Roofs\nMetal Flashing',
    cities: 'Lexington, Richmond',
    anchors: 'Inspection | 150',
    voice: 'Plain, honest Kentucky contractor.',
    rules: 'Never send quotes without photos.',
  });
  assert.equal(saveRes.statusCode, 303);
  const c1 = await getConstitution(t.workspaceId, t.projectId);
  assert.equal(c1.record.business.name, 'Parity Roofing LLC');
  assert.equal(c1.record.price_anchors[0].amount_cents, 15000);

  const save2 = await b.post(`/harness/constitution?project=${t.projectId}`, {
    action: 'constitution',
    name: 'Parity Roofing Updated',
    services: 'TPO Roofs',
  });
  assert.equal(save2.statusCode, 303);
  const vBefore = c1.version;
  const restoreRes = await b.post(`/harness/constitution?project=${t.projectId}`, {
    action: 'restore',
    version: String(vBefore),
  });
  assert.equal(restoreRes.statusCode, 303);
  assert.equal((await getConstitution(t.workspaceId, t.projectId)).record.business.name, 'Parity Roofing LLC');

  const profRes = await b.post(`/harness/constitution?project=${t.projectId}`, {
    action: 'profile',
    approver_name: 'Marcos',
    approver_email: 'marcos@example.com',
    decision_style: 'Short numbers first',
  });
  assert.equal(profRes.statusCode, 303);
  assert.equal((await getOwnerProfile(t.workspaceId)).approver_name, 'Marcos');

  const rosRes = await b.get(`/ros/settings/harness?project=${t.projectId}`);
  assert.equal(rosRes.statusCode, 200);
  assert.match(rosRes.body, new RegExp(`/harness/constitution\\?project=${t.projectId}`));
});

test('Classic /harness/ai-permissions edits workspace AI policy in parity with ROS /ros/settings/ai-permissions', async () => {
  const t = await tenant();
  const b = browser(t);

  const getRes = await b.get(`/harness/ai-permissions?project=${t.projectId}`);
  assert.equal(getRes.statusCode, 200);
  assert.match(getRes.body, /name="approve_above_usd"/);
  assert.match(getRes.body, /name="sends"/);

  const postRes = await b.post(`/harness/ai-permissions?project=${t.projectId}`, {
    action: 'save_policy',
    sends: 'draft_only',
    approve_above_usd: '750',
    daily_send_cap: '25',
    approval_ttl_minutes: '720',
    env_max_calls: '250',
    env_max_cost_usd: '15',
  });
  assert.equal(postRes.statusCode, 303);
  const pol = await getPolicy(t.workspaceId);
  assert.equal(pol.record.sends, 'draft_only');
  assert.equal(pol.record.approve_above_usd, 750);
  assert.equal(pol.record.daily_send_cap, 25);
});

test('Classic and ROS SOP binder support curation threshold edits and on-demand Shift Review distillation', async () => {
  const t = await tenant();
  const b = browser(t);

  const getRes = await b.get(`/harness/sops?project=${t.projectId}`);
  assert.equal(getRes.statusCode, 200);
  assert.match(getRes.body, /name="stale_days"/);
  assert.match(getRes.body, /Shift Review/i);

  const setRes = await b.post(`/harness/sops/settings?project=${t.projectId}`, {
    stale_days: '45',
    archive_days: '120',
  });
  assert.equal(setRes.statusCode, 303);
  const settings = await getSopSettings(t.workspaceId);
  assert.equal(settings.stale_days, 45);
  assert.equal(settings.archive_days, 120);

  for (const summary of ['Logged roof estimate draft', 'Attached inspection checklist']) {
    await writeEntry({
      workspaceId: t.workspaceId, projectId: t.projectId, tool: 'field/estimates',
      actor: { kind: 'session', user_id: t.userId }, request: { tool: 'field/estimates', write: true },
      response: { status: 200 }, state: 'written', summary,
      verified: { verified: ['draft_saved'], not_checked: ['none'] },
    });
  }

  const distilClassic = await b.post(`/harness/sops/shift-review?project=${t.projectId}`, {});
  assert.equal(distilClassic.statusCode, 303);
  const pending1 = await listApprovals(t.workspaceId, { status: 'pending', projectId: t.projectId });
  assert.equal(pending1.length, 1);
  assert.equal(pending1[0].tool, 'harness/sop-propose');

  for (const summary of ['Created gutter job', 'Scheduled crew visit']) {
    await writeEntry({
      workspaceId: t.workspaceId, projectId: t.projectId, tool: 'field/board',
      actor: { kind: 'session', user_id: t.userId }, request: { tool: 'field/board', write: true },
      response: { status: 200 }, state: 'written', summary,
      verified: { verified: ['job_created'], not_checked: ['none'] },
    });
  }
  const distilRos = await b.post(`/ros/settings/sops?project=${t.projectId}`, { action: 'shift_review' });
  assert.equal(distilRos.statusCode, 303);
  const pending2 = await listApprovals(t.workspaceId, { status: 'pending', projectId: t.projectId });
  assert.equal(pending2.length, 2);
});

test('Seat settings wrap Classic in harnessPage and preserve ?user=<id> across POST and redirect in both shells', async () => {
  const t = await tenant();
  const m = await addMember(t);
  const b = browser(t);

  const getClassic = await b.get(`/harness/seat?project=${t.projectId}&user=${m.userId}`);
  assert.equal(getClassic.statusCode, 200);
  assert.match(getClassic.body, new RegExp(`href="/harness\\?project=${t.projectId}"`));

  const saveClassic = await b.post(`/harness/seat?project=${t.projectId}&user=${m.userId}`, {
    user: String(m.userId),
    note: 'Classic owner edit for member seat',
    landing_lead: 'sops',
  });
  assert.equal(saveClassic.statusCode, 303);
  assert.match(String(saveClassic.headers.location), new RegExp(`user=${m.userId}`));
  assert.equal((await getSeatProfile(t.workspaceId, m.userId))?.note, 'Classic owner edit for member seat');
  assert.equal(await getSeatProfile(t.workspaceId, t.userId), null, 'owner seat must remain untouched when editing ?user=<memberId>');

  const saveRos = await b.post(`/ros/settings/seat?project=${t.projectId}&user=${m.userId}`, {
    user: String(m.userId),
    note: 'ROS owner edit for member seat',
    landing_lead: 'brain',
  });
  assert.equal(saveRos.statusCode, 303);
  assert.match(String(saveRos.headers.location), new RegExp(`user=${m.userId}`));
  assert.equal((await getSeatProfile(t.workspaceId, m.userId))?.note, 'ROS owner edit for member seat');
});

test('Wave 8c landing.lead reorders the chosen lead section to the top of the Harness Tab in both shells without duplication', async () => {
  const t = await tenant();
  await saveSeatProfile(t.workspaceId, t.userId, { landing: { lead: 'sops' } }, { user_id: t.userId, kind: 'session' });
  const b = browser(t);

  for (const url of [`/harness?project=${t.projectId}`, `/ros/harness?project=${t.projectId}`]) {
    const res = await b.get(url);
    assert.equal(res.statusCode, 200);
    assert.match(res.body, /data-lead-section="sops"/);
    const sopIdx = res.body.indexOf('<h2>SOP binder</h2>');
    const approvalIdx = res.body.indexOf('<h2>AI approval queue</h2>');
    const worklogIdx = res.body.indexOf('<h2>AI activity');
    assert.ok(sopIdx > 0 && approvalIdx > 0 && worklogIdx > 0, `expected sections present on ${url}`);
    assert.ok(sopIdx < approvalIdx && sopIdx < worklogIdx, `SOP binder must lead before approvals and worklog on ${url}`);
    assert.equal(res.body.split('<h2>SOP binder</h2>').length - 1, 1, `SOP binder must render once on ${url}`);
    assert.match(res.body, /AI constitution/);
    assert.match(res.body, /My seat/);
  }
});
