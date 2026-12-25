import {randomBytes} from 'node:crypto';
import {one,q} from '../db.js';
import {activity,fail,txRetry} from '../crm/store.js';
import {businessTime,fmtDate} from '../field/store.js';
import {consumeRateLimit} from '../security.js';
import {seal,unseal} from '../vault.js';
import {bankAccountOf} from '../books/bank-accounts.js';
import {validId} from './operations-access.js';
import {bankKey,digest} from './bank-feed.js';
import {authority,importRows} from './bank-feed-push.js';
import {claimPath,claimBridge,listBridgeAccounts,windowFor,readBridgeLines} from './bank-feed-simplefin-client.js';

const nonce=()=>randomBytes(16).toString('hex');
const scope=s=>[s.workspaceId,s.projectId];
const binding=(s,id)=>'pm-simplefin:'+scope(s).join(':')+':'+s.userId+':'+id;
const enabled=()=>process.env.PM_SIMPLEFIN==='1';
const keyReady=()=>{
  const text=process.env.CONNECTOR_ENCRYPTION_KEY||'';
  const bytes=Buffer.from(text,'base64');
  return bytes.length===32&&bytes.toString('base64')===text;
};
const unavailable=()=>fail(409,'SimpleFIN is off or secure storage is unavailable. Ask your server administrator.');
const stale=()=>fail(409,'The SimpleFIN connection changed. Reload before continuing.');
const locked=()=>fail(409,'A SimpleFIN request is already in progress. Wait a minute and reload.');
const ownerOnly={ownerOnly:true};
const connectionSql=`SELECT id,owner_id,public_id,sealed,operation_id,disconnected_at,
  IF(busy_until>NOW(3),1,0) busy FROM pm_simplefin_connections WHERE workspace_id=? AND project_id=?`;
const mappingSql=`SELECT id,source_key,last_attempt_at,last_success_at,warning,start_on,end_on,added,duplicates,skipped
  FROM pm_simplefin_mappings WHERE workspace_id=? AND project_id=? AND bank_account_id=? AND public_id=?`;
const warningKey=m=>digest(JSON.stringify([m.id,m.last_attempt_at,m.warning]));
const pack=(s,id,state)=>JSON.stringify(seal(state,binding(s,id)));
function unpack(s,conn){
  try{return unseal(conn.sealed,binding(s,conn.public_id));}
  catch{fail(409,'Unable to unlock SimpleFIN. Check secure storage or disconnect and revoke the grant in Bridge.');}
}

// The browser receives masked account names and opaque choices only. It never
// receives the access URL, connector credentials, original ID or bank balances.
export async function simplefinView(s,bank){
  const today=new Date().toISOString().slice(0,10);
  const view={enabled:enabled()&&keyReady(),today,start:new Date(Date.now()-29*86400000).toISOString().slice(0,10)};
  const owner=await one(`SELECT u.id FROM users u JOIN workspace_members m ON m.workspace_id=u.workspace_id AND m.user_id=u.id
    JOIN workspaces w ON w.id=u.workspace_id AND w.delete_requested_at IS NULL JOIN projects p ON p.workspace_id=u.workspace_id
    WHERE u.workspace_id=? AND p.id=? AND u.id=? AND u.deactivated_at IS NULL AND u.role='owner' AND m.role='owner'`,
    [...scope(s),s.userId]);
  if(!owner)return null;
  const conn=await one(connectionSql+' AND disconnected_at IS NULL',scope(s));
  if(!conn)return view;
  const active={...view,id:conn.public_id,busy:!!conn.busy};
  if(!view.enabled||conn.busy)return active;
  if(Number(conn.owner_id)!==s.userId||!conn.sealed)return {...active,unavailable:true};
  let stored;
  try{stored=unpack(s,conn);}catch{return {...active,unavailable:true};}
  const used=await q(`SELECT bank_account_id,source_key FROM pm_simplefin_mappings
    WHERE workspace_id=? AND project_id=? AND public_id=?`,[...scope(s),conn.public_id]);
  const choices=stored.accounts.filter(a=>!used.some(m=>m.source_key===a.key)).map(a=>({key:a.key,name:a.name}));
  const map=await one(mappingSql,[...bankKey(s,bank.id),conn.public_id]);
  const summary=map?{name:stored.accounts.find(a=>a.key===map.source_key)?.name||'Unavailable USD account',
    last:map.last_success_at?businessTime(map.last_success_at):null,start:fmtDate(map.start_on),end:fmtDate(map.end_on),
    added:map.added,duplicates:map.duplicates,skipped:map.skipped,warning:map.warning,warningKey:warningKey(map)}:null;
  return {...active,choices,summary,mapped:used.length};
}

async function guard(db,s,input){
  if(!enabled()||!keyReady())unavailable();
  const bank=await bankAccountOf(db,s,input.bank,{lock:true,activeOnly:true});
  if(!Number(bank.account_active)||bank.kind==='cash')fail(409,'Choose an active checking, savings or card account.');
  await authority(db,s,ownerOnly);
  return db.get(connectionSql+' FOR UPDATE',scope(s));
}

