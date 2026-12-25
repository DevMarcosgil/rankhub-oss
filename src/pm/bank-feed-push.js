import {verify} from 'node:crypto';
import {one} from '../db.js';
import {txRetry,activity,fail} from '../crm/store.js';
import {consumeRateLimit} from '../security.js';
import {appsFor} from '../entitlements.js';
import {permissionsFor} from '../field/team.js';
import {businessDay,dateOf,fmtDate} from '../field/store.js';
import {rosContext} from '../ui/roles.js';
import {bankAccountOf} from '../books/bank-accounts.js';
import {addDedupeKeys,cleanText} from '../books/bank-parse.js';
import {activeRules,firstMatch} from '../books/bank-rules.js';
import {pmRights,validId} from './operations-access.js';
import {canReviewRent} from './rent-review-routes.js';
import {access,authorizedManager,bankKey,digest,enabled,publicKey} from './bank-feed.js';

const cap=128*1024;
const invalid=()=>fail(400,'invalid_batch');
const deny=()=>fail(401,'invalid_signature');
const conflict=()=>fail(409,'transaction_conflict');
const limit=()=>fail(429,'rate_limited');
const feedSql='SELECT feed_id,public_key,configured_by FROM pm_bank_feeds WHERE workspace_id=? AND project_id=? AND bank_account_id=? AND revoked_at IS NULL';
const known=(o,names)=>o&&typeof o==='object'&&!Array.isArray(o)&&Object.keys(o).every(k=>names.includes(k));
const code=v=>typeof v==='string'&&/^[a-zA-Z0-9_.:/-]{1,80}$/.test(v);
const text=v=>{
  if(v===undefined)return '';
  if(typeof v!=='string'||v.length>255||!v.isWellFormed())invalid();
  return cleanText(v);
};

// Sign the exact request bytes, including every scope identifier and transaction.
// No session, authorization cookie, optional header or route parameter selects a book.
async function authenticate(req){
  if(!await consumeRateLimit('pm-bank-ip:'+req.ip,{limit:120,seconds:60}))limit();
  const raw=req.body,stamp=req.headers['x-rankhub-timestamp'],signature=req.headers['x-rankhub-signature'];
  if(!Buffer.isBuffer(raw)||raw.length>cap||!/^\d{10}$/.test(stamp)||Math.abs(Date.now()/1000-Number(stamp))>300||
    !/^[a-zA-Z0-9+/]{86}==$/.test(signature))deny();
  let data;
  try{data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));}catch{invalid();}
  if(!data||![data.workspace,data.project,data.bank].every(n=>typeof n==='number'&&validId(n))||
    typeof data.feed!=='string'||!/^[a-f0-9]{32}$/.test(data.feed))deny();
  const key=[data.workspace,data.project,data.bank];
  const feed=await one(feedSql,key);
  if(!feed||feed.feed_id!==data.feed||!verify(null,Buffer.concat([Buffer.from('rankhub-bank-v1\n'+stamp+'\n'),raw]),
    publicKey(feed.public_key),Buffer.from(signature,'base64')))deny();
  if(!await consumeRateLimit('pm-bank-feed:'+feed.feed_id,{limit:30,seconds:60}))limit();
  return {data,feed,key};
}
function transactions(data){
  if(!known(data,['workspace','project','bank','feed','currency','delivery','transactions'])||
    data.currency!=='USD'||!code(data.delivery)||!Array.isArray(data.transactions)||!data.transactions.length||data.transactions.length>100)invalid();
  const seen=new Set(),today=businessDay().date;
  const rows=data.transactions.map(t=>{
    if(!known(t,['id','posted_on','amount_cents','payee','memo'])||!code(t.id)||seen.has(t.id)||
      typeof t.posted_on!=='string'||!/^\d{4}-\d\d-\d\d$/.test(t.posted_on)||t.posted_on>today||dateOf(t.posted_on)!==t.posted_on||
      !Number.isSafeInteger(t.amount_cents)||!t.amount_cents||Math.abs(t.amount_cents)>9999999999999)invalid();
    seen.add(t.id);
    return {fitid:t.id,posted_on:t.posted_on,amount_cents:t.amount_cents,payee:text(t.payee),memo:text(t.memo)};
  });
  return addDedupeKeys(data.bank,rows,{format:'ofx'});
}

// An enrollment doesn't outlive the granting manager's access. Resolve current
// permissions, account state, roster, ROS seat and app entitlements on every push.
export async function authority(db,s,{ownerOnly=false}={}){
  const denied=()=>fail(403,'access_revoked');
  const user=await authorizedManager(db,s);
  if(ownerOnly&&user.role!=='owner')denied();
  const auth={user,workspace:{id:s.workspaceId}};
  const [apps,seat,grants]=await Promise.all([appsFor(s.workspaceId),rosContext(auth,{optionalAssignment:true}),permissionsFor(s,db)]);
  const rights=pmRights({auth},grants,seat);
  if(!apps.has('pm')||!apps.has('books')||!access({grants,rights,financial:canReviewRent(grants,seat)}))denied();
}

