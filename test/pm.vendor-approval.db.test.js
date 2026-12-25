import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {ensureTestDb,resetTables} from './helpers.js';
await ensureTestDb();
const {q,one,closePool}=await import('../src/db.js');
const {createWorkspaceWithOwner}=await import('../src/auth.js');
const {setWorkspaceApps}=await import('../src/entitlements.js');
const {createContactTx}=await import('../src/crm/store.js');
const {createProperty,addOwner,readProperty,linkJob}=await import('../src/pm/properties.js');
const {createCrew,setWorkOrderStatus}=await import('../src/field/work-orders.js');
const {createVendor}=await import('../src/books/vendors.js');
const {makeWorkOrder,createRequest,setNte}=await import('../src/pm/requests.js');
const {decideApproval,listApprovals}=await import('../src/pm/approvals.js');
const {vendorOffice,vendorOfficeChange,invitation,submitInvoice}=await import('../src/pm/vendors.js');

before(resetTables);
after(closePool);

async function order(){
  const {workspaceId,userId}=await createWorkspaceWithOwner({email:randomUUID()+'@example.org',
    password:'longenough123',workspaceName:'Property bills',plan:'internal'});
  await setWorkspaceApps(workspaceId,['pm','crm','field','books'],{source:'owner'});
  const projectId=(await q("INSERT INTO projects(workspace_id,name,domain) VALUES (?,'Repairs','')",[workspaceId])).insertId;
  const s={workspaceId,userId,projectId};
  const p=await createProperty(s,{name:'Birch',unit_labels:'North',approval_limit:'500'});
  for(const name of ['Owner One','Owner Two']){
    const contact=await createContactTx(s,{name});
    await addOwner(s,{property_id:p.id,contact_id:contact.id,pct:'50'});
  }
  const unit=(await readProperty(s,p.id)).units[0];
  const crew=await createCrew(s,{name:'Repair crew'});
  const request=await createRequest(s,{unit_id:unit.id,description:'Repair the kitchen sink'});
  const {work_order_id:work,job_id:job}=await makeWorkOrder(s,{request_id:request.id,crew_id:crew.id,nte:'1000'});
  const [first]=await listApprovals(s,{status:'pending'});
  await decideApproval(s,{approval_id:first.id,decision:'approve',note:'Confirmed'});
  const keys=[workspaceId,projectId,work];
  const price=nte=>setNte(s,{request_id:request.id,nte});
  const status=value=>setWorkOrderStatus(s,{work_order_id:work,status:value});
  async function submit(){
    await status('done');
    const vendor=await createVendor(s,{name:'Plumbing business'});
    const issued=await vendorOfficeChange(s,{action:'assign',vendor:vendor.id,work,confirm:'1'});
    const link=await invitation(issued.path.split('/').at(-1));
    const invoice=await submitInvoice(link,{work,number:'PL-123',amount:'900',date:'2026-01-02',proof:'New sink',confirm:'1'});
    return action=>vendorOfficeChange(s,{action,invoice,note:'Reviewed',confirm:'1',due:'2026-02-25'});
  }
  return {s,job,price,status,submit,keys};
}

test('moving the job before vendor assignment cannot transfer another property’s approval',async()=>{
  const {s,job,submit}=await order();
  const other=await createProperty(s,{name:'Sycamore',approval_limit:'500'});
  await linkJob(s,{property_id:other.id,job_id:job});
  const review=await submit();
  const {invoices,counts}=await vendorOffice(s,{queue:'holds'});
  assert.equal(counts.holds,1);
  assert.equal(invoices[0].check.coverage,null);
  assert.match(invoices[0].check.problems[0],/owner approval/i);
  await assert.rejects(review('approve'),{statusCode:409,message:invoices[0].check.problems[0]});
  await review('return');
});

test('clearing a work order price clears invoice authorization even with a previous approval on file',async()=>{
  const {price,submit}=await order();
  assert.equal((await price('')).approval,'none');
  const review=await submit();
  await assert.rejects(review('approve'),{statusCode:409});
});

