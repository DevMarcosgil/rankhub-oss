// Public receipts contain no business data. A worker with a separate Ed25519
// key signs a commitment to the immutable checkpoint and its exact export prefix.
// The offline verifier imports this module without booting the application.
import {createHash,createPrivateKey,createPublicKey,sign,verify} from 'node:crypto';
import {open,readFile,readdir,lstat,realpath} from 'node:fs/promises';
import {isAbsolute,join,relative,sep} from 'node:path';
import {canonical,verifyWorkRows} from './worklog-proof.js';

const format='rankhub-anchor-v1';
const utcDay=()=>new Date().toISOString().slice(0,10);
const hash=value=>createHash('sha256').update(canonical(value)).digest('hex');
const validDay=day=>typeof day==='string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0,10)===day;
const positive=n=>Number.isSafeInteger(n) && n>0;
function check(condition,code) {
  if(!condition) throw Object.assign(new Error(code),{code,archive:true});
}

function publicKey(pem) {
  check(typeof pem==='string' && pem.startsWith('-----BEGIN PUBLIC KEY-----'),'invalid_archive_public_key');
  const key=createPublicKey(pem);
  check(key.asymmetricKeyType==='ed25519','invalid_archive_public_key');
  return key;
}

function validateRows(bundle,workspace) {
  check(positive(workspace) && bundle?.workspace_id===workspace && Array.isArray(bundle.entries) &&
    bundle.entries.every(r=>r?.workspace_id===workspace),'workspace_mismatch');
  const verified=verifyWorkRows(bundle.entries);
  check(verified.ok,'invalid_local_chain');
  return verified;
}

// A single pass covers every archived prefix, including fields (e.g. timestamps)
// outside the original row hash. Normalize Dates exactly as the JSON export does.
function prefixDigest(entries) {
  const stream=createHash('sha256').update(format+'\n');
  let cursor=0;
  return n=>{
    check(positive(n) && n>=cursor && n<=entries.length,'invalid_archive_length');
    while(cursor<n) stream.update(canonical(JSON.parse(JSON.stringify(entries[cursor++])))).update('\n');
    return stream.copy().digest('hex');
  };
}

function commitment(bundle,checkpoint,day,previous,digest) {
  const n=checkpoint?.entry_count;
  check(positive(n) && n===checkpoint.head_sequence_no && n<=bundle.entries.length &&
    checkpoint.head_hash===bundle.entries[n-1].entry_hash && bundle.workspace_id===checkpoint.workspace_id &&
    validDay(day) && checkpoint.checkpoint_date===day &&
    typeof checkpoint.signature==='string' && /^[a-f0-9]{64}$/.test(checkpoint.signature),'invalid_checkpoint');
  return {format,workspace_id:bundle.workspace_id,checkpoint_date:day,entry_count:n,
    head_hash:checkpoint.head_hash,checkpoint_digest:hash(checkpoint),export_digest:digest(n),previous};
}

function authenticate(receipt,key,workspace,day) {
  const payload=receipt?.payload;
  check(payload?.format===format && payload.workspace_id===workspace && payload.checkpoint_date===day &&
    typeof receipt.signature==='string' && /^[A-Za-z0-9+/]{86}==$/.test(receipt.signature),'invalid_receipt');
  const sig=Buffer.from(receipt.signature,'base64');
  check(sig.toString('base64')===receipt.signature && verify(null,Buffer.from(canonical(payload)),key,sig),'invalid_archive_signature');
  return payload;
}

export function verifyExport(bundle,receipt,pem,workspace,day) {
  const payload=authenticate(receipt,publicKey(pem),workspace,day);
  const chain=validateRows(bundle,workspace);
  const expected=commitment(bundle,bundle.checkpoint,day,payload.previous,prefixDigest(bundle.entries));
  check(canonical(payload)===canonical(expected),'archive_mismatch');
  return {ok:true,workspace_id:workspace,checkpoint_date:day,anchored:payload.entry_count,
    unanchored:bundle.entries.length-payload.entry_count,legacy:chain.legacy || []};
}

