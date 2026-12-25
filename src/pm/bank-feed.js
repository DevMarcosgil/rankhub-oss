import {createHash,createPublicKey,randomBytes} from 'node:crypto';
import {one,q} from '../db.js';
import {activity,fail,txRetry} from '../crm/store.js';
import {bankAccountOf,listBankAccounts} from '../books/bank-accounts.js';
import {reviewQueue,matchLine} from '../books/bank-review.js';
import {reconcileView,startReconciliation} from '../books/bank-reconcile.js';
import {businessDay,businessTime} from '../field/store.js';
import {validId} from './operations-access.js';

export const enabled=()=>process.env.PM_BANK_PUSH==='1';
export const access=({rights,financial,grants})=>rights.admin&&financial&&rights.saveStatement&&
  ['books.view','books.edit','books.close'].every(k=>grants.has(k))&&!grants.has('properties.assigned_only');
export const digest=v=>createHash('sha256').update(v).digest('hex');
export const bankKey=(s,bank)=>[s.workspaceId,s.projectId,Number(bank)];
const missing=()=>fail(404,'Bank account not found in this business.');
export function publicKey(value){
  if(typeof value==='string'&&/^[A-Za-z0-9+/]{59}=$/.test(value)){
    try{
      const key=createPublicKey({key:Buffer.from(value,'base64'),format:'der',type:'spki'});
      if(key.asymmetricKeyType==='ed25519'&&key.export({format:'der',type:'spki'}).toString('base64')===value)return key;
    }catch{}
  }
  fail(400,'Enter an Ed25519 public key in base64 SPKI format.');
}

