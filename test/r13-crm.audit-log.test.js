// test/r13-crm.audit-log.test.js — r13 CRM track (2026-10-06), GHL #85: the workspace audit-log screen.
// Owner/admin only (member and viewer 403); one list across projects of CRM activity, member/role changes, settings and
// the Job Log; filters by type, user, project, date and text; the CSV goes through the formula guard; commission lines
// pass through log-privacy redactLogRows (a viewer without the right reads "amount hidden", and a text search cannot find
// the hidden amount). Another workspace's rows never show. Names are fake fixtures.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { dbAvailable, resetTables, createBrowser } from './helpers.js';

const ok = await dbAvailable();
const { buildApp } = await import('../src/app.js');
const { q, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');
const audit = await import('../src/crm/audit-log.js');
const team = await import('../src/field/team.js');

let app;
before(async () => { assert.ok(ok, 'test database must be available'); app = await buildApp({ logger: false }); });
after(async () => { await app?.close(); await closePool(); });
beforeEach(resetTables);

const session = (userId, workspaceId) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000 });
function client(userId, workspaceId, projectId) {
  const b = createBrowser(app, { cookie: `rh_session=${session(userId, workspaceId)}` });
  return { b, userId, get: (extra = '') => b.get(`/crm/audit-log?project=${projectId}${extra}`), scope: { workspaceId, projectId, userId } };
}
async function tenant(tag) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ plan: 'pro', email: `${tag}-owner@example.com`, password: 'longenough123', workspaceName: `WS ${tag}` });
  await q('UPDATE users SET name=? WHERE id=?', [`Olive ${tag}`, userId]);
  const p1 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'MGR', `${tag}-mgr.example`]);
  const p2 = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'CPS', `${tag}-cps.example`]);
  const user = async (role, name, perms) => {
    const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, `${role}-${name.split(' ')[0].toLowerCase()}-${tag}@example.com`, hashPassword('longenough123'), name, role]);
    if (perms) { const ro = await team.createRole({ workspaceId, projectId: p1.insertId, userId }, { name: `R ${name}`, permissions: perms }); await team.setUserRole({ workspaceId, projectId: p1.insertId, userId }, { user_id: r.insertId, role_id: ro.id }); }
    return client(r.insertId, workspaceId, p1.insertId);
  };
  return { workspaceId, p1: p1.insertId, p2: p2.insertId, owner: client(userId, workspaceId, p1.insertId), user };
}
const act = (t, project, actor, action, detail, at = null) => q(`INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail${at ? ', created_at' : ''}) VALUES (?,?,?,?,NULL,?${at ? ',?' : ''})`, [t.workspaceId, project, actor, action, detail, ...(at ? [at] : [])]);