test('an expired higher request cannot authorize billing from a saved earlier amount',async()=>{
  const {price,status,submit}=await order();
  assert.equal((await price('1200')).approval,'pending');
  await status('canceled');
  const review=await submit();
  await assert.rejects(review('approve'),{statusCode:409});
});

test('a restored first-owner approval works, but losing current coverage before posting blocks the unpaid bill',async()=>{
  const {s,price,submit,keys}=await order();
  await price('1200');
  assert.equal((await price('950')).approval,'approved');
  const review=await submit();
  await review('approve');
  const accepted=await vendorOffice(s,{queue:'accepted'});
  assert.equal(accepted.counts.accepted,1);
  assert.equal(accepted.invoices[0].check.coverage,100000);
  assert.equal(accepted.invoices[0].check.limit,95000);
  await q("UPDATE pm_owner_approvals SET status='expired' WHERE workspace_id=? AND project_id=? AND work_order_id=?",keys);
  const {invoice,counts}=await vendorOffice(s,{invoice:accepted.invoices[0].invoice_id});
  assert.equal(counts.holds,1);
  assert.equal(invoice.check.coverage,null);
  assert.match(invoice.check.problems[0],/owner approval/i);
  await assert.rejects(review('post'),{statusCode:409,message:invoice.check.problems[0]});
  assert.equal((await one('SELECT COUNT(*) n FROM field_ap WHERE workspace_id=? AND project_id=?',keys.slice(0,2))).n,0);
  await review('return');
});

test('one current decision must cover the whole order, and incomplete decision records do not count',async()=>{
  const {submit,keys}=await order();
  const review=await submit();
  const where='workspace_id=? AND project_id=? AND work_order_id=?';
  await q("UPDATE pm_owner_approvals SET status='approved',amount_cents=90000,decided_at=NOW(3) WHERE "+where,keys);
  await assert.rejects(review('approve'),{statusCode:409});
  await q("UPDATE pm_owner_approvals SET amount_cents=100000,decided_at=NULL WHERE "+where,keys);
  await assert.rejects(review('approve'),{statusCode:409});
  await q("UPDATE pm_owner_approvals SET decided_at=NOW(3) WHERE "+where+" LIMIT 1",keys);
  await review('approve');
  await review('post');
  const bill=await one('SELECT amount_cents,paid_at FROM field_ap WHERE workspace_id=? AND project_id=?',keys.slice(0,2));
  assert.equal(bill.amount_cents,90000);
  assert.equal(bill.paid_at,null);
});

test('review explains blocked actions and respects the exact property threshold, work limit and blank limits',async()=>{
  const {orderFindings}=await import('../src/pm/vendors-approval.js');
  const current={work_status:'done',work_approval:'none',approval_limit_cents:50000,amount_cents:50000,
    nte_cents:null,owner_coverage:null};
  const findings=fields=>orderFindings({...current,...fields});
  assert.deepEqual(findings({}),[]);
  assert.match(findings({work_status:'in_progress'}).join(' '),/Field/);
  assert.match(findings({work_approval:'pending'}).join(' '),/pending|waiting/i);
  assert.match(findings({work_approval:'declined'}).join(' '),/declined/i);
  assert.match(findings({nte_cents:49999}).join(' '),/limit/i);
  assert.match(findings({amount_cents:50001}).join(' '),/owner/i);
  assert.match(findings({approval_limit_cents:null}).join(' '),/owner/i);
  assert.match(findings({approval_limit_cents:0,nte_cents:50000,owner_coverage:50000}).join(' '),/owner/i);
  assert.deepEqual(findings({work_approval:'approved',approval_limit_cents:null,nte_cents:50000,owner_coverage:50000}),[]);
  assert.ok(findings({amount_cents:0}).length);
  assert.ok(findings({amount_cents:1.5}).length);
  assert.ok(findings({work_approval:'unknown'}).length);
});