export async function authorizedManager(db,s){
  const user=await db.get(`SELECT u.id,u.role FROM users u
    JOIN projects p ON p.workspace_id=u.workspace_id
    JOIN workspace_members m ON m.workspace_id=u.workspace_id AND m.user_id=u.id AND m.role=u.role
    JOIN workspaces w ON w.id=u.workspace_id AND w.delete_requested_at IS NULL
    WHERE u.workspace_id=? AND p.id=? AND u.id=? AND u.deactivated_at IS NULL
      AND m.role IN ('owner','admin') FOR UPDATE`,[s.workspaceId,s.projectId,s.userId]);
  if(!user)fail(403,'access_revoked');
  return user;
}
async function connection(s,input){
  if(input.confirm!=='1')fail(400,'Confirm the selected account and action.');
  const remove=input.action==='disconnect';
  const key=bankKey(s,input.bank);
  if(!remove){
    if(!enabled())fail(409,'Signed feeds are off on this server.');
    publicKey(input.public_key);
  }
  return txRetry(async db=>{
    const account=await bankAccountOf(db,s,input.bank,{lock:true,activeOnly:!remove});
    const current=await db.get('SELECT id,feed_id,revoked_at FROM pm_bank_feeds WHERE workspace_id=? AND project_id=? AND bank_account_id=? FOR UPDATE',key);
    if(remove){
      if(!current||current.revoked_at||current.feed_id!==input.feed)fail(409,'This connection changed. Refresh the page.');
      await db.run('UPDATE pm_bank_feeds SET public_key=?,revoked_at=NOW(3) WHERE workspace_id=? AND project_id=? AND bank_account_id=?',['',...key]);
      await activity(db,s,'pm.bank.disconnected',current.id,'Stopped signed deliveries for Books account #'+account.id);
      return;
    }
    await authorizedManager(db,s);
    if(!Number(account.account_active)||account.kind==='cash')fail(409,'Use an active checking, savings or card account.');
    const mapped=await db.get(`SELECT m.id FROM pm_simplefin_mappings m JOIN pm_simplefin_connections c
      ON c.workspace_id=m.workspace_id AND c.project_id=m.project_id AND c.public_id=m.public_id
      WHERE m.workspace_id=? AND m.project_id=? AND m.bank_account_id=? AND c.disconnected_at IS NULL FOR UPDATE`,key);
    if(mapped)fail(409,'This account already has a SimpleFIN source. Disconnect it before switching feeds.');
    if(current&&!current.revoked_at)fail(409,'Disconnect the existing feed before changing signing keys.');
    const token=randomBytes(16).toString('hex');
    const values=[token,input.public_key,s.userId];
    const id=current?current.id:(await db.run(`INSERT INTO pm_bank_feeds
      (workspace_id,project_id,bank_account_id,feed_id,public_key,configured_by) VALUES (?,?,?,?,?,?)`,[...key,...values])).insertId;
    if(current)await db.run('UPDATE pm_bank_feeds SET feed_id=?,public_key=?,configured_by=?,connected_at=NOW(3),revoked_at=NULL WHERE workspace_id=? AND project_id=? AND bank_account_id=?',[...values,...key]);
    await activity(db,s,'pm.bank.connected',id,'Enabled signed deliveries for Books account #'+account.id);
  });
}
export async function changeBank(s,input){
  if(!validId(input.bank))missing();
  const key=bankKey(s,input.bank);
  if(['connect','disconnect'].includes(input.action))return connection(s,input);
  if(input.action==='match'){
    // Only link a proposal to an already posted ledger entry. Books also supports
    // paying bills and creating deposits here. Those actions are not exposed.
    if(!validId(input.line)||typeof input.candidate!=='string'||!/^ledger:[1-9]\d*$/.test(input.candidate))
      fail(400,'Choose an existing ledger entry.');
    const found=await one('SELECT id FROM books_bank_lines WHERE workspace_id=? AND project_id=? AND bank_account_id=? AND id=?',[...key,Number(input.line)]);
    if(!found)missing();
    return matchLine(s,{line_id:found.id,candidate:input.candidate});
  }
  if(input.action==='begin'){
    if(typeof input.statement_end_on!=='string'||!/^\d{4}-\d\d-\d\d$/.test(input.statement_end_on)||
        input.statement_end_on>businessDay().date||typeof input.ending_balance!=='string'||!/^\-?\d{1,12}(\.\d{1,2})?$/.test(input.ending_balance))
      fail(400,'Enter the statement ending date and balance in dollars.');
    return startReconciliation(s,{bank_account_id:input.bank,statement_end_on:input.statement_end_on,ending_balance:input.ending_balance},{requireNew:true});
  }
  fail(400,'Choose a bank action.');
}
export async function readBank(s,input){
  const accounts=await listBankAccounts(s);
  const chosen=input.bank===undefined?accounts[0]:accounts.find(a=>validId(input.bank)&&a.id===Number(input.bank));
  if(input.bank!==undefined&&!chosen)missing();
  const common={accounts,bank:chosen||null,enabled:enabled(),today:businessDay().date,workspaceId:s.workspaceId};
  if(!chosen)return common;
  const page=input.page??'1';
  if(!validId(page)||Number(page)>100000)fail(400,'Choose a page.');
  const key=bankKey(s,chosen.id);
  const [conn,audit,review,recon,missingLines]=await Promise.all([
    one('SELECT feed_id,public_key,connected_at FROM pm_bank_feeds WHERE workspace_id=? AND project_id=? AND bank_account_id=? AND revoked_at IS NULL',key),
    q(`SELECT d.id,d.import_id,d.added,d.duplicates,d.received_at,i.id present,m.id simplefin
      FROM pm_bank_feed_deliveries d LEFT JOIN books_bank_imports i ON i.workspace_id=d.workspace_id AND i.project_id=d.project_id
        AND i.bank_account_id=d.bank_account_id AND i.id=d.import_id
      LEFT JOIN pm_simplefin_mappings m ON m.workspace_id=d.workspace_id AND m.project_id=d.project_id
        AND m.bank_account_id=d.bank_account_id AND m.public_id=d.feed_id
      WHERE d.workspace_id=? AND d.project_id=? AND d.bank_account_id=? ORDER BY d.id DESC LIMIT 12`,key),
    reviewQueue(s,{bank_account_id:chosen.id,status:'new',offset:(Number(page)-1)*12,limit:12}),
    reconcileView(s,{bank_account_id:chosen.id}),
    one(`SELECT COUNT(*) n FROM pm_bank_feed_items f LEFT JOIN books_bank_lines l ON l.workspace_id=f.workspace_id
      AND l.project_id=f.project_id AND l.bank_account_id=f.bank_account_id AND l.id=f.bank_line_id
      WHERE f.workspace_id=? AND f.project_id=? AND f.bank_account_id=? AND l.id IS NULL`,key)
  ]);
  const connection=conn?{id:conn.feed_id,fingerprint:digest(Buffer.from(conn.public_key,'base64')).slice(0,16),since:businessTime(conn.connected_at)}:null;
  const rows=review.rows.map(row=>({...row,candidates:row.candidates.filter(c=>c.kind==='ledger')}));
  return {...common,connection,rows,page:Number(page),hasMore:review.offset+rows.length<review.total,
    open:recon.rec,unreviewed:recon.unreviewed_bank_lines,missing:Number(missingLines.n),
    audit:audit.map(a=>({...a,date:businessTime(a.received_at)}))};
}
