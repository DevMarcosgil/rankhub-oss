import test,{before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {mkdtemp,writeFile,mkdir,rm,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';

process.env.HARNESS_WORKLOG='1';
process.env.HARNESS_RUNTIME='1';
process.env.HARNESS_SIGNING_KEY='test-archive-local';
process.env.HARNESS_ANCHOR='1';
const {dbAvailable,resetTables}=await import('./helpers.js');
const {q,closePool}=await import('../src/db.js');
const {createWorkspaceWithOwner}=await import('../src/auth.js');
const {writeEntry,verifyChain,exportBundle}=await import('../src/harness/worklog.js');
const {harnessCheckpointDailyHandler}=await import('../src/harness/checkpoint-job.js');
const {verifyExport}=await import('../src/harness/checkpoint-archive.js');
const base=await mkdtemp(join(tmpdir(),'rh-archive-db-'));
const mount=join(base,'archive');
const pair=generateKeyPairSync('ed25519');
const pub=pair.publicKey.export({type:'spki',format:'pem'});
before(async()=>{
  assert.ok(await dbAvailable());
  process.env.HARNESS_ANCHOR_DIR=mount;
  process.env.HARNESS_ANCHOR_PUBLIC_KEY_FILE=join(base,'pub.pem');
  process.env.HARNESS_ANCHOR_PRIVATE_KEY_FILE=join(base,'signer.pem');
  await writeFile(process.env.HARNESS_ANCHOR_PUBLIC_KEY_FILE,pub);
  await writeFile(process.env.HARNESS_ANCHOR_PRIVATE_KEY_FILE,pair.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});
});
after(async()=>{await closePool(); await rm(base,{recursive:true,force:true});});
beforeEach(async()=>{await resetTables();await mkdir(mount,{recursive:true});});
async function tenant() {
  const {workspaceId}=await createWorkspaceWithOwner({email:'test-anchor@example.com',password:'Example-test-1234',workspaceName:'Demo',plan:'agency'});
  await writeEntry({workspaceId,tool:'harness/brief',actor:{user_id:1},costUsd:0.00123,verified:{verified:[],not_checked:['pending']}});
  return workspaceId;
}
test('daily publication signs exact export, detects metadata and suffix attacks and refuses to replace a bad day',async()=>{
  const ws=await tenant();
  const day=new Date().toISOString().slice(0,10);
  await writeFile(join(mount,'.rankhub-archive'),'rankhub-anchor-v1\n');
  assert.equal((await verifyChain(ws)).external.state,'missing');
  assert.equal((await harnessCheckpointDailyHandler()).result.anchored,1);
  assert.equal((await harnessCheckpointDailyHandler()).result.anchored,1);
  const bundle=JSON.parse(JSON.stringify(await exportBundle(ws)));
  assert.equal(bundle.chain.external.state,'verified');
  const proof=JSON.parse(await readFile(join(mount,ws+'-'+day+'.json'),'utf8'));
  assert.equal(verifyExport(bundle,proof,pub,ws,day).anchored,1);
  await q('UPDATE harness_work_log SET created_at=DATE_SUB(created_at,INTERVAL 1 HOUR) WHERE workspace_id=?',[ws]);
  assert.equal((await verifyChain(ws)).external.state,'failed');
  await assert.rejects(harnessCheckpointDailyHandler(),{code:'external_checkpoint_failed'});
  await q('DELETE FROM harness_work_log WHERE workspace_id=?',[ws]);
  await q('DELETE FROM harness_checkpoints WHERE workspace_id=?',[ws]);
  assert.equal((await verifyChain(ws)).ok,false);
});
test('missing archive mount surfaces a failed worker attempt and failed owner health',async()=>{
  const ws=await tenant();
  await rm(join(mount,'.rankhub-archive'),{force:true});
  await assert.rejects(harnessCheckpointDailyHandler(),{code:'external_checkpoint_failed'});
  assert.equal((await verifyChain(ws)).external.state,'failed');
});

test('workspace-wide export requires a direct owner session',async()=>{
  const workspaceId=await tenant();
  await import('../src/tools/harness.js');
  const {getTool}=await import('../src/tools/registry.js');
  const tool=getTool('harness/activity-verify');
  const workspace={id:workspaceId};
  const owner={kind:'session',workspace,user:{id:1,role:'owner'}};
  const execute=auth=>tool.handler({workspace,req:{auth}});
  for(const auth of [{...owner,kind:'api-key',apiKeyId:1},{...owner,user:{id:1,role:'admin'}},{...owner,internal:true}]) {
    const denied=await execute(auth);
    assert.equal(denied.statusCode,403);
    assert.equal(denied.bundle,undefined);
  }
  assert.equal((await execute(owner)).bundle.workspace_id,workspaceId);
});