test('GHL #85: owner/admin only; one list across projects with type, user, project, date and text filters; other workspaces never show', async () => {
  const t = await tenant('al');
  const admin = await t.user('admin', 'Ada Admin');
  const member = await t.user('member', 'Mo Member');
  const viewer = await t.user('viewer', 'Vi Viewer');
  await act(t, t.p1, t.owner.userId, 'contact.created', 'ZqContact created');
  await act(t, t.p2, admin.userId, 'field.member.invited', 'ZqInvite new.hire@example.com');
  await act(t, t.p1, t.owner.userId, 'email.switch', 'ZqSwitch Outbound email turned ON');
  await act(t, t.p1, admin.userId, 'workflow.published', 'ZqWorkflow v1');
  await act(t, t.p1, t.owner.userId, 'contact.updated', 'ZqOld change', '2026-01-05 10:00:00');
  await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said) VALUES (?,?,NULL,'note','ZqJobLine roof measured')", [t.workspaceId, t.p2]);
  const other = await tenant('ot');
  await act(other, other.p1, other.owner.userId, 'contact.created', 'ZqForeign row');

  for (const u of [member, viewer]) {
    const r = await u.get('&format=json');
    assert.equal(r.statusCode, 403, 'member/viewer refused');
    assert.ok(!r.body.includes('ZqContact'));
    // The CSV branch of the shared tool route answers a refused page with 404 "No table to export": still no data.
    const csv = await u.get('&format=csv&table=0');
    assert.ok([403, 404].includes(csv.statusCode), `csv ${csv.statusCode}`);
    assert.ok(!csv.body.includes('ZqContact'));
  }
  const rows = async (c, extra = '') => { const r = await c.get(`&format=json${extra}`); assert.equal(r.statusCode, 200, r.body); return r.json().tables[0].rows; };
  const all = await rows(t.owner);
  const details = all.map(r => r.detail).join('\n');
  for (const s of ['ZqContact', 'ZqInvite', 'ZqSwitch', 'ZqWorkflow', 'ZqOld change', 'ZqJobLine']) assert.ok(details.includes(s), `owner sees ${s}`);
  assert.ok(!details.includes('ZqForeign'), 'another workspace never shows');
  assert.deepEqual(new Set(all.map(r => r.type)), new Set(['CRM records', 'Members and roles', 'Settings', 'Workflows', 'Job Log']));
  assert.ok(all.find(r => r.detail.includes('ZqInvite')).project === 'CPS', 'rows from every project, named');
  assert.equal((await rows(admin)).length, all.length, 'an admin sees the same list');
  // Filters.
  assert.deepEqual((await rows(t.owner, '&type=members')).map(r => r.detail), ['ZqInvite new.hire@example.com']);
  assert.deepEqual((await rows(t.owner, '&type=settings')).map(r => r.detail), ['ZqSwitch Outbound email turned ON']);
  assert.deepEqual((await rows(t.owner, '&type=jobs')).map(r => r.detail), ['ZqJobLine roof measured']);
  assert.ok((await rows(t.owner, '&type=crm')).every(r => r.type === 'CRM records'));
  assert.deepEqual((await rows(t.owner, `&user=${admin.userId}`)).map(r => r.detail).sort(), ['ZqInvite new.hire@example.com', 'ZqWorkflow v1'], 'user filter (Job Log lines carry no user)');
  assert.ok((await rows(t.owner, `&project_filter=${t.p2}`)).every(r => r.project === 'CPS'));
  assert.deepEqual((await rows(t.owner, '&from=2026-01-01&to=2026-01-31')).map(r => r.detail), ['ZqOld change']);
  assert.deepEqual((await rows(t.owner, '&search=workflow')).map(r => r.detail), ['ZqWorkflow v1']);
  const page = await t.owner.get();
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /data-audit-filters/);
  assert.match(page.body, /Export CSV/);
});

test('GHL #85: CSV formula guard; commission lines through redactLogRows (amount hidden, search cannot find it)', async () => {
  const t = await tenant('cs');
  await act(t, t.p1, t.owner.userId, 'contact.updated', '=HYPERLINK("https://evil.example","x")');
  await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said) VALUES (?,?,NULL,'note',?)", [t.workspaceId, t.p1, '+cmd|calc']);
  const repA = await t.user('member', 'Ava Aster', ['jobs.view', 'money.view']);
  const repB = await t.user('member', 'Ben Birch', ['jobs.view', 'money.view']);
  const w = await q('INSERT INTO field_workers (workspace_id, project_id, name, user_id) VALUES (?,?,?,?)', [t.workspaceId, t.p1, 'Ava Aster', repA.userId]);
  await q("INSERT INTO field_log (workspace_id, project_id, job_id, kind, said, subject_worker_id) VALUES (?,?,NULL,'commission',?,?)", [t.workspaceId, t.p1, 'Commission for Ava Aster on plan "Standard": $2,468.00 (Revenue $24,680.00 x 10.00%), pending', w.insertId]);
  const csv = await t.owner.get('&format=csv&table=0');
  assert.equal(csv.statusCode, 200);
  assert.match(csv.headers['content-type'], /text\/csv/);
  assert.match(csv.body, /^When \(UTC\),User,Type,Action,Detail,Project/);
  assert.ok(csv.body.includes(`"'=HYPERLINK(""https://evil.example"",""x"")"`), 'formula cell opens as text');
  assert.ok(csv.body.includes("'+cmd|calc"), 'formula cell opens as text');
  assert.ok(!/(^|,)=HYPERLINK/m.test(csv.body));
  assert.ok(csv.body.includes('$2,468.00'), 'the owner may see every commission amount');
  // The same rows for a viewer who may not see rep A's amount (rep B): redacted before the search runs.
  const asB = await audit.listAudit(repB.scope, {});
  const line = asB.rows.find(r => r.action === 'job.commission');
  assert.equal(line.detail, 'Commission for Ava Aster: amount hidden');
  assert.equal((await audit.listAudit(repB.scope, { search: '2,468' })).rows.length, 0);
  assert.ok((await audit.listAudit(repA.scope, {})).rows.find(r => r.action === 'job.commission').detail.includes('$2,468.00'), 'rep A sees their own');
  assert.ok((await audit.listAudit(t.owner.scope, { search: '2,468' })).rows.length === 1);
  assert.equal(audit.typeOf('field.role.assigned'), 'members');
  assert.equal(audit.typeOf('email.switch'), 'settings');
  assert.equal(audit.typeOf('contact.deleted'), 'crm');
});
