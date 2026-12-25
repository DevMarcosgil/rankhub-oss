import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOperations, verifyReceipt } from '../src/harness/managed-run.js';

const draft = {operation:'crm/payments.create-document',title:'Roof repairs',contact_id:3,field_job_id:4,template_id:5,template_revision:2};
const saved = {id:8,kind:'estimate',status:'draft',title:draft.title,contact_id:3,field_job_id:4,template_id:5,
  revision_at_read:2,subtotal_cents:'25000',total_cents:'26500',tax_cents:'1500',discount_cents:0,line_sum:'25000',line_count:2};
test('estimates use an existing versioned template, never a model price or invoice',()=>{
  assert.deepEqual(normalizeOperations([draft],['crm']),[draft]);
  for(const change of [{kind:'invoice'},{unit_price:100},{template_revision:0},{field_job_id:null}])
    assert.throws(()=>normalizeOperations([{...draft,...change}],['crm']));
  assert.equal(verifyReceipt(draft,8,saved).verified,true);
  for(const change of [{kind:'invoice'},{status:'sent'},{field_job_id:6},{revision_at_read:3},{line_sum:'23000'},{line_count:0},{total_cents:'26501'}])
    assert.throws(()=>verifyReceipt(draft,8,{...saved,...change}));
});
test('invoice follow-up draft needs an open balance tied to its conversation',()=>{
  const step={operation:'crm/conversations.draft',title:'Reminder',invoice_id:17,conversation_id:9,body:'Could you check the invoice?'};
  assert.deepEqual(normalizeOperations([step],['crm']),[step]);
  const row={id:4,conversation_id:9,body:step.body,direction:'outbound',status:'draft'};
  assert.throws(()=>verifyReceipt(step,4,row));
  assert.ok(verifyReceipt(step,4,{...row,overdue_invoice_id:17}).verified);
});
