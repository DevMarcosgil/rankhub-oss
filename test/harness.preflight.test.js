import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateKeyPairSync} from 'node:crypto';
import {compareReports,readSchema} from '../scripts/harness-preflight.mjs';

const cli=fileURLToPath(new URL('../scripts/harness-preflight.mjs',import.meta.url));
const roles=['web-a','web-b','worker'];
const required='RUNTIME BRIEF WORKLOG POLICY KEYS SOPS DELEGATE ORG TAB'.split(' ');
const optional='BRAIN CUSTOM_TOOLS CUSTOM_CODE SEATS GOALS ANCHOR PACKAGING'.split(' ');
const flags=Object.fromEntries([...required,...optional].map(key=>['HARNESS_'+key,required.includes(key)]));
const canary='must-never-appear-in-reports';
function invoke(args,extra={}) {
  const child=spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:20000,env:{
    NODE_ENV:'test',APP_COMMIT:'a'.repeat(40),JOBS_KEY:canary,DATABASE_URL:'',SESSION_SECRET:canary,
    HARNESS_SIGNING_KEY:canary.repeat(2),RUN_BACKGROUND_JOBS:'0',HARNESS_ANCHOR_PRIVATE_KEY_FILE:'',
    RANKHUB_SETTINGS:JSON.stringify(Object.fromEntries(Object.entries(flags).map(([k,v])=>[k,v?'1':'0']))),
    ...extra,
  }});
  assert.equal((child.stdout+child.stderr).includes(canary),false);
  assert.equal(child.stderr,'');
  const result=JSON.parse(child.stdout);
  assert.equal(child.status,result.ready?0:1);
  return result;
}

test('disabled runtime reads no database and never claims readiness',()=>{
  const r=invoke(['inspect','web-a'],{HARNESS_RUNTIME:'0',DATABASE_URL:canary});
  assert.equal(r.ready,false);
  assert.equal(r.flags.HARNESS_RUNTIME,false);
  assert.ok(r.issues.includes('disabled:HARNESS_RUNTIME'));
  assert.equal(r.schema,null);
  assert.equal(r.database,null);
  assert.ok(!r.issues.includes('database_unavailable'));
});

test('uses packed config and actual environment precedence, redacts invalid config and DB errors',()=>{
  const r=invoke(['inspect','worker'],{HARNESS_KEYS:'0',APP_COMMIT:canary,DATABASE_URL:canary,
    HARNESS_SIGNING_KEY:'',HARNESS_GOALS:'1',VAULT_MASTER_KEY:canary,FLOWS_VAULT_KEY:''});
  assert.equal(r.ready,false);
  assert.equal(r.commit,null);
  assert.equal(r.flags.HARNESS_WORKLOG,true);
  for(const issue of ['disabled:HARNESS_KEYS','missing:APP_COMMIT','missing:HARNESS_SIGNING_KEY',
    'invalid:planner_vault','database_unavailable']) assert.ok(r.issues.includes(issue),issue);
});

test('requires production boot checks and rejects misspelled flag values and custom-code without custom-tools',()=>{
  const r=invoke(['inspect','web-b'],{NODE_ENV:'production',CONNECTOR_ENCRYPTION_KEY:'',APP_URL:'http://localhost',
    HARNESS_CUSTOM_TOOLS:'true',HARNESS_RUNTIME:'1'});
  assert.equal(r.production,true);
  for(const issue of ['missing:SESSION_SECRET','missing:APP_URL','missing:CONNECTOR_ENCRYPTION_KEY','invalid:HARNESS_CUSTOM_TOOLS']) {
    assert.ok(r.issues.includes(issue),issue);
  }
  const codeOnly=invoke(['inspect','web-a'],{HARNESS_CUSTOM_CODE:'1',HARNESS_CUSTOM_TOOLS:'0'});
  assert.ok(codeOnly.issues.includes('invalid:custom_code_requires_custom_tools'));
});

