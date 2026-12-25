#!/usr/bin/env node
// Operator command only. The offline comparator imports no app code or database driver.
// Never include raw options, exceptions, server names, file paths, or env contents in output.
import {createHash,createPublicKey,createPrivateKey} from 'node:crypto';
import {readFile,lstat,realpath} from 'node:fs/promises';
import {join,isAbsolute,relative,sep} from 'node:path';
import {pathToFileURL} from 'node:url';

const roles=['web-a','web-b','worker'];
const required='RUNTIME BRIEF WORKLOG POLICY KEYS SOPS DELEGATE ORG TAB'.split(' ').map(k=>'HARNESS_'+k);
const baseSwitches=[...required,'HARNESS_BRAIN','HARNESS_CUSTOM_TOOLS','HARNESS_CUSTOM_CODE','HARNESS_SEATS','HARNESS_GOALS','HARNESS_ANCHOR','HARNESS_PACKAGING'];
const extendedSwitches=['HARNESS_FIELD_CAPTURE','HARNESS_MONEY_OUT','HARNESS_DETECTORS','HARNESS_MARKET_TXN','HARNESS_VERTICAL_PACKS','HARNESS_CUSTODY_EXPORT','FLOWS_ROUTINES','AGENT_TEMPLATES','AGENT_MARKET'];
const switches=[...baseSwitches,...extendedSwitches];
const hash=v=>createHash('sha256').update(v).digest('hex');
const digest=v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v);
const revision=v=>typeof v==='string' && /^[a-f0-9]{40}$/.test(v);
const source=path=>readFile(new URL('../'+path,import.meta.url),'utf8');

// The deploy stamp can be stale on code-only deployments. Compare critical files as
// well without relying on a .git directory in the deployed application archive.
async function codeDigest(flags) {
  const paths=['config','app','server','worker','jobs','auth','api/keys','api/tools','api/v1','api/mcp','api/mcp-catalog','api/mcp-tools','tools/harness',
    'ros/harness-tab-plugin','ros/harness-worklog-plugin','ros/harness-bridge-plugin','ros/ros-request-scope',
    'agents/org','harness/brief','harness/approval-identity','harness/sops','harness/shift-review','harness/run-panel',
    'harness/controls','harness/delegation','harness/delegated-worker','harness/managed-run','harness/policy',
    'harness/runtime-gate','harness/worklog','harness/worklog-proof','harness/checkpoint-archive','harness/checkpoint-job','harness/tab',
    'harness/verify','harness/takeover','harness/agent-bridge','harness/chat','harness/chat-panel'];
  if(flags.HARNESS_BRAIN) paths.push('harness/brain/ingest','harness/brain/sources','harness/brain/search');
  if(flags.HARNESS_GOALS) paths.push('harness/goals','harness/model-planner','harness/goal-scope','harness/goal-panel');
  if(flags.HARNESS_CUSTOM_TOOLS) paths.push('harness/custom-tools','harness/custom-tools-run','harness/packaging-io','ros/harness-custom-tools-plugin');
  if(flags.HARNESS_CUSTOM_CODE) paths.push('harness/code-sandbox');
  if(flags.HARNESS_SEATS) paths.push('harness/seats','ros/harness-seats-plugin');
  if(flags.HARNESS_PACKAGING) paths.push('ros/harness-packaging-plugin');
  if(flags.FLOWS_ROUTINES) paths.push('flows/routines','harness/routines-inbox');
  if(flags.HARNESS_FIELD_CAPTURE) paths.push('harness/field-capture');
  if(flags.HARNESS_MONEY_OUT) paths.push('harness/money-out');
  if(flags.HARNESS_DETECTORS) paths.push('harness/detectors');
  if(flags.AGENT_TEMPLATES) paths.push('agents/templates','agents/builtin-templates');
  if(flags.AGENT_MARKET) paths.push('agents/market');
  if(flags.HARNESS_MARKET_TXN) paths.push('agents/market-txn','agents/exclusivity-ledger');
  if(flags.HARNESS_VERTICAL_PACKS) paths.push('agents/vertical-packs');
  if(flags.HARNESS_CUSTODY_EXPORT) paths.push('harness/custody-export','ros/harness-custody-plugin');
  return hash(JSON.stringify(await Promise.all(paths.map(async p=>hash((await source('src/'+p+'.js')).replace(/\r\n/g,'\n'))))));
}

