import { identity as tr } from '../src/i18n.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ejs from 'ejs';

const name = 'Record Payment <crew>';
const body = 'Back to Job <customer>';
const invoice = {id:21,invoice_number:'I-21',customer_name:name,status:'sent',total_display:'$275.00',
  balance_display:'$270.00',due_date:'2026-12-18',is_open:true,is_overdue:true,field_job_id:9};
const job = {title:name,customer:{name}};
const base = {tr,asset:s=>s,jobId:9,projectId:22,qs:'?project=22',brandKey:'test',saved:true,errorMsg:null,
  canRecordPayment:true,canOpenRelated:()=>true};
const cases = {
  'job-materials':['Add Material',{vm:{job_title:name, items:[{item:name,qty:3,unit:'pcs',ordered:false}],supply_order:{ready:true,order_text:body}}}],
  'job-change-orders':['Mark Approved',{view:{job,summary:{items:[{id:7,status:'pending_approval',status_label:'Waiting Approval',can_update_status:true,description:name}]}}}],
  'job-insurance':['Homeowner Deductible',{vm:{job_title:name,claim:{plain_note:'note'},inputs:{rcv:'275.00'}}}],
  'job-invoice':['Record Payment',{invoiceId:21,invoiceVm:{...invoice,customer:{name},status_label:'Balance Due'},reminder:{email_subject:name,sms_text:body}}],
  'job-costing':['Save Cost',{vm:{job_title:name,summary:{breakdown:[{label:'Labor',display:'$275.00'}]},categories:['fuel_mileage']}}],
  'job-proposal':['Collect Signature',{proposal:{job,customer:{name},header:{},options:[{title:name,can_approve:true}]},shareMessage:{email_subject:name,sms_text:body}}],
  'job-review':['Manage review requests',{vm:{job_title:name,customer_name:name,review_url:'/review',review:{ready:true,email_body:body,sms_text:body,email_subject:name}}}],
  estimates:['Classic Estimates',{view:{tabs:[{label:'Field Drafts'}],items:[{title:name,kind_label:'Estimate',kind:'estimate',status:'draft',customer_name:name}]}}],
  invoices:['Open Invoices',{view:{invoices:[invoice],owed_count:1,overdue_count:1,job_id:9}}],
  money:['Daily receipts',{vm:{kpis:[{label:'Job Costs',value:'$275.00'}],unpaid_invoices:[invoice]},booksCard:null,moneyTabs:[],activeTab:'invoices'}],
};
function render(key, overrides={}) {
  const filename = fileURLToPath(new URL('../views/ros/page-'+key+'.ejs',import.meta.url));
  const page = ejs.compile(readFileSync(filename,'utf8'), {filename});
  return page({...base,...cases[key][1],...overrides});
}
const translate = s => {
  assert.notEqual(s,name);
  assert.notEqual(s,body);
  return 'ES('+s+')';
};
const wire = html => html.match(/\b(?:name|value|action|href|method|data-doc-kind)="[^"]*"/g);

for (const [key,[control]] of Object.entries(cases)) {
  test(key+' translates crew controls while keeping English fallback, document data and form values',()=>{
    const english = render(key);
    assert.equal(english,render(key,{crewTr:s=>s}));
    assert.ok(english.includes(control));
    const spanish = render(key,{crewTr:translate});
    assert.ok(spanish.includes('ES('+control+')'),control);
    assert.deepEqual(wire(spanish),wire(english));
    assert.ok(spanish.includes('Record Payment &lt;crew&gt;'));
    if (['job-invoice','job-proposal','job-review','job-materials'].includes(key)) {
      assert.ok(spanish.includes('Back to Job &lt;customer&gt;'));
    }
  });
}

test('money and invoices keep payment actions behind permission and preserve balances',()=>{
  for (const key of ['money','invoices']) {
    const allowed = render(key,{crewTr:translate});
    assert.ok(allowed.includes('ES(Record Payment)'));
    assert.match(allowed,/data-ros-record-payment-form/);
    const denied = render(key,{crewTr:translate,canRecordPayment:false});
    assert.doesNotMatch(denied,/data-ros-record-payment-form|ES\(Record Payment\)/);
    assert.match(denied,/\$270\.00/);
  }
});

test('review opt-out and blocked channels never display customer message text',()=>{
  const vm = {...cases['job-review'][1].vm,smsBlocked:'No recorded consent for this channel',emailBlocked:'The contact opted out of email'};
  const html=render('job-review',{vm,crewTr:translate});
  assert.match(html,/ES\(No recorded consent for this channel\)/);
  assert.match(html,/ES\(The contact opted out of email\)/);
  assert.doesNotMatch(html,/&lt;customer&gt;/);
});

test('job invoices show drafts separately from payments and hide unauthorized actions', () => {
  const pending = {saved:false, hasInvoice:false, canStartInvoice:true, draftInvoiceId:null};
  const fresh = render('job-invoice', pending);
  assert.match(fresh, /action="\/ros\/jobs\/9\/invoice\/start\?project=22"/);
  assert.doesNotMatch(fresh, /Payment recorded|\/payment\?|ros-invoice-reminder/);
  const draft = render('job-invoice', {...pending, draftInvoiceId:31});
  assert.match(draft, /href="\/crm\/payments\?project=22&amp;tab=invoices&amp;doc=31"/);
  assert.doesNotMatch(draft, /Payment recorded|invoice\/start|\/payment\?|ros-invoice-reminder/);
  const denied = render('job-invoice', {...pending, canStartInvoice:false, draftInvoiceId:31});
  assert.doesNotMatch(denied, /doc=31|invoice\/start|\/payment\?/);
  const view = render('job-invoice', {saved:false, hasInvoice:true, canRecordPayment:false});
  assert.doesNotMatch(view, /\/payment\?/);
  assert.match(view, /ros-invoice-reminder/);
});