test('an archive signer belongs only on the dedicated worker and must match the public key',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'preflight-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const opts={HARNESS_ANCHOR:'1',HARNESS_ANCHOR_DIR:dir,HARNESS_ANCHOR_PRIVATE_KEY_FILE:dir+'.private',
    HARNESS_ANCHOR_PUBLIC_KEY_FILE:dir+'.public'};
  t.after(()=>Promise.all([opts.HARNESS_ANCHOR_PUBLIC_KEY_FILE,opts.HARNESS_ANCHOR_PRIVATE_KEY_FILE].map(f=>rm(f,{force:true}))));
  const pair=generateKeyPairSync('ed25519');
  await writeFile(join(dir,'.rankhub-archive'),'rankhub-anchor-v1\n');
  await writeFile(opts.HARNESS_ANCHOR_PUBLIC_KEY_FILE,pair.publicKey.export({type:'spki',format:'pem'}));
  const savePrivate=key=>writeFile(opts.HARNESS_ANCHOR_PRIVATE_KEY_FILE,key.export({type:'pkcs8',format:'pem'}),{mode:0o600});
  await savePrivate(generateKeyPairSync('ed25519').privateKey);
  assert.ok(invoke(['inspect','worker'],opts).issues.includes('invalid:archive'));
  await savePrivate(pair.privateKey);
  const worker=invoke(['inspect','worker'],opts);
  assert.match(worker.archiveKey,/^[a-f0-9]{64}$/);
  const web=invoke(['inspect','web-a'],{...opts,RUN_BACKGROUND_JOBS:'1'});
  assert.ok(web.issues.includes('unexpected:archive_signer'));
  assert.ok(web.issues.includes('unexpected:web_jobs'));
  const good=invoke(['inspect','web-b'],{...opts,HARNESS_ANCHOR_PRIVATE_KEY_FILE:''});
  assert.equal(good.archiveKey,worker.archiveKey);
  assert.deepEqual(good.issues,['missing:DATABASE_URL']);
});

test('metadata checks use SELECT only and detect incomplete migration, column and uniqueness gaps',async()=>{
  const queries=[];
  const read=async(sql,params)=>{
    assert.match(sql,/^\s*SELECT\b/i);
    assert.doesNotMatch(sql,/;|\b(?:insert|update|delete|alter|drop|create|replace|call|set|load|outfile)\b/i);
    queries.push(sql);
    if(sql.includes('@@hostname')) return [{dbId:'a'.repeat(64),utcSeconds:Math.floor(Date.now()/1000)}];
    if(sql.includes('information_schema.columns')) return [{tbl:'harness_controls',col:'mode'},{tbl:'harness_custom_tool_versions',col:'tier'}];
    if(sql.includes('schema_migrations')) return [{name:'850_harness_controls.sql',state:'failed',checksum:canary}];
    return [];
  };
  const r=await readSchema(read,{...flags,HARNESS_GOALS:true,HARNESS_CUSTOM_TOOLS:true,HARNESS_CUSTOM_CODE:true,HARNESS_SEATS:true});
  assert.ok(queries.length>=4);
  assert.ok(!JSON.stringify(r).includes(canary));
  for(const issue of ['column:harness_controls.stopped_at','table:harness_goals','unique:jobs.active_dedupe_key',
    'migration:850_harness_controls.sql','column:harness_custom_tool_versions.code_json',
    'migration:848_harness_wave8b_custom_code.sql','table:harness_seat_profiles',
    'unique:harness_seat_profiles.workspace_id,user_id','migration:849_harness_wave8c_seat_profiles.sql']) {
    assert.ok(r.issues.includes(issue),issue);
  }
});

function sample(role) {
  return {format:1,role,checkedMs:Date.now(),production:true,commit:'a'.repeat(40),flags:{...flags},
    webJobs:role==='worker'?null:false,database:'b'.repeat(64),schema:'c'.repeat(64),code:'d'.repeat(64),archiveKey:null,ready:true,issues:[]};
}
test('offline comparison rejects partial, duplicate, stale, incomplete and failed snapshots',()=>{
  const reports=roles.map(sample);
  assert.equal(compareReports(reports).ready,true);
  const bad=patch=>compareReports([...reports.slice(0,2),{...reports[2],...patch}]);
  assert.equal(compareReports(reports.slice(0,2)).ready,false);
  for(const patch of [{role:'web-b'},{ready:false},{issues:[canary]},{checkedMs:Date.now()-3600000},
    {checkedMs:Date.now()+3600000},{commit:null},{schema:null},{database:null},{flags:{}},{format:2},
    {flags:{...flags,HARNESS_KEYS:false}},{flags:{...flags,HARNESS_ANCHOR:true}}]){
    const result=bad(patch);
    assert.equal(result.ready,false);
    assert.ok(!JSON.stringify(result).includes(canary));
  }
});

test('a different public archive key on one slot blocks comparison',()=>{
  const reports=roles.map(sample);
  for(const r of reports) {r.flags.HARNESS_ANCHOR=true;r.archiveKey='5'.repeat(64);}
  assert.equal(compareReports(reports).ready,true);
  reports[1].archiveKey='9'.repeat(64);
  assert.deepEqual(compareReports(reports).issues,['mismatch:archiveKey']);
});