// Critical dependencies for strict dispatch, approvals, receipts and the contracted
// worker operations. Optional adapters are required only if actually enabled.
function requirements(flags) {
  const columns={
    workspaces:'id plan', projects:'id workspace_id', users:'id workspace_id role deactivated_at email_verified_at',
    api_keys:'id workspace_id created_by key_hash scopes revoked_at expires_at last_used_at rate_per_min is_master max_spend_usd_month',
    jobs:'id workspace_id type payload state run_after attempts failures dedupe_key active_dedupe_key lease_token lease_expires_at',
    runtime_heartbeats:'id kind heartbeat_at scheduler_at stopped_at',
    spend_reservations:'id workspace_id api_key_id idempotency_key estimated_usd actual_usd state created_at crm_ai_usage_id',
    budget_locks:'lock_key',usage_ledger:'workspace_id ts cost_usd',
    harness_controls:'workspace_id project_id kind target mode stopped_at revision changed_by changed_at',
    harness_work_log:'workspace_id project_id sequence_no tool actor_json role_id request_json response_json result_state_json state cost_usd verified_json prev_hash entry_hash created_at',
    harness_checkpoints:'workspace_id checkpoint_date head_sequence_no head_hash entry_count signature',
    harness_memory_notes:'workspace_id project_id current_revision',harness_memory_revisions:'workspace_id note_id revision',
    harness_approvals:'id workspace_id project_id tool action payload_json requester_json policy_version policy_hash status envelope_id expires_at decision_json result_json decided_at',
    harness_run_envelopes:'id workspace_id project_id role_id max_calls max_wall_ms max_tokens max_cost_usd calls_used tokens_used cost_used status started_at',
    harness_delegated_runs:'id workspace_id project_id request actor_json status envelope_id tool_families_json evaluator_status result_json takeover_state takeover_by_user_id takeover_at takeover_note handback_gate',
    harness_delegated_items:'id workspace_id project_id ordinal run_id status evidence_json updated_by_json',
    brain_documents:'id workspace_id project_id collection slug version status body_md',brain_chunks:'workspace_id project_id document_id text',
    va_agent_hires:'workspace_id project_id package_id budget_cap_cents',va_agent_packages:'workspace_id slug status budget_cap_cents',
    va_flow_executions:'workspace_id project_id trigger_source',
    crm_contacts:'workspace_id project_id id name deleted_at merged_into_id',
    crm_tasks:'workspace_id project_id id contact_id title due_at',
    field_jobs:'workspace_id project_id id contact_id address archived_at deleted_at',
    crm_documents:'workspace_id project_id id contact_id kind field_job_id status template_id subtotal_cents discount_cents tax_cents roofr_fee_cents total_cents paid_cents credited_cents due_date',
    crm_estimate_templates:'workspace_id project_id id name kind revision archived_at',
    crm_document_lines:'workspace_id project_id document_id line_total_cents',
    crm_conversations:'workspace_id project_id id contact_id channel',
    crm_messages:'workspace_id project_id id conversation_id direction status body',
  };
  const unique=['jobs.active_dedupe_key','spend_reservations.idempotency_key',
    'harness_controls.workspace_id,project_id,kind,target','harness_work_log.workspace_id,sequence_no',
    'harness_checkpoints.workspace_id,checkpoint_date'];
  const migrations=['832_harness_worklog.sql','842_harness_approvals.sql','843_harness_wave5_brain_delegation.sql',
    '845_harness_wave7_agent_org.sql','850_harness_controls.sql','897_harness_takeover.sql'];
  if(flags.HARNESS_BRAIN) {
    columns.brain_documents+=' source_id source_modified_at pinned';
    columns.brain_sources='workspace_id project_id scope_json status consent_json credential_cipher';
    columns.brain_ingest_jobs='workspace_id project_id source_id status quarantined_count';
    columns.brain_collisions='workspace_id project_id status';
    migrations.push('844_harness_wave6_brain.sql');
  }
  if(flags.HARNESS_CUSTOM_TOOLS) {
    columns.harness_custom_tools='id workspace_id slug status active_version_id author_user_id author_api_key_id health_status';
    columns.harness_custom_tool_versions='id workspace_id tool_id version_num endpoint_json tier content_hash status';
    columns.harness_custom_tool_secrets='workspace_id name sealed_value';
    columns.harness_custom_tool_grants='workspace_id user_id granted_by_user_id';
    columns.harness_custom_tool_usage='workspace_id tool_id month calls errors';
    unique.push('harness_custom_tools.workspace_id,slug','harness_custom_tool_versions.tool_id,version_num');
    migrations.push('847_harness_wave8a_custom_tools.sql');
  }
  if(flags.HARNESS_CUSTOM_CODE) {
    columns.harness_custom_tool_versions=(columns.harness_custom_tool_versions?columns.harness_custom_tool_versions+' ':'')+'code_json';
    migrations.push('848_harness_wave8b_custom_code.sql');
  }
  if(flags.HARNESS_SEATS) {
    columns.harness_seat_profiles='id workspace_id user_id default_project_id default_role_id profile_name note posture_json posture_ceiling_json brain_collections_json sop_collections_json theme_json landing_json';
    unique.push('harness_seat_profiles.workspace_id,user_id');
    migrations.push('849_harness_wave8c_seat_profiles.sql');
  }
  if(flags.HARNESS_GOALS) {
    columns.harness_goals='id workspace_id project_id user_id api_key_id contact_id request_id revision goal status reason clarification plan_json reservation_id run_id';
    columns.harness_goal_connections='workspace_id project_id user_id api_key_id provider model credential revision';
    unique.push('harness_goals.workspace_id,project_id,request_id','harness_goal_connections.workspace_id,project_id');
    migrations.push('851_harness_goals.sql');
  }
  if(flags.FLOWS_ROUTINES) {
    columns.va_routine_findings='id workspace_id project_id routine_key finding_key status acked_at acked_by_user_id task_id reply_note';
    unique.push('va_routine_findings.workspace_id,project_id,routine_key,finding_key');
    migrations.push('896_harness_routines_inbox.sql');
  }
  if(flags.HARNESS_FIELD_CAPTURE) {
    columns.harness_field_captures='id workspace_id project_id client_uuid kind job_id captured_at receipt_json created_by created_at';
    unique.push('harness_field_captures.workspace_id,client_uuid');
    migrations.push('907_harness_field_captures.sql');
  }
  if(flags.HARNESS_MONEY_OUT) {
    columns.harness_payout_instructions='id workspace_id project_id payee amount_cents method due_date job_id memo status rail_state approval_id created_by created_at updated_at';
    migrations.push('908_harness_payout_instructions.sql');
  }
  if(flags.AGENT_TEMPLATES) {
    columns.va_company_templates='id workspace_id slug name description payload_json checksum_sha256 source_workspace_id created_by_user_id';
    unique.push('va_company_templates.workspace_id,slug');
    migrations.push('890_agent_company_templates.sql');
  }
  if(flags.AGENT_MARKET) {
    columns.va_market_listings='id seller_workspace_id seller_user_id slug kind title price_cents status payload_json checksum_sha256 scan_json';
    columns.va_market_sales='id listing_id seller_workspace_id buyer_workspace_id buyer_project_id gross_cents platform_fee_cents seller_net_cents payment_status';
    unique.push('va_market_listings.seller_workspace_id,slug','va_market_sales.listing_id,buyer_workspace_id,buyer_project_id');
    migrations.push('891_agent_market.sql');
  }
  if(flags.HARNESS_MARKET_TXN) {
    columns.va_market_connect_accounts='id workspace_id user_id stripe_account_id status charges_enabled payouts_enabled details_submitted';
    columns.va_market_exclusivity='id trade area trade_key area_key workspace_id kind ref_id status granted_at released_at';
    columns.va_market_sales=(columns.va_market_sales?columns.va_market_sales+' ':'')+'collection_status stripe_checkout_session_id stripe_payment_intent_id stripe_charge_id collected_at';
    unique.push('va_market_connect_accounts.workspace_id');
    migrations.push('913_market_txn.sql');
  }
  return {columns,unique,migrations};
}

