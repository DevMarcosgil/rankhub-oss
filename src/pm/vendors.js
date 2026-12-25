import {proofImage} from './applications-image.js';
import {q,one} from '../db.js';
import {txRetry,fail,str,activity} from '../crm/store.js';
import {businessDay,centsOf,fmtDate,dateOf,insertApOnJob} from '../field/store.js';
import {appsFor} from '../entitlements.js';
import {permissionsFor} from '../field/team.js';
import {rosContext,gateDecision} from '../ui/roles.js';
import {hashToken,newUrlToken} from '../util/token-hash.js';
import {seal,unseal} from '../vault.js';
import {directOwner} from '../launch/feature-panel.js';
import {validId,pmRights} from './operations-access.js';
import {canReviewRent} from './rent-review-routes.js';
import {ownerCoverageSql,orderFindings} from './vendors-approval.js';
import {conflictColumns,matchingBills,reserveNumber} from './vendors-match.js';
import {expenseAccounts} from '../books/bills.js';
import {dueDateFor} from '../books/vendors.js';

const ids=s=>[s.workspaceId,s.projectId];
const part='workspace_id=? AND project_id=?';
const id=value=>{
  if(!validId(value)) fail(400,'Choose an available record.');
  return Number(value);
};
const gone=()=>fail(404,'This vendor link or work order is unavailable. Request a fresh link from the office.');
const required=(value,label,max)=>str(value,{label,max,min:1});
const binding=(s,order,number)=>['pm-vendor',...ids(s),order,number].join(':');
const statuses="w.status IN ('dispatched','viewed','accepted','in_progress','done')";
const eligible=`FROM field_work_orders w
  JOIN field_jobs j ON j.id=w.job_id AND j.workspace_id=w.workspace_id AND j.project_id=w.project_id
  JOIN pm_properties p ON p.id=j.property_id AND p.workspace_id=j.workspace_id AND p.project_id=j.project_id
  WHERE w.workspace_id=? AND w.project_id=? AND ${statuses} AND (w.crew_id IS NOT NULL OR w.crew_lead_contact_id IS NOT NULL)
    AND j.deleted_at IS NULL AND j.archived_at IS NULL AND p.archived_at IS NULL AND p.status<>'inactive'`;
const matches=`JOIN field_work_orders w ON w.workspace_id=o.workspace_id AND w.project_id=o.project_id AND w.id=o.work_order_id
  AND w.job_id=o.job_id AND w.crew_id<=>o.crew_id AND w.crew_lead_contact_id<=>o.lead_id
  JOIN field_jobs j ON j.id=o.job_id AND j.workspace_id=o.workspace_id AND j.project_id=o.project_id
    AND j.property_id=o.property_id AND j.deleted_at IS NULL AND j.archived_at IS NULL`;

const viewable=`FROM pm_vendor_orders o ${matches}
  JOIN pm_vendor_links l ON l.id=o.link_id AND l.property_id=o.property_id AND l.workspace_id=o.workspace_id AND l.project_id=o.project_id
  JOIN pm_properties p ON p.id=o.property_id AND p.workspace_id=o.workspace_id AND p.project_id=o.project_id
  JOIN books_vendors v ON v.id=l.vendor_id AND v.workspace_id=l.workspace_id AND v.project_id=l.project_id`;
const current=`o.workspace_id=? AND o.project_id=? AND p.archived_at IS NULL AND p.status<>'inactive' AND v.archived_at IS NULL AND ${statuses}`;
const hasWork=(db,keys,portal)=>db.get(`SELECT o.id ${viewable} WHERE ${current} AND o.link_id=? LIMIT 1 FOR UPDATE`,[...keys,portal]);
const reasons=new Map([['vendor','Wrong vendor'],['crew','Crew changed'],['cancel','Work canceled'],['private','Sharing no longer needed']]);