async function readRegular(file,max=8192) {
  const st=await lstat(file);
  check(st.isFile() && st.size>0 && st.size<=max,'invalid_archive_file');
  return readFile(file,'utf8');
}

async function inspect(bundle,settings,today) {
  const ws=bundle.workspace_id;
  check(positive(ws) && validDay(today),'invalid_archive_scope');
  const root=settings.HARNESS_ANCHOR_DIR;
  const keyFile=settings.HARNESS_ANCHOR_PUBLIC_KEY_FILE;
  check(isAbsolute(root || '') && isAbsolute(keyFile || ''),'archive_not_configured');
  // Require an operator-provisioned mount marker. Never create directories or
  // silently fall back to the application host after an unmount.
  check((await lstat(root)).isDirectory() && (await readRegular(join(root,'.rankhub-archive'))).trim()===format,'archive_mount_invalid');
  const key=publicKey(await readRegular(keyFile));
  const names=(await readdir(root)).filter(name=>name.startsWith(ws+'-') && name.endsWith('.json')).sort();
  const digest=prefixDigest(bundle.entries);
  let prior=null,latest=null;
  for(const file of names) {
    const day=file.slice(String(ws).length+1,-5);
    check(validDay(day) && day<=today,'archive_date_invalid');
    const receipt=JSON.parse(await readRegular(join(root,file)));
    const payload=authenticate(receipt,key,ws,day);
    check(payload.previous===prior,'archive_history_gap');
    check(payload.export_digest===digest(payload.entry_count) && payload.head_hash===bundle.entries[payload.entry_count-1].entry_hash,'archive_history_changed');
    prior=hash(receipt);
    latest=payload;
  }
  if(latest) {
    const cp=bundle.checkpoint;
    check(cp && cp.workspace_id===ws && cp.checkpoint_date>=latest.checkpoint_date &&
      cp.entry_count>=latest.entry_count,'archive_rollback');
    if(cp.checkpoint_date===latest.checkpoint_date) {
      check(hash(cp)===latest.checkpoint_digest,'checkpoint_replaced');
    }
  }
  return {key,root,prior,latest,digest};
}

export async function archiveStatus(bundle,settings=process.env,today=utcDay()) {
  try {
    const {latest}=await inspect(bundle,settings,today);
    if(!latest) return {state:'missing'};
    return {state:latest.checkpoint_date===today?'verified':'stale',checkpoint_date:latest.checkpoint_date,
      head_sequence_no:latest.entry_count};
  } catch(e) {
    return {state:'failed',code:e.archive ? e.code : 'archive_unavailable'};
  }
}

export async function anchorCheckpoint(bundle,settings=process.env,today=utcDay()) {
  const ws=bundle.workspace_id;
  check(settings.HARNESS_ANCHOR==='1','archive_disabled');
  validateRows(bundle,ws);
  const {key,root,prior,latest,digest}=await inspect(bundle,settings,today);
  const payload=commitment(bundle,bundle.checkpoint,today,prior,digest);
  if(latest?.checkpoint_date!==today) {
    const file=settings.HARNESS_ANCHOR_PRIVATE_KEY_FILE;
    check(isAbsolute(file || ''),'archive_signer_missing');
    const rel=relative(await realpath(root),await realpath(file));
    check(rel.startsWith('..'+sep) || isAbsolute(rel),'archive_key_inside_archive');
    const signer=createPrivateKey(await readRegular(file));
    check(signer.asymmetricKeyType==='ed25519' && createPublicKey(signer).equals(key),'archive_key_mismatch');
    const receipt={payload,signature:sign(null,Buffer.from(canonical(payload)),signer).toString('base64')};
    // No truncation, rename, delete or replacement path. A competing writer
    // must have persisted exactly the same valid checkpoint to be accepted.
    const path=join(root,ws+'-'+today+'.json');
    let handle;
    try {
      handle=await open(path,'wx',0o640);
      await handle.writeFile(canonical(receipt)+'\n');
      await handle.sync();
    } catch(e) {
      if(e.code!=='EEXIST') throw e;
    } finally { await handle?.close(); }
  }
  const status=await archiveStatus(bundle,settings,today);
  check(status.state==='verified',status.code || 'archive_write_incomplete');
  return status;
}