export async function importRows(db,s,key,data,rows,{simplefin=false}={}){
  const delivery=digest(data.delivery);
  const hash=digest(JSON.stringify(rows));
  const prior=await db.get('SELECT added,duplicates,content_hash FROM pm_bank_feed_deliveries WHERE workspace_id=? AND project_id=? AND bank_account_id=? AND delivery_hash=? FOR UPDATE',[...key,delivery]);
  if(prior){
    if(prior.content_hash!==hash)fail(409,'delivery_conflict');
    return {replay:true,added:Number(prior.added),duplicates:Number(prior.duplicates)};
  }
  // Track a second, durable transaction identity even when staff remove a
  // Books import. Never resurrect removed records or overwrite corrections.
  const refs=rows.map(r=>r.fitid);
  const knownLines=await db.all('SELECT id,fitid,posted_on,amount_cents FROM books_bank_lines WHERE workspace_id=? AND project_id=? AND bank_account_id=?'+
    ' AND fitid IN (?) FOR UPDATE',[...key,refs]);
  const saved=await db.all('SELECT dedupe_key,content_hash,bank_line_id FROM pm_bank_feed_items WHERE workspace_id=? AND project_id=? AND bank_account_id=?'+
    ' AND dedupe_key IN (?) FOR UPDATE',[...key,rows.map(r=>r.dedupe_key)]);
  const fresh=[],items=[];
  for(const row of rows){
    const lineHash=digest(JSON.stringify(row));
    const tracked=saved.find(k=>k.dedupe_key===row.dedupe_key);
    const matches=knownLines.filter(l=>l.fitid===row.fitid);
    const found=matches[0];
    if(matches.length>1||(found&&(Number(found.amount_cents)!==row.amount_cents||fmtDate(found.posted_on)!==row.posted_on)))conflict();
    if(tracked){
      if(tracked.content_hash!==lineHash||!found||tracked.bank_line_id!==found.id)conflict();
      continue;
    }
    if(found)items.push([...key,row.dedupe_key,lineHash,found.id]);
    else fresh.push({row,lineHash});
  }
  let importId=0;
  const added=fresh.length,duplicates=rows.length-added;
  if(added){
    // Normal Books statement lines and rule suggestions. Never run auto_add
    // from a machine delivery, even if a matching rule permits it on import.
    importId=(await db.run(`INSERT INTO books_bank_imports
      (workspace_id,project_id,bank_account_id,filename,format,rows_total,rows_new,rows_dup,imported_by,sha256)
      VALUES (?,?,?,?,'feed',?,?,?,?,?)`,[...key,simplefin?'SimpleFIN Bridge':'Signed feed',rows.length,added,duplicates,s.userId,digest('feed:'+delivery)])).insertId;
    const rules=await activeRules(s,db);
    for(const {row:r,lineHash} of fresh){
      const hit=firstMatch(rules,{...r,bank_account_id:data.bank});
      const line=await db.run(`INSERT INTO books_bank_lines (workspace_id,project_id,bank_account_id,import_id,
        posted_on,amount_cents,payee,memo,fitid,dedupe_key,rule_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [...key,importId,r.posted_on,r.amount_cents,r.payee,r.memo,r.fitid,r.dedupe_key,hit?.id||0]);
      items.push([...key,r.dedupe_key,lineHash,line.insertId]);
    }
  }
  if(items.length)await db.run(`INSERT INTO pm_bank_feed_items
    (workspace_id,project_id,bank_account_id,dedupe_key,content_hash,bank_line_id) VALUES ?`,[items]);
  const receipt=await db.run(`INSERT INTO pm_bank_feed_deliveries
    (workspace_id,project_id,bank_account_id,feed_id,delivery_hash,content_hash,import_id,added,duplicates)
    VALUES (?,?,?,?,?,?,?,?,?)`,[...key,data.feed,delivery,hash,importId,added,duplicates]);
  await activity(db,s,'pm.bank.received',receipt.insertId,(simplefin?'SimpleFIN refresh':'Signed delivery')+' for account #'+data.bank+' · '+added+' new · '+duplicates+' duplicates');
  return {replay:false,added,duplicates};
}

async function receive(req){
  const {data,feed,key}=await authenticate(req);
  const rows=transactions(data);
  const s={workspaceId:data.workspace,projectId:data.project,userId:feed.configured_by};
  return txRetry(async db=>{
    const bank=await bankAccountOf(db,s,data.bank,{activeOnly:true,lock:true});
    if(!Number(bank.account_active)||bank.kind==='cash')fail(409,'inactive_account');
    const current=await db.get(feedSql+' FOR UPDATE',key);
    if(!enabled()||!current||current.feed_id!==feed.feed_id||current.public_key!==feed.public_key||current.configured_by!==s.userId)deny();
    await authority(db,s);
    return importRows(db,s,key,data,rows);
  });
}

export async function bankPushRoutes(scoped){
  scoped.removeContentTypeParser('application/json');
  scoped.addContentTypeParser('application/json',{parseAs:'buffer',bodyLimit:cap},(_req,raw,done)=>done(null,raw));
  scoped.post('/hooks/pm-bank',{bodyLimit:cap},async(req,reply)=>{
    if(!enabled())return reply.code(404).send({error:'not_found'});
    try{
      return reply.send(await receive(req));
    }catch(e){
      // Database exceptions may include SQL parameters. Never expose or log
      // those, the raw body, request headers, or a key supplied by an adapter.
      const status=e.crm?e.statusCode:e.code==='ER_DUP_ENTRY'?409:503;
      if(status===429)reply.header('Retry-After','60');
      const error=e.crm&&/^[a-z_]{3,30}$/.test(e.message)?e.message:
        status===400?'invalid_batch':status===409?'transaction_conflict':'unavailable';
      return reply.code(status).send({error});
    }
  });
}