export function vendorAccess({req,rights,grants,financial,seat}){
  return directOwner(req.auth)&&req.apps.has('books')&&rights.jobs&&rights.edit&&rights.documents&&financial&&rights.saveStatement&&
    ['books.view','books.edit','jobs.edit'].every(k=>grants.has(k))&&(!seat||gateDecision({level:seat.access?.jobs,method:'POST'})==='allow');
}
export function vendorStatus(r){
  if(!r.invoice_id) return 'Awaiting invoice';
  if(r.status==='returned') return 'Changes requested';
  if(r.status==='approved') return 'Accepted by property manager';
  if(r.status!=='posted') return 'Under review';
  if(!r.bill_id||r.bill_amount!==r.amount_cents||r.bill_number!==r.invoice_no||r.approval==='rejected') return 'Check with the office';
  if(r.paid_at&&Number(r.paid_cents??r.amount_cents)===r.amount_cents) return 'Paid in full';
  return Number(r.paid_cents)>0?'Partially paid':'Awaiting payment';
}
const amounts=`i.id AS invoice_id,i.invoice_no,i.invoice_date,i.amount_cents,i.status,
  a.id AS bill_id,a.amount_cents AS bill_amount,a.invoice_no AS bill_number,a.paid_at,a.paid_cents,a.approval`;
const bill=`LEFT JOIN field_ap a ON a.workspace_id=i.workspace_id AND a.project_id=i.project_id
  AND a.id=i.ap_id AND a.vendor_id=i.vendor_id AND a.job_id=o.job_id`;

// A suggestion is a local count of human-entered, non-rejected job bills. No
// invoice or attachment leaves the workspace. A named account must still pass
// the normal Books expense-account check when the reviewer posts the bill.
async function suggestCoding(s,invoice){
  const accounts=await expenseAccounts(s);
  const recent=await q(`SELECT a.account_id FROM field_ap a
    JOIN books_accounts c ON c.id=a.account_id AND c.workspace_id=a.workspace_id AND c.project_id=a.project_id
    WHERE a.workspace_id=? AND a.project_id=? AND a.vendor_id=? AND a.source='app' AND a.approval IN ('approved','none')
      AND c.type='expense' AND c.active=1 ORDER BY a.id DESC LIMIT 20`,[...ids(s),invoice.vendor_id]);
  const counts=new Map();
  for(const r of recent) counts.set(r.account_id,(counts.get(r.account_id)||0)+1);
  const favorite=accounts.find(a=>counts.get(a.id)>=2&&counts.get(a.id)*2>recent.length);
  const fallback=accounts.find(a=>a.id===invoice.default_account_id);
  const suggestion=favorite||fallback;
  const reason=favorite?'Used on '+counts.get(favorite.id)+' of '+recent.length+' recent coded bills for this vendor.':
    fallback?'This is the active default account for this vendor.':
    accounts.length?'No consistent account history. Select an expense account.':'No active expense codes. Books will apply its usual default.';
  return {accounts,suggestion,reason,due:dueDateFor(fmtDate(invoice.invoice_date),invoice.terms_days)};
}

// The queue and the transactional decision use the same conditions. A prior
// page load cannot authorize an acceptance after a reassignment or a new bill.
const checksSql=lock=>`SELECT i.id,i.vendor_id,i.status,i.invoice_no,i.invoice_date,i.amount_cents,
    o.job_id,w.id AS work_order_id,p.approval_limit_cents,w.status AS work_status,w.nte_cents,
    w.approval AS work_approval,${ownerCoverageSql(lock)} AS owner_coverage,${conflictColumns(lock)}
  FROM pm_vendor_invoices i JOIN pm_vendor_orders o ON o.latest_id=i.id AND o.id=i.order_id
    AND o.workspace_id=i.workspace_id AND o.project_id=i.project_id AND o.property_id=i.property_id
  ${matches}
  JOIN pm_vendor_links l ON l.workspace_id=o.workspace_id AND l.project_id=o.project_id
    AND l.id=o.link_id AND l.property_id=i.property_id AND l.vendor_id=i.vendor_id
  JOIN pm_properties p ON p.id=o.property_id AND p.workspace_id=o.workspace_id AND p.project_id=o.project_id
  JOIN books_vendors v ON v.id=i.vendor_id AND v.workspace_id=i.workspace_id AND v.project_id=i.project_id
  WHERE i.workspace_id=? AND i.project_id=? AND p.archived_at IS NULL AND p.status<>'inactive' AND v.archived_at IS NULL`;