async function disconnect(s,input){
  return txRetry(async db=>{
    await bankAccountOf(db,s,input.bank,{lock:true});
    await authority(db,s,ownerOnly);
    const current=await db.get(connectionSql+' FOR UPDATE',scope(s));
    if(!current||current.disconnected_at||current.public_id!==input.connection)stale();
    // A current owner can revoke an inherited or in-flight connection even
    // when the operator switch is off or the previous encryption key is lost.
    await db.run(`UPDATE pm_simplefin_connections SET sealed=NULL,disconnected_at=NOW(3),busy_until=NULL,operation_id=''
      WHERE workspace_id=? AND project_id=? AND public_id=?`,[...scope(s),current.public_id]);
    await activity(db,s,'pm.bank.simplefin.disconnected',current.id,'Removed the local SimpleFIN grant');
  });
}

async function mapAccount(db,s,input,conn,state){
  const key=bankKey(s,input.bank);
  const source=state.accounts.find(a=>a.key===input.source);
  if(!source)fail(400,'Choose a USD account from this connection.');
  const signed=await db.get(`SELECT id FROM pm_bank_feeds WHERE workspace_id=? AND project_id=? AND bank_account_id=?
    AND revoked_at IS NULL FOR UPDATE`,key);
  if(signed)fail(409,'Disconnect the signed feed before choosing a SimpleFIN source.');
  const mapped=await db.get(`SELECT id FROM pm_simplefin_mappings WHERE workspace_id=? AND project_id=? AND public_id=?
    AND (bank_account_id=? OR source_key=?) FOR UPDATE`,[...scope(s),conn.public_id,key[2],source.key]);
  if(mapped)fail(409,'This bank or source account already has a mapping. Reload to see the current assignments.');
  await db.run(`INSERT INTO pm_simplefin_mappings (workspace_id,project_id,bank_account_id,public_id,source_key)
    VALUES (?,?,?,?,?)`,[...key,conn.public_id,source.key]);
  await activity(db,s,'pm.bank.simplefin.mapped',conn.id,'Mapped a USD source to Books account #'+key[2]);
}

// Reserve a connection for one operation, commit, then leave the database
// before touching the provider. Never retry the one-time claim implicitly.
async function reserve(s,input){
  const op=nonce();
  return txRetry(async db=>{
    const conn=await guard(db,s,input);
    if(conn?.busy)locked();
    if(input.action==='simplefin-claim'){
      if(conn&&!conn.disconnected_at&&conn.sealed)fail(409,'Disconnect the existing grant before connecting a different one.');
      const id=nonce();
      if(conn)await db.run(`UPDATE pm_simplefin_connections SET owner_id=?,public_id=?,sealed=NULL,disconnected_at=NULL,
        created_at=NOW(3),operation_id=?,busy_until=DATE_ADD(NOW(3),INTERVAL 60 SECOND)
        WHERE workspace_id=? AND project_id=?`,[s.userId,id,op,...scope(s)]);
      else await db.run(`INSERT INTO pm_simplefin_connections (workspace_id,project_id,owner_id,public_id,operation_id,busy_until)
        VALUES (?,?,?,?,?,DATE_ADD(NOW(3),INTERVAL 60 SECOND))`,[...scope(s),s.userId,id,op]);
      return {id,op};
    }
    if(!conn||conn.disconnected_at||conn.public_id!==input.connection||!conn.sealed||Number(conn.owner_id)!==s.userId)stale();
    const state=unpack(s,conn);
    if(input.action==='simplefin-map')return mapAccount(db,s,input,conn,state);
    if(input.action==='simplefin-reviewed'){
      const key=[...bankKey(s,input.bank),conn.public_id];
      const map=await db.get(mappingSql+' FOR UPDATE',key);
      if(!map||map.warning!=='correction'||warningKey(map)!==input.warning_key)stale();
      await db.run(`UPDATE pm_simplefin_mappings SET warning=''
        WHERE workspace_id=? AND project_id=? AND bank_account_id=? AND public_id=?`,key);
      await activity(db,s,'pm.bank.simplefin.reviewed',conn.id,'Owner reviewed correction warning for Books account #'+key[2]);
      return;
    }
    let source;
    if(input.action==='simplefin-refresh'){
      const map=await db.get(mappingSql+' FOR UPDATE',[...bankKey(s,input.bank),conn.public_id]);
      source=map&&state.accounts.find(a=>a.key===map.source_key);
      if(!source)fail(409,'Select a matching USD account before refreshing.');
    }
    await db.run(`UPDATE pm_simplefin_connections SET operation_id=?,busy_until=DATE_ADD(NOW(3),INTERVAL 60 SECOND)
      WHERE workspace_id=? AND project_id=? AND public_id=?`,[op,...scope(s),conn.public_id]);
    return {id:conn.public_id,op,state,source};
  });
}
async function live(db,s,input,ticket){
  const current=await guard(db,s,input);
  if(!current||current.disconnected_at||current.public_id!==ticket.id||Number(current.owner_id)!==s.userId||
    current.operation_id!==ticket.op||!current.busy)stale();
  return current;
}
async function storeGrant(s,input,ticket,state,complete){
  const sealed=pack(s,ticket.id,state);
  await txRetry(async db=>{
    const current=await live(db,s,input,ticket);
    if(complete){
      await db.run(`UPDATE pm_simplefin_connections SET sealed=?,operation_id='',busy_until=NULL
        WHERE workspace_id=? AND project_id=? AND public_id=? AND operation_id=?`,[sealed,...scope(s),ticket.id,ticket.op]);
    }else{
      await db.run(`UPDATE pm_simplefin_connections SET sealed=? WHERE workspace_id=? AND project_id=? AND public_id=?
        AND operation_id=?`,[sealed,...scope(s),ticket.id,ticket.op]);
      await activity(db,s,'pm.bank.simplefin.connected',current.id,'Accepted a read-only SimpleFIN grant');
    }
  });
}
async function finish(s,input,ticket,result){
  const key=bankKey(s,input.bank);
  await txRetry(async db=>{
    const current=await live(db,s,input,ticket);
    const mapping=await db.get(mappingSql+' FOR UPDATE',[...key,ticket.id]);
    if(!mapping||mapping.source_key!==ticket.source.key)stale();
    const data={delivery:'simplefin.'+ticket.op,feed:ticket.id,bank:key[2]};
    const counts=result.rows.length?await importRows(db,s,key,data,result.rows,{simplefin:true}):{added:0,duplicates:0};
    await db.run(`UPDATE pm_simplefin_mappings SET last_attempt_at=NOW(3),last_success_at=NOW(3),warning=IF(warning='correction',warning,''),
      start_on=?,end_on=?,added=?,duplicates=?,skipped=?
      WHERE workspace_id=? AND project_id=? AND bank_account_id=? AND public_id=?`,
      [input.start,input.end,counts.added,counts.duplicates,result.skipped,...key,ticket.id]);
    await db.run(`UPDATE pm_simplefin_connections SET operation_id='',busy_until=NULL
      WHERE workspace_id=? AND project_id=? AND public_id=? AND operation_id=?`,[...scope(s),ticket.id,ticket.op]);
    if(!result.rows.length)await activity(db,s,'pm.bank.simplefin.empty',current.id,'No settled activity for Books account #'+key[2]);
  });
}
async function release(s,input,ticket,correction){
  await txRetry(async db=>{
    const update=await db.run(`UPDATE pm_simplefin_connections SET operation_id='',busy_until=NULL,
      disconnected_at=IF(sealed IS NULL,NOW(3),disconnected_at)
      WHERE workspace_id=? AND project_id=? AND public_id=? AND operation_id=?`,[...scope(s),ticket.id,ticket.op]);
    if(update.affectedRows&&ticket.source){
      await db.run(`UPDATE pm_simplefin_mappings SET last_attempt_at=NOW(3),warning=IF(warning='correction',warning,?)
        WHERE workspace_id=? AND project_id=? AND bank_account_id=? AND public_id=?`,
        [correction?'correction':'failed',...bankKey(s,input.bank),ticket.id]);
    }
  });
}

