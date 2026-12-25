import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtemp,mkdir,readFile,writeFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {entryHashFor} from '../src/harness/worklog-proof.js';
import {anchorCheckpoint, archiveStatus, verifyExport} from '../src/harness/checkpoint-archive.js';

const today = '2026-12-17';
const keys = generateKeyPairSync('ed25519');
const pub = keys.publicKey.export({type:'spki',format:'pem'});
const priv = keys.privateKey.export({type:'pkcs8',format:'pem'});
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(),'rh-proof-'));
  const dir=join(base,'mount'); await mkdir(dir);
  t.after(()=>rm(base,{recursive:true,force:true}));
  const settings = {
    HARNESS_ANCHOR:'1',HARNESS_ANCHOR_DIR:dir,
    HARNESS_ANCHOR_PUBLIC_KEY_FILE:join(base,'public.pem'),
    HARNESS_ANCHOR_PRIVATE_KEY_FILE:join(base,'signing.pem'),
  };
  await writeFile(settings.HARNESS_ANCHOR_PUBLIC_KEY_FILE,pub);
  await writeFile(settings.HARNESS_ANCHOR_PRIVATE_KEY_FILE,priv,{mode:0o600});
  await writeFile(join(dir,'.rankhub-archive'),'rankhub-anchor-v1\n');
  return {dir, settings};
}

function bundle(day=today,n=2) {
  const entries=[];
  for(let i=1;i<=n;i++) {
    const r={workspace_id:7,sequence_no:i,prev_hash:entries.at(-1)?.entry_hash || '',state:'read',tool:'harness/brief',
      actor_json:'{"key_id":12}',created_at:'2026-12-16T14:02:03.000Z',summary:'Fixture'};
    r.entry_hash=entryHashFor(r);
    entries.push(r);
  }
  return {workspace_id:7,entries,checkpoint:{workspace_id:7,checkpoint_date:day,entry_count:n,head_sequence_no:n,head_hash:entries.at(-1)?.entry_hash || '',signature:'a'.repeat(64)}};
}

test('append-only receipt is replay safe and rejects a replacement for the same UTC date',async t=>{
  const {dir,settings}=await fixture(t);
  const a=bundle();
  assert.equal((await archiveStatus(a,settings,today)).state,'missing');
  assert.equal((await anchorCheckpoint(a,settings,today)).state,'verified');
  const raw=await readFile(join(dir,'7-'+today+'.json'),'utf8');
  assert.ok(!raw.includes('Fixture'));
  await anchorCheckpoint(a,settings,today);
  await assert.rejects(anchorCheckpoint(bundle(today,3),settings,today));
  assert.equal(await readFile(join(dir,'7-'+today+'.json'),'utf8'),raw);
  assert.equal((await archiveStatus(a,{...settings,HARNESS_ANCHOR_PRIVATE_KEY_FILE:''},today)).state,'verified');
  assert.equal((await archiveStatus(a,settings,'2026-12-18')).state,'stale');
});

test('verify proof offline against externally pinned key and explicit checkpoint day, disclose suffix',async t=>{
  const {dir,settings}=await fixture(t);
  const a=bundle();
  await anchorCheckpoint(a,settings,today);
  const path=join(dir,'7-'+today+'.json');
  const receipt=JSON.parse(await readFile(path,'utf8'));
  const extended={...a,entries:bundle(today,3).entries};
  assert.equal(verifyExport(extended,receipt,pub,7,today).unanchored,1);
  const file=join(dir,'export.json');
  await writeFile(file,JSON.stringify(extended));
  const args=['scripts/verify-harness-export.mjs',file,path,settings.HARNESS_ANCHOR_PUBLIC_KEY_FILE,'7',today];
  const result=JSON.parse(execFileSync(process.execPath,args,{encoding:'utf8'}));
  assert.equal(result.anchored,2);
  assert.equal(result.unanchored,1);
  assert.throws(()=>verifyExport(a,receipt,pub,8,today));
  assert.throws(()=>verifyExport(a,receipt,pub,7,'2026-12-15'));
  const other=generateKeyPairSync('ed25519').publicKey.export({type:'spki',format:'pem'});
  assert.throws(()=>verifyExport(a,receipt,other,7,today));
  assert.throws(()=>verifyExport(a,{...receipt,signature:'invalid'},pub,7,today));
  for(const field of ['sequence_no','summary','created_at','actor_json','prev_hash','entry_hash']) {
    const changed=structuredClone(a);
    changed.entries[1][field]='modified';
    assert.throws(()=>verifyExport(changed,receipt,pub,7,today),field);
  }
  assert.throws(()=>verifyExport(bundle(today,1),receipt,pub,7,today));
  await writeFile(file,JSON.stringify(bundle(today,1)));
  assert.throws(()=>execFileSync(process.execPath,args,{stdio:'pipe'}));
});

test('valid-looking rewritten chains, missing middle archive, and storage outages fail closed',async t=>{
  const {dir,settings}=await fixture(t);
  const a=bundle('2026-12-15',1);
  await anchorCheckpoint(a,settings,'2026-12-15');
  const changed=bundle('2026-12-16',1);
  changed.entries[0].summary='Replacement';
  changed.checkpoint.head_hash=changed.entries[0].entry_hash=entryHashFor(changed.entries[0]);
  await assert.rejects(anchorCheckpoint(changed,settings,'2026-12-16'));
  await anchorCheckpoint(bundle('2026-12-16'),settings,'2026-12-16');
  await anchorCheckpoint(bundle(today,3),settings,today);
  await rm(join(dir,'7-2026-12-16.json'));
  assert.equal((await archiveStatus(bundle(today,3),settings,today)).state,'failed');
  await rm(join(dir,'.rankhub-archive'));
  assert.equal((await archiveStatus(a,settings,today)).state,'failed');
  await assert.rejects(anchorCheckpoint(a,settings,'2026-12-15'));
});