function assess(row){
  if(!row)return {current:false,problems:['This assignment changed. Check the crew, job, property and vendor before continuing.'],matches:[]};
  const problems=orderFindings(row),matches=matchingBills(row);
  if(matches.length)problems.push('Possible duplicate invoice. Compare the vendor number with the existing record before continuing.');
  return {current:true,problems,matches,limit:row.nte_cents,threshold:row.approval_limit_cents,coverage:row.owner_coverage,
    status:row.work_status,approval:row.work_approval};
}

export async function vendorOffice(s,input){
  const keys=ids(s);
  const vendors=await q(`SELECT id,name FROM books_vendors WHERE ${part} AND archived_at IS NULL ORDER BY name,id`,keys);
  const work=await q(`SELECT w.id,w.title,w.status,p.name AS property FROM field_work_orders w
    JOIN field_jobs j ON j.id=w.job_id AND j.workspace_id=w.workspace_id AND j.project_id=w.project_id
    JOIN pm_properties p ON p.id=j.property_id AND p.workspace_id=j.workspace_id AND p.project_id=j.project_id
    LEFT JOIN pm_vendor_orders o ON o.workspace_id=w.workspace_id AND o.project_id=w.project_id AND o.work_order_id=w.id
    WHERE w.workspace_id=? AND w.project_id=? AND ${statuses} AND o.id IS NULL
      AND (w.crew_id IS NOT NULL OR w.crew_lead_contact_id IS NOT NULL)
      AND j.deleted_at IS NULL AND j.archived_at IS NULL AND p.archived_at IS NULL AND p.status<>'inactive'
    ORDER BY w.id DESC`,keys);
  const portals=await q(`SELECT l.id,v.name,p.name AS property,l.expires_at,l.revoked_at,
      l.expires_at>NOW(3) AND l.revoked_at IS NULL AS active
    FROM pm_vendor_links l JOIN books_vendors v ON v.id=l.vendor_id AND v.workspace_id=l.workspace_id AND v.project_id=l.project_id
    JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
    WHERE l.workspace_id=? AND l.project_id=? ORDER BY l.id DESC`,keys);
  const assigned=await q(`SELECT id,link_id,work_order_id,latest_id FROM pm_vendor_orders WHERE ${part} ORDER BY id`,keys);
  const available=await q(`SELECT o.id,w.title ${viewable} WHERE ${current}`,keys);
  const titles=new Map(available.map(a=>[a.id,a.title]));
  const byId=new Map(portals.map(p=>[p.id,Object.assign(p,{orders:[],visible:[]})]));
  for(const a of assigned){
    const portal=byId.get(a.link_id);
    if(!portal) continue;
    portal.orders.push({...a,visible:titles.has(a.id),title:titles.get(a.id)});
    if(titles.has(a.id)) portal.visible.push('#'+a.work_order_id);
  }
  const invoices=await q(`SELECT ${amounts},o.work_order_id,i.vendor_id,v.terms_days,v.default_account_id,v.name,p.name AS property,i.review_note,i.reviewed_by,i.posted_by,i.submitted_at
    FROM pm_vendor_invoices i JOIN pm_vendor_orders o ON o.id=i.order_id AND o.workspace_id=i.workspace_id AND o.project_id=i.project_id
    JOIN books_vendors v ON v.id=i.vendor_id AND v.workspace_id=i.workspace_id AND v.project_id=i.project_id
    JOIN pm_properties p ON p.id=i.property_id AND p.workspace_id=i.workspace_id AND p.project_id=i.project_id
    ${bill} WHERE i.workspace_id=? AND i.project_id=? ORDER BY i.status='submitted' DESC,i.id DESC`,keys);
  const pending=await q(checksSql(false)+" AND i.status IN ('submitted','approved')",keys);
  const byInvoice=new Map(pending.map(row=>[row.id,row]));
  const queues={all:'All',holds:'Needs attention',ready:'Ready to review',accepted:'Ready for Books',history:'Posted or returned'};
  const queue=typeof input.queue==='string'&&Object.hasOwn(queues,input.queue)?input.queue:'all';
  const counts={all:invoices.length,holds:0,ready:0,accepted:0,history:0};
  for(const r of invoices){
    if(['submitted','approved'].includes(r.status)){
      r.check=assess(byInvoice.get(r.invoice_id));
      r.queue=r.check.problems.length?'holds':r.status==='approved'?'accepted':'ready';
    }else r.queue='history';
    counts[r.queue]++;
  }
  let invoice=null,proof=null;
  if(input.invoice!==undefined){
    invoice=invoices.find(r=>r.invoice_id===id(input.invoice));
    if(!invoice) fail(404,'Invoice not found.');
    const row=await one(`SELECT order_id,proof_sealed FROM pm_vendor_invoices WHERE ${part} AND id=?`,[...keys,invoice.invoice_id]);
    proof=unseal(row.proof_sealed,binding(s,row.order_id,invoice.invoice_no));
  }
  const coding=invoice?.status==='approved'?await suggestCoding(s,invoice):null;
  if(coding&&proof?.capture?.due) coding.due=proof.capture.due;
  return {vendors,work,portals,invoices:queue==='all'?invoices:invoices.filter(r=>r.queue===queue),
    invoice,proof,vendorStatus,fmtDate,issued:null,coding,reasons,queues,queue,counts};
}

