import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareOwner, localSettings, checkOwnerDatabase } from '../scripts/local-owner.mjs';

const database='mysql://local:example@127.0.0.1:3307/rankhub_owner_review';
const make=async()=>prepareOwner(await mkdtemp(join(tmpdir(),'rankhub-review-')));
test('an owner starts with random credentials in a private file with no replacement on a second run',async()=>{
  const path=await make();
  const data=JSON.parse(await readFile(path,'utf8'));
  if (process.platform!=='win32') assert.equal((await stat(path)).mode&0o077,0);
  assert.ok(data.password.length>=24);
  assert.notEqual(data.password,JSON.parse(await readFile(await make(),'utf8')).password);
  await assert.rejects(prepareOwner(join(path,'..')),{code:'EEXIST'});
  assert.equal(JSON.parse(await readFile(path,'utf8')).password,data.password);
});
test('local startup accepts only the dedicated loopback schema, without inherited secrets or paid workers',async()=>{
  const path=await make();
  const args={...JSON.parse(await readFile(path,'utf8')),database};
  for(const bad of ['mysql://local:example@remote.invalid/rankhub_owner_review',database+'?foo=1',
    database.replace('owner_review','production'),database.replace('local:example','root'),'',null,42]){
    assert.throws(()=>localSettings({...args,database:bad},'/tmp/work'),/local database/);
  }
  const env=localSettings(args,'/tmp/work');
  assert.equal(Buffer.from(env.CONNECTOR_ENCRYPTION_KEY,'base64').length,32);
  assert.equal(env.APP_URL,'http://127.0.0.1:3047');
  assert.equal(env.SIGNUP_ENABLED,'0');
  assert.equal(env.RUN_BACKGROUND_JOBS,'0');
  assert.equal(env.ROS_FULL_SUITE,'1');
  assert.equal(env.CONTRACTOR_ONBOARDING,'1');
  assert.equal(env.DATABASE_URL,database);
  for (const key of ['OWNER_PASSWORD','OWNER_EMAIL','RANKHUB_SETTINGS','SMTP_PASS','DATAFORSEO_LOGIN','BILLING_STRIPE_SECRET_KEY']) {
    assert.equal(env[key],undefined);
  }
});
test('existing databases must belong to this private review, and restarting cannot create another owner',async()=>{
  const owner='example@example.org';
  assert.equal(await checkOwnerDatabase(async()=>[],owner),'create');
  assert.equal(await checkOwnerDatabase(async sql=>sql.includes('information_schema')?[{}]:[{email:owner}],owner),'resume');
  for (const rows of [[],[{email:'other@example.org'}],[{email:owner},{email:owner}]]) {
    await assert.rejects(checkOwnerDatabase(async sql=>sql.includes('information_schema')?[{}]:rows,owner),/different/);
  }
});