export async function readSchema(read,flags) {
  const {columns,unique,migrations}=requirements(flags);
  const tables=Object.keys(columns);
  const issues=[];
  const [identity]=await read('SELECT SHA2(CONCAT(@@hostname,CHAR(0),@@port,CHAR(0),DATABASE()),256) AS dbId, UNIX_TIMESTAMP() AS utcSeconds');
  if(!digest(identity?.dbId)) issues.push('database_unknown');
  if(!(Math.abs(Date.now()/1000-Number(identity?.utcSeconds))<30)) issues.push('clock_skew');
  const fields=await read('SELECT table_name AS tbl,column_name AS col,column_type AS typ,is_nullable AS nullable,extra AS extraInfo '+
    'FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name IN (?) ORDER BY table_name,column_name',[tables]);
  const indexes=await read('SELECT table_name AS tbl,index_name AS idx,GROUP_CONCAT(column_name ORDER BY seq_in_index) AS cols '+
    'FROM information_schema.statistics WHERE table_schema=DATABASE() AND table_name IN (?) AND non_unique=0 '+
    'GROUP BY table_name,index_name HAVING COUNT(sub_part)=0 ORDER BY table_name,index_name',[tables]);
  for(const [table,names] of Object.entries(columns)) {
    const found=new Set(fields.filter(f=>f.tbl===table).map(f=>f.col));
    if(!found.size) {issues.push('table:'+table);continue;}
    for(const col of names.split(' ')) if(!found.has(col)) issues.push('column:'+table+'.'+col);
  }
  for(const key of unique) if(!indexes.some(i=>i.tbl+'.'+i.cols===key)) issues.push('unique:'+key);
  const applied=await read('SELECT m.name,r.state,r.checksum FROM schema_migrations m LEFT JOIN schema_migration_runs r ON r.name=m.name '+
    'WHERE m.name IN (?) ORDER BY m.name',[migrations]);
  for(const file of migrations) {
    const row=applied.find(r=>r.name===file);
    let matches=false;
    if(row?.state==='complete') {
      try {
        const raw=await source('migrations/'+file);
        const sql=raw.replace(/\r\n/g,'\n');
        matches=[hash(raw),hash(sql),hash(sql.replace(/\n/g,'\r\n'))].includes(row.checksum);
      } catch { /* missing local migration */ }
    }
    if(!matches) issues.push('migration:'+file);
  }
  return {database:digest(identity?.dbId)?identity.dbId:null,schema:hash(JSON.stringify([fields,indexes,applied])),issues};
}