async function issue(db,s,input){
  const keys=ids(s);
  const token=newUrlToken(),hash=hashToken(token);
  if(input.confirm!=='1') fail(400,'Confirm the vendor and work order before sharing.');
  let portal;
  if(input.action==='assign'){
    const vendor=id(input.vendor);
    if(!await db.get(`SELECT id FROM books_vendors WHERE ${part} AND id=? AND archived_at IS NULL FOR UPDATE`,[...keys,vendor]))
      fail(404,'Vendor not found.');
    const work=await db.get(`SELECT w.id,w.crew_id,w.crew_lead_contact_id,w.job_id,p.id AS property_id ${eligible} AND w.id=? FOR UPDATE`,[...keys,id(input.work)]);
    if(!work) fail(404,'Work order unavailable.');
    if(await db.get(`SELECT id FROM pm_vendor_orders WHERE ${part} AND work_order_id=? FOR UPDATE`,[...keys,work.id]))
      fail(409,'This work order is already assigned.');
    const link=await db.get(`SELECT id FROM pm_vendor_links WHERE ${part} AND property_id=? AND vendor_id=? FOR UPDATE`,[...keys,work.property_id,vendor]);
    portal=link?.id??(await db.run(`INSERT INTO pm_vendor_links (workspace_id,project_id,property_id,vendor_id,token_hash,issued_by,expires_at)
      VALUES (?,?,?,?,?,?,NOW(3))`,[...keys,work.property_id,vendor,hash,s.userId])).insertId;
    await db.run(`INSERT INTO pm_vendor_orders
      (workspace_id,project_id,property_id,link_id,job_id,work_order_id,crew_id,lead_id,assigned_by,assigned_at)
      VALUES (?,?,?,?,?,?,?,?,?,NOW(3))`,[...keys,work.property_id,portal,work.job_id,work.id,work.crew_id,work.crew_lead_contact_id,s.userId]);
  }else{
    portal=id(input.portal);
    if(!await db.get(`SELECT id FROM pm_vendor_links WHERE ${part} AND id=? FOR UPDATE`,[...keys,portal])) fail(404,'Vendor link not found.');
    if(!await hasWork(db,keys,portal)) fail(409,'This portal has no available orders. Check the crew and assign current work first.');
  }
  const result=await db.run(`UPDATE pm_vendor_links SET issued_by=?,token_hash=?,expires_at=DATE_ADD(NOW(3),INTERVAL 30 DAY),revoked_at=NULL
    WHERE ${part} AND id=?`,[s.userId,hash,...keys,portal]);
  if(!result.affectedRows) fail(404,'Vendor link not found.');
  return {portal,path:'/share/vendor/'+token};
}

