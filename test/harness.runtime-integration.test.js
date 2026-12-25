process.env.HARNESS_RUNTIME = '1';
process.env.HARNESS_POLICY = '1';
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.HARNESS_BRIEF = '1';
process.env.HARNESS_WORKLOG = '1';
process.env.HARNESS_KEYS = '1';
process.env.HARNESS_SIGNING_KEY = 'test-signing-key-w4';
const { dbAvailable, resetTables } = await import('./helpers.js');
const ok = await dbAvailable();
const { q, one, closePool } = await import('../src/db.js');
const { createWorkspaceWithOwner } = await import('../src/auth.js');
const { setWorkspaceApps } = await import('../src/entitlements.js');
const K = await import('../src/api/keys.js');
const { runTool } = await import('../src/api/tools.js');
await import('../src/tools/index.js');
const B = await import('../src/harness/brief.js');
const W = await import('../src/harness/worklog.js');
const { can, permissionFor, parseScopes } = await import('../src/security.js');

let seq = 0;
async function tenant() {
  seq += 1;
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email: `w4-${seq}@example.com`, password: 'longenough123', workspaceName: `W4 Co ${seq}`, plan: 'agency' });
  await setWorkspaceApps(workspaceId, ['seo', 'crm', 'field', 'books', 'concierge', 'pm']);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Acme Roofing', `w4-${seq}.example`]);
  const workspace = await one('SELECT * FROM workspaces WHERE id=?', [workspaceId]);
  const user = await one('SELECT * FROM users WHERE id=?', [userId]);
  return { workspaceId, userId, projectId: Number(p.insertId), workspace, user };
}
const keyAuth = async (t, scopes) => {
  const k = await K.createKey({ workspaceId: t.workspaceId, userId: t.userId, name: 'w4 test', scopes,maxSpendUsdMonth:10 });
  const row = await one('SELECT * FROM api_keys WHERE id=?', [k.id]);
  return { auth: { user: t.user, workspace: t.workspace, kind: 'api-key', scopes: parseScopes(row.scopes), apiKeyId: k.id, apiKey: row }, keyId: k.id, row };
};
const V = { verified: ['test harness check'], not_checked: ['nothing else'] };

before(async () => { assert.ok(ok, 'test database must be available'); });
after(async () => { await closePool(); });
beforeEach(async () => { await resetTables(); });
test('dispatcher binds Brief to key, invalidates changed authority and logs a paused request', async () => {
  const t = await tenant();
  const {auth} = await keyAuth(t,['read','write','run','toolkit:harness']);
  const other = await keyAuth(t,['read','write','run','toolkit:harness']);
  const call = (who, args) => runTool({auth:who, toolkit:'harness',slug:'brief', args:{project:t.projectId,...args}});
  await q("INSERT INTO spend_reservations (id,workspace_id,api_key_id,provider,endpoint,idempotency_key,estimated_usd,state,created_at,review_after) VALUES (UUID(),?,?,'test','fixture',SHA2(UUID(),256),1.25,'reserved',NOW(),NOW())",[t.workspaceId,auth.apiKeyId]);
  const first = await call(auth,{});
  assert.equal(first.body?.brief?.policy_meter?.key?.month_spend_usd,1.25,JSON.stringify(first.body?.error));
  assert.equal(first.body.harness_meter.key.month_spend_usd,1.25);
  assert.equal(first.status,200);
  const proof = first.body.brief_receipt;
  assert.ok(proof);
  assert.equal((await call(auth,{run:true})).status,428);
  assert.equal((await call(other.auth,{run:true,brief_receipt:proof})).status,428);
  assert.equal((await call(auth,{run:true,brief_receipt:proof})).status,200);
  const { changeControl } = await import('../src/harness/controls.js');
  await changeControl({kind:'session',user:t.user,workspace:t.workspace},t.projectId,{kind:'all',target:'',mode:'pause'});
  assert.equal((await call(auth,{})).status,423);
  const rows = await q('SELECT state,request_json FROM harness_work_log WHERE workspace_id=? AND project_id=? ORDER BY sequence_no',[t.workspaceId,t.projectId]);
  assert.equal(rows.at(-1).state,'refused');
  assert.ok(!JSON.stringify(rows).includes(proof));
});
test('checkpoint is immutable within its day and detects truncated history', async () => {
  const t = await tenant();
  const append = () => W.writeEntry({workspaceId:t.workspaceId,projectId:t.projectId,tool:'harness/brief',actor:{kind:'session'},verified:V});
  await append();
  const cp = await W.createCheckpoint(t.workspaceId);
  await append();
  assert.deepEqual(await W.createCheckpoint(t.workspaceId),cp);
  assert.ok((await W.verifyChain(t.workspaceId)).ok);
  await q('DELETE FROM harness_work_log WHERE workspace_id=? AND project_id=?',[t.workspaceId,t.projectId]);
  assert.equal((await W.verifyChain(t.workspaceId)).reason,'checkpoint_mismatch');
});

test('parallel calls cannot overdraw an envelope or charge another workspace', async () => {
  const {ensureEnvelope,reserveEnvelopeCall,getEnvelope,chargeEnvelope} = await import('../src/harness/policy.js');
  const t = await tenant();
  const env = await ensureEnvelope(t.workspaceId,{projectId:t.projectId,label:'only-one',defaults:{max_calls:1}});
  const results = await Promise.all([reserveEnvelopeCall(env),reserveEnvelopeCall(env)]);
  assert.equal(results.filter(Boolean).length,1);
  assert.equal(await reserveEnvelopeCall({...env,workspace_id:t.workspaceId+1}),false);
  await chargeEnvelope(env,{calls:-3,tokens:-1});
  assert.equal((await getEnvelope(t.workspaceId,env.id)).calls_used,1);
});

test('deep approval fields and result state never pass through the redactor unexamined',()=>{
  let value = {secret:'sensitive-sample'};
  for(let i=0;i<9;i++) value={data:value};
  assert.doesNotMatch(JSON.stringify(W.redact(value)),/sensitive-sample/);
});