async function probe(url,flags) {
  // Reuse URL handling, never the app pool (session initialization), migrator or boot path.
  const {parseDatabaseUrl}=await import('../src/db.js');
  const {default:mysql}=await import('mysql2/promise');
  const db=await mysql.createConnection({...parseDatabaseUrl(url),connectTimeout:5000,multipleStatements:false});
  try {
    return await readSchema(async(sql,values)=>(await db.query({sql,values,timeout:5000}))[0],flags);
  } finally {db.destroy();}
}

async function archiveKey(role,env) {
  async function regular(file) {
    if(!isAbsolute(file)) throw new Error();
    const st=await lstat(file);
    if(!st.isFile() || !st.size || st.size>8192) throw new Error();
    return readFile(file,'utf8');
  }
  const root=env.HARNESS_ANCHOR_DIR;
  if(!(await lstat(root)).isDirectory() || (await regular(join(root,'.rankhub-archive'))).trim()!=='rankhub-anchor-v1') throw new Error();
  const pem=await regular(env.HARNESS_ANCHOR_PUBLIC_KEY_FILE);
  if(!pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw new Error();
  const key=createPublicKey(pem);
  if(key.asymmetricKeyType!=='ed25519') throw new Error();
  if(role==='worker') {
    const file=env.HARNESS_ANCHOR_PRIVATE_KEY_FILE;
    const rel=relative(await realpath(root),await realpath(file));
    if(!rel.startsWith('..'+sep) && !isAbsolute(rel)) throw new Error();
    if(!createPublicKey(createPrivateKey(await regular(file))).equals(key)) throw new Error();
  }
  return hash(key.export({type:'spki',format:'der'}));
}

async function inspect(role) {
  const {config,assertProdConfig,unpackSettings}=await import('../src/config.js');
  const env=process.env;
  const flags=Object.fromEntries(switches.map(k=>[k,env[k]==='1']));
  const commit=String(env.APP_COMMIT||'').trim().toLowerCase();
  const issues=assertProdConfig().map(label=>'missing:'+label.split(' ')[0]);
  const report={format:1,role,checkedMs:Date.now(),production:config.isProd(),commit:revision(commit)?commit:null,flags,
    webJobs:role==='worker'?null:env.RUN_BACKGROUND_JOBS!=='0',database:null,schema:null,code:null,archiveKey:null,issues};
  unpackSettings({...env},()=>issues.push('invalid:packed_settings'));
  if(!report.commit) issues.push('missing:APP_COMMIT');
  for(const name of switches) {
    if(required.includes(name) && !flags[name]) issues.push('disabled:'+name);
    if(![undefined,'0','1'].includes(env[name])) issues.push('invalid:'+name);
  }
  if(!env.HARNESS_SIGNING_KEY?.trim()) issues.push('missing:HARNESS_SIGNING_KEY');
  if(flags.HARNESS_GOALS && Buffer.byteLength(env.VAULT_MASTER_KEY||env.FLOWS_VAULT_KEY||'')<32) issues.push('invalid:planner_vault');
  if(flags.HARNESS_CUSTOM_TOOLS && Buffer.byteLength(env.VAULT_MASTER_KEY||env.FLOWS_VAULT_KEY||'')<32) issues.push('invalid:custom_vault');
  if(flags.HARNESS_CUSTOM_CODE && !flags.HARNESS_CUSTOM_TOOLS) issues.push('invalid:custom_code_requires_custom_tools');
  if(flags.HARNESS_MARKET_TXN && !flags.AGENT_MARKET) issues.push('invalid:market_txn_requires_agent_market');
  if(role!=='worker' && env.HARNESS_ANCHOR_PRIVATE_KEY_FILE) issues.push('unexpected:archive_signer');
  if(flags.HARNESS_ANCHOR) {
    if(report.webJobs) issues.push('unexpected:web_jobs');
    try {report.archiveKey=await archiveKey(role,env);} catch {issues.push('invalid:archive');}
  }
  try {report.code=await codeDigest(flags);} catch {issues.push('code_unavailable');}
  if(flags.HARNESS_RUNTIME && config.databaseUrl) {
    try {
      const result=await probe(config.databaseUrl,flags);
      report.database=result.database;
      report.schema=result.schema;
      issues.push(...result.issues);
    } catch {issues.push('database_unavailable');}
  }
  return {...report,ready:issues.length===0};
}

export function compareReports(reports) {
  if(reports.length!==roles.length || !roles.every(role=>reports.some(r=>r?.role===role))) {
    return {ready:false,issues:['expected_web_a_web_b_worker']};
  }
  const [a,b,worker]=roles.map(role=>reports.find(r=>r.role===role));
  const issues=[];
  const validFlagSet=f=>{
    if(!f || typeof f!=='object') return null;
    const keys=Object.keys(f);
    if(keys.length===switches.length && switches.every(name=>typeof f[name]==='boolean')) return switches;
    if(keys.length===baseSwitches.length && baseSwitches.every(name=>typeof f[name]==='boolean')) return baseSwitches;
    return null;
  };
  for(const r of reports) {
    const age=Date.now()-r.checkedMs;
    if(!Number.isSafeInteger(r.checkedMs) || age< -30000 || age>900000) issues.push('stale:'+r.role);
    if(r.ready!==true || !Array.isArray(r.issues) || r.issues.length) issues.push('not_ready:'+r.role);
    if(r.format!==1 || typeof r.production!=='boolean' || !revision(r.commit) || !digest(r.database) || !digest(r.schema) ||
      !digest(r.code) || (r.role==='worker'?r.webJobs!==null:typeof r.webJobs!=='boolean') ||
      !validFlagSet(r.flags) || !required.every(name=>r.flags[name]) ||
      (r.flags.HARNESS_ANCHOR ? !digest(r.archiveKey)||r.webJobs : r.archiveKey!==null)) {
      issues.push('invalid:'+r.role);
    }
  }
  for(const name of ['commit','production','database','schema','code','archiveKey']) {
    if(a[name]!==b[name] || a[name]!==worker[name]) issues.push('mismatch:'+name);
  }
  if(a.webJobs!==b.webJobs) issues.push('mismatch:webJobs');
  for(const name of switches) {
    if((name in (a.flags||{})) || (name in (b.flags||{})) || (name in (worker.flags||{}))) {
      if(a.flags?.[name]!==b.flags?.[name] || a.flags?.[name]!==worker.flags?.[name]) issues.push('mismatch:'+name);
    }
  }
  return {ready:issues.length===0,issues,...(!issues.length?{commit:a.commit,production:a.production,flags:a.flags}:{})};
}

async function main([action,...args]) {
  if(action==='inspect' && args.length===1 && roles.includes(args[0])) return inspect(args[0]);
  if(action==='compare' && args.length===3) {
    const reports=[];
    for(const file of args) {
      const st=await lstat(file);
      if(!st.isFile() || st.size>65536) throw new Error();
      reports.push(JSON.parse(await readFile(file,'utf8')));
    }
    return compareReports(reports);
  }
  return {ready:false,issues:['usage: inspect web-a|web-b|worker OR compare web-a.json web-b.json worker.json']};
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const report=await main(process.argv.slice(2)).catch(()=>({ready:false,issues:['preflight_input_unavailable']}));
  console.log(JSON.stringify(report));
  process.exitCode=report.ready?0:1;
}