// Keep the work and every invoice. Only an unbilled sharing relationship can be removed.
// Lock both identities so a stale form cannot undo a later assignment of the same work.
async function withdraw(db,s,input){
  const keys=ids(s),portal=id(input.portal),assignment=id(input.assignment),work=id(input.work);
  if(input.confirm!=='1'||!reasons.has(input.reason)) fail(400,'Choose a reason and confirm which order to stop sharing.');
  const link=await db.get(`SELECT vendor_id,property_id FROM pm_vendor_links WHERE ${part} AND id=? FOR UPDATE`,[...keys,portal]);
  const params=[...keys,assignment,portal,work];
  const where=`${part} AND id=? AND link_id=? AND work_order_id=?`;
  const order=link&&await db.get(`SELECT latest_id,property_id FROM pm_vendor_orders WHERE ${where} FOR UPDATE`,params);
  if(!order||order.property_id!==link.property_id) fail(409,'This assignment changed. Reload vendor invoices before continuing.');
  if(order.latest_id!=null||await db.get(`SELECT id FROM pm_vendor_invoices WHERE ${part} AND order_id=? LIMIT 1 FOR UPDATE`,[...keys,assignment]))
    fail(409,'Keep this assignment with its invoice history. Revoke the portal to stop access.');
  const removed=await db.run(`DELETE FROM pm_vendor_orders WHERE ${where} AND latest_id IS NULL`,params);
  if(removed.affectedRows!==1) fail(409,'The assignment changed. Refresh and try again.');
  if(!await hasWork(db,keys,portal))
    await db.run(`UPDATE pm_vendor_links SET revoked_at=COALESCE(revoked_at,NOW(3)) WHERE ${part} AND id=?`,[...keys,portal]);
  await activity(db,s,'pm.vendor.withdraw',portal,
    `Stopped sharing order #${work} under assignment #${assignment} on portal #${portal} with vendor #${link.vendor_id}. ${reasons.get(input.reason)}.`);
}

async function review(db,s,input){
  const keys=ids(s),invoice=id(input.invoice);
  const row=await db.get(checksSql(true)+' AND i.id=? FOR UPDATE',[...keys,invoice]);
  if(!row) fail(404,'Invoice or current assignment not found.');
  if(input.action!=='return'){
    const {problems}=assess(row);
    if(problems.length)fail(409,problems[0]);
  }
  if(input.action==='post'){
    if(row.status!=='approved') fail(409,'Choose an accepted invoice that has no existing bill.');
    if(input.confirm!=='1') fail(400,'Confirm creation of the unpaid bill.');
    const due=dateOf(required(input.due,'Due date',10));
    if(due<fmtDate(row.invoice_date)) fail(400,'The due date cannot precede the invoice.');
    const account=input.account?id(input.account):null;
    if(!account&&await db.get(`SELECT id FROM books_accounts WHERE ${part} AND type='expense' AND active=1 LIMIT 1`,keys))
      fail(400,'Choose an expense account and confirm the invoice coding.');
    const bill=await insertApOnJob(db,s,row.job_id,{vendor_id:row.vendor_id,invoice_no:row.invoice_no,source:'app',
      account_id:account,amount:(row.amount_cents/100).toFixed(2),invoice_date:fmtDate(row.invoice_date),due_date:due,said:'Vendor bill entered.'});
    await db.run(`UPDATE pm_vendor_invoices SET status='posted',ap_id=?,posted_by=?,posted_at=NOW(3) WHERE ${part} AND id=?`,[bill.id,s.userId,...keys,invoice]);
  }else{
    if(row.status!=='submitted'&&!(input.action==='return'&&row.status==='approved')) fail(409,'The invoice has already been reviewed.');
    const status=input.action==='return'?'returned':'approved';
    await db.run(`UPDATE pm_vendor_invoices SET status=?,review_note=?,reviewed_at=NOW(3),reviewed_by=? WHERE ${part} AND id=?`,
      [status,required(input.note,'Review note',500),s.userId,...keys,invoice]);
  }
}