export async function simplefinAction(s,input,transport=globalThis.fetch){
  if(!validId(input.bank)||input.confirm!=='1')fail(400,'Choose the bank and confirm your SimpleFIN action.');
  if(input.action==='simplefin-disconnect')return disconnect(s,input);
  if(!enabled()||!keyReady())unavailable();
  if(!['simplefin-claim','simplefin-list','simplefin-map','simplefin-refresh','simplefin-reviewed'].includes(input.action))fail(400,'Choose a SimpleFIN action.');
  const path=input.action==='simplefin-claim'?claimPath(input.simplefin_token):null;
  const period=input.action==='simplefin-refresh'?windowFor(input):null;
  if(!['simplefin-map','simplefin-reviewed'].includes(input.action)&&!await consumeRateLimit('pm-simplefin:'+scope(s).join(':'),{limit:20,seconds:86400}))
    fail(409,'The daily SimpleFIN request limit was reached. Try tomorrow.');
  const ticket=await reserve(s,input);
  if(!ticket)return;
  try{
    let state=ticket.state;
    if(path){
      state={secret:await claimBridge(path,transport),accounts:[]};
      // Keep a valid grant if account discovery fails. The owner can retry the
      // list without claiming another token or exposing the access secret.
      await storeGrant(s,input,ticket,state,false);
    }
    if(period){
      const result=await readBridgeLines(state.secret,ticket.source,period,Number(input.bank),transport);
      return await finish(s,input,ticket,result);
    }
    const accounts=await listBridgeAccounts(state.secret,transport);
    await storeGrant(s,input,ticket,{secret:state.secret,accounts},true);
  }catch(e){
    const correction=e.crm&&e.message==='transaction_conflict';
    await release(s,input,ticket,correction).catch(()=>{});
    if(correction)fail(409,'Possible correction or missing imported line. Review the statement in Books. No lines were changed.');
    if(e.crm)throw e;
    fail(502,path?'The setup did not complete. Revoke the token in SimpleFIN Bridge and reconnect.':
      'Unable to complete SimpleFIN refresh. Check your account and try again.');
  }
}