test('offline CLI reports every drift class, never echoes file names or arbitrary report content',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'preflight-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const files=roles.map(role=>join(dir,role+'.json'));
  const reports=roles.map(sample);
  Object.assign(reports[1],{commit:'b'.repeat(40),production:false,webJobs:true});
  Object.assign(reports[2],{database:'d'.repeat(64),schema:'e'.repeat(64),code:'f'.repeat(64)});
  reports[2].flags.HARNESS_BRAIN=true;
  await Promise.all(reports.map((r,i)=>writeFile(files[i],JSON.stringify(r))));
  const result=invoke(['compare',...files],{DATABASE_URL:canary,RANKHUB_SETTINGS:canary});
  for(const drift of ['commit','schema','database','production','webJobs','code','HARNESS_BRAIN']){
    assert.ok(result.issues.includes('mismatch:'+drift),drift);
  }
  await writeFile(files[2],canary);
  assert.equal(invoke(['compare',...files]).ready,false);
  assert.equal(invoke(['compare',...files.slice(0,2),join(dir,canary)]).ready,false);
});

test('all three snapshots compare on an already migrated isolated lab database',{skip:!process.env.TEST_DATABASE_URL},async t=>{
  const url=process.env.TEST_DATABASE_URL;
  assert.match(new URL(url).pathname,/^\/rankhub_test[_a-z0-9]*$/i);
  const dir=await mkdtemp(join(tmpdir(),'preflight-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const files=[];
  for(const role of roles) {
    const r=invoke(['inspect',role],{DATABASE_URL:url});
    assert.deepEqual(r.issues,[]);
    assert.equal(r.ready,true);
    assert.equal(JSON.stringify(r).includes(url),false);
    files.push(join(dir,role+'.json'));
    await writeFile(files.at(-1),JSON.stringify(r));
  }
  assert.equal(invoke(['compare',...files]).ready,true);
  const options={DATABASE_URL:url,HARNESS_CUSTOM_TOOLS:'1',HARNESS_CUSTOM_CODE:'1',HARNESS_SEATS:'1',HARNESS_GOALS:'1',HARNESS_BRAIN:'1',
    HARNESS_FIELD_CAPTURE:'1',HARNESS_MONEY_OUT:'1',HARNESS_DETECTORS:'1',HARNESS_VERTICAL_PACKS:'1',HARNESS_CUSTODY_EXPORT:'1',
    FLOWS_ROUTINES:'1',AGENT_TEMPLATES:'1',AGENT_MARKET:'1',HARNESS_MARKET_TXN:'1',VAULT_MASTER_KEY:canary.repeat(2)};
  const full=invoke(['inspect','worker'],options);
  assert.deepEqual(full.issues,[]);
  assert.equal(full.flags.HARNESS_FIELD_CAPTURE,true);
  assert.equal(full.flags.HARNESS_MONEY_OUT,true);
  assert.equal(full.flags.HARNESS_DETECTORS,true);
  assert.equal(full.flags.HARNESS_MARKET_TXN,true);
  assert.equal(full.flags.HARNESS_VERTICAL_PACKS,true);
  assert.equal(full.flags.HARNESS_CUSTODY_EXPORT,true);
  assert.ok(invoke(['inspect','worker'],{...options,VAULT_MASTER_KEY:''}).issues.includes('invalid:custom_vault'));
  assert.ok(invoke(['inspect','web-a'],{...options,AGENT_MARKET:'0',HARNESS_MARKET_TXN:'1'}).issues.includes('invalid:market_txn_requires_agent_market'));
});

test('Stage 6-9 and takeover/routines schema checks detect missing tables, columns, unique keys and migrations',async()=>{
  const read=async(sql)=>{
    if(sql.includes('@@hostname')) return [{dbId:'a'.repeat(64),utcSeconds:Math.floor(Date.now()/1000)}];
    if(sql.includes('information_schema.columns')) return [{tbl:'harness_delegated_runs',col:'id'},{tbl:'va_routine_findings',col:'id'},{tbl:'va_market_sales',col:'id'}];
    return [];
  };
  const r=await readSchema(read,{...flags,FLOWS_ROUTINES:true,HARNESS_FIELD_CAPTURE:true,HARNESS_MONEY_OUT:true,
    AGENT_TEMPLATES:true,AGENT_MARKET:true,HARNESS_MARKET_TXN:true});
  for(const issue of [
    'column:harness_delegated_runs.takeover_state','column:harness_delegated_runs.handback_gate','migration:897_harness_takeover.sql',
    'column:va_routine_findings.acked_at','column:va_routine_findings.task_id','migration:896_harness_routines_inbox.sql',
    'table:harness_field_captures','unique:harness_field_captures.workspace_id,client_uuid','migration:907_harness_field_captures.sql',
    'table:harness_payout_instructions','migration:908_harness_payout_instructions.sql',
    'table:va_company_templates','unique:va_company_templates.workspace_id,slug','migration:890_agent_company_templates.sql',
    'table:va_market_listings','migration:891_agent_market.sql',
    'table:va_market_connect_accounts','table:va_market_exclusivity','column:va_market_sales.collection_status','migration:913_market_txn.sql',
  ]) {
    assert.ok(r.issues.includes(issue),`expected preflight issue ${issue}, got ${JSON.stringify(r.issues)}`);
  }
});