export async function vendorOfficeChange(s,input){
  return txRetry(async db=>{
    if(input.action==='withdraw'){
      await withdraw(db,s,input);
      return null;
    }
    let issued=null;
    if(['issue','assign'].includes(input.action)) issued=await issue(db,s,input);
    else if(input.action==='revoke'){
      const result=await db.run(`UPDATE pm_vendor_links SET revoked_at=NOW(3) WHERE ${part} AND id=?`,[...ids(s),id(input.portal)]);
      if(!result.affectedRows) fail(404,'Portal not found.');
    }else if(['return','approve','post'].includes(input.action)) await review(db,s,input);
    else fail(400,'Choose a vendor action.');
    await activity(db,s,'pm.vendor.'+input.action,issued?.portal??(input.action==='revoke'?id(input.portal):id(input.invoice)),'Vendor workflow updated.');
    return issued;
  });
}

// A URL only identifies an invitation. Every read and submission checks the original issuer,
// current apps, property, linked vendor, current job and unchanged crew assignment.
export async function invitation(token){
  if(!/^[A-Za-z0-9_-]{43}$/.test(token)) gone();
  const hash=hashToken(token);
  const row=await one(`SELECT l.id,l.workspace_id,l.project_id,l.property_id,l.vendor_id,l.issued_by,p.name AS property,v.name AS vendor
    FROM pm_vendor_links l JOIN pm_properties p ON p.id=l.property_id AND p.workspace_id=l.workspace_id AND p.project_id=l.project_id
    JOIN books_vendors v ON v.id=l.vendor_id AND v.workspace_id=l.workspace_id AND v.project_id=l.project_id
    JOIN users u ON u.id=l.issued_by AND u.workspace_id=l.workspace_id
    WHERE l.token_hash=? AND l.expires_at>NOW(3) AND l.revoked_at IS NULL AND u.role='owner' AND u.deactivated_at IS NULL
      AND p.archived_at IS NULL AND p.status<>'inactive' AND v.archived_at IS NULL`,[hash]);
  if(!row) gone();
  const scope={workspaceId:row.workspace_id,projectId:row.project_id,userId:row.issued_by};
  const auth={kind:'session',workspace:{id:scope.workspaceId},user:{id:scope.userId,role:'owner'}};
  const [apps,grants,seat]=await Promise.all([appsFor(scope.workspaceId),permissionsFor(scope),rosContext(auth,{optionalAssignment:true})]);
  const req={auth,apps};
  const rights=pmRights(req,grants,seat);
  if(!apps.has('pm')||!vendorAccess({req,rights,grants,seat,financial:rights.statements&&canReviewRent(grants,seat)})) gone();
  return {scope,row,hash};
}

const portalSql=`SELECT o.id,o.work_order_id,w.title,w.status AS work_status,${amounts},
    IF(i.status='returned',i.review_note,NULL) AS reason
  ${viewable}
  LEFT JOIN pm_vendor_invoices i ON i.id=o.latest_id AND i.workspace_id=o.workspace_id AND i.project_id=o.project_id AND i.vendor_id=l.vendor_id
  ${bill}
  WHERE ${current} AND o.link_id=? AND l.token_hash=? AND l.revoked_at IS NULL AND l.expires_at>NOW(3)`;

export async function portalOrders({scope,row,hash}){
  const orders=await q(portalSql+' ORDER BY o.id DESC',[...ids(scope),row.id,hash]);
  if(!orders.length) gone();
  return orders;
}

export async function submitInvoice({scope:s,row,hash},input){
  const work=id(input.work),keys=ids(s);
  const amount=centsOf(required(input.amount,'Amount',18));
  const date=dateOf(required(input.date,'Invoice date',10));
  const number=required(input.number,'Invoice number',60);
  if(!amount||date<'1900-01-01'||date>businessDay().date||input.confirm!=='1') fail(400,'Verify the invoice date, positive amount and completion.');
  const evidence={summary:required(input.proof,'Work completed',1800),photo:proofImage(input.photo),image:proofImage(input.image)};
  return txRetry(async db=>{
    const order=await db.get(portalSql+' AND w.id=? FOR UPDATE',[...keys,row.id,hash,work]);
    if(!order) gone();
    if(order.invoice_id&&order.status!=='returned') fail(409,'This order already has a submitted invoice.');
    return saveVendorInvoice(db,s,row,order,{number,amount,date,evidence});
  });
}

export async function saveVendorInvoice(db,s,row,order,{number,amount,date,evidence}){
  const keys=ids(s);
  await reserveNumber(db,keys,row.vendor_id,number);
  const payload=JSON.stringify(seal(evidence,binding(s,order.id,number)));
  const r=await db.run(`INSERT INTO pm_vendor_invoices
    (workspace_id,project_id,property_id,order_id,vendor_id,invoice_no,invoice_date,amount_cents,proof_sealed,status,submitted_at)
    VALUES (?,?,?,?,?,?,?,?,?,'submitted',NOW(3))`,[...keys,row.property_id,order.id,row.vendor_id,number,date,amount,payload]);
  await db.run(`UPDATE pm_vendor_orders SET latest_id=? WHERE ${part} AND id=? AND link_id=?`,[r.insertId,...keys,order.id,row.id]);
  if(evidence.capture) await activity(db,s,'pm.vendor.captured',r.insertId,'Office submitted an invoice for review.');
  else await activity(db,{...s,userId:null},'pm.vendor.submitted',r.insertId,'Vendor submitted an invoice.');
  return r.insertId;
}

export async function captureOrders(db,s,orderId=null){
  return db.all(`SELECT o.id,o.work_order_id,o.latest_id,o.link_id,o.property_id,l.vendor_id,v.name AS vendor,w.title,p.name AS property
    FROM pm_vendor_orders o ${matches}
    JOIN pm_vendor_links l ON l.id=o.link_id AND l.workspace_id=o.workspace_id AND l.project_id=o.project_id AND l.property_id=o.property_id
    JOIN pm_properties p ON p.id=o.property_id AND p.workspace_id=o.workspace_id AND p.project_id=o.project_id
    JOIN books_vendors v ON v.id=l.vendor_id AND v.workspace_id=o.workspace_id AND v.project_id=o.project_id
    LEFT JOIN pm_vendor_invoices i ON i.id=o.latest_id AND i.workspace_id=o.workspace_id AND i.project_id=o.project_id
      AND i.order_id=o.id AND i.vendor_id=l.vendor_id
    WHERE o.workspace_id=? AND o.project_id=? AND p.archived_at IS NULL AND p.status<>'inactive' AND v.archived_at IS NULL
      AND (o.latest_id IS NULL OR i.status='returned') AND ${statuses}
      ${orderId?'AND o.id=? FOR UPDATE':'ORDER BY o.id DESC'}`,orderId?[...ids(s),orderId]:ids(s));
}
