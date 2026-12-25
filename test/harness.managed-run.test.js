import assert from 'node:assert/strict';
import test from 'node:test';
import { bindJobReceipt, normalizeOperations, nextStep, verifyReceipt, runStep } from '../src/harness/managed-run.js';

const task = { title: 'Follow up', operation: 'crm/tasks.create', due_date: '2027-01-08', contact_id: 71 };
const job = { title: 'Open job', operation: 'crm/contacts.new-job', contact_id: 71, address: '41 Main St' };
const good = { id: 33, title: task.title, contact_id: 71, due_on: task.due_date };

test('linked estimates require the immediate matching verified job receipt and never mutate the submitted plan',()=>{
  const estimate={operation:'crm/payments.create-document',contact_id:71,title:'Patch',field_job_id:'previous_job',template_id:2,template_revision:1};
  const plan=normalizeOperations([job,estimate],['crm']);
  const evidence={resource_id:18,operation:job.operation,verified:true};
  assert.equal(bindJobReceipt(plan,[{status:'done',evidence}],1).field_job_id,18);
  assert.equal(plan[1].field_job_id,'previous_job');
  for(const item of [{status:'pending',evidence},{status:'done',evidence:{...evidence,verified:false}},
    {status:'done',evidence:{...evidence,operation:task.operation}},{status:'done',evidence:{...evidence,resource_id:0}}]) {
    assert.throws(()=>bindJobReceipt(plan,[item],1),{code:'missing_receipt'});
  }
  assert.throws(()=>normalizeOperations([job,{...estimate,contact_id:72}],['crm']),{code:'invalid_plan'});
});

test('strict operations reject unknown actions, extra parameters, mixed plans, invalid dates and scope expansion', () => {
  assert.equal(normalizeOperations([task, job], ['crm']).length, 2);
  for (const t of [{ ...task, operation: 'crm/send' }, { ...task, project: 2 }, { ...task, due_date: '2026-02-31' }, { ...task, contact_id: -4 }, { ...task, title: '' }]) {
    assert.throws(() => normalizeOperations([t], ['crm']));
  }
  assert.throws(() => normalizeOperations([task, {title: 'check'}], ['crm']));
  assert.throws(() => normalizeOperations([task], ['harness']));
  assert.equal(normalizeOperations([{title:'check'}], []), null);
});

test('restart skips only verified steps, never repeats a dispatched write or proceeds past it', () => {
  const items = [{status: 'done', evidence: {verified:true}}, {status:'pending'}];
  assert.equal(nextStep(items), 1);
  items[0].status = 'in_progress';
  assert.equal(nextStep(items), 0);
  items[0].status = 'done';
  items[0].evidence = {};
  assert.throws(() => nextStep(items));
});

test('business state verification rejects wrong contact, date, content, ID and missing rows', () => {
  assert.equal(verifyReceipt(task, 33, good).resource_id, 33);
  for (const row of [null, {...good, id:4}, {...good, contact_id:8}, {...good, due_on:null}, {...good, title:'changed'}]) assert.throws(() => verifyReceipt(task, 33, row));
  assert.equal(verifyReceipt(job, 4, {id:4,contact_id:71,address:job.address}).verified, true);
  assert.throws(() => verifyReceipt(job, 4, {id:4, contact_id:71,address:'different'}));
});

test('step checks cancellation after claim and before dispatch, records result before verification', async () => {
  const events = [];
  const io = {
    guard: async () => events.push('guard'),
    claim: async () => { events.push('claim'); return true; },
    dispatch: async () => { events.push('dispatch'); return {status:200,body:{result:{id:33}}}; },
    save: async () => events.push('save'),
    read: async () => { events.push('verify'); return good; },
  };
  assert.equal((await runStep(task, {status:'pending'}, io)).verified, true);
  assert.deepEqual(events, ['guard','claim','guard','dispatch','save','verify']);
  events.length = 0;
  await assert.rejects(runStep(task, {status:'pending'}, {...io,claim:async()=>false}));
  assert.ok(!events.includes('dispatch'));
  await assert.rejects(runStep(task, {status:'pending'}, {...io,guard:async()=>{if(events.includes('claim')) throw Error('cancelled');}}));
  assert.ok(!events.includes('dispatch'));
});

test('an unknown outcome blocks retries, a persisted resource resumes verification and pending approval never becomes done', async () => {
  const io = { guard:async()=>{}, read:async()=>good, dispatch:async()=>assert.fail('must not dispatch') };
  await assert.rejects(runStep(task, {status:'in_progress'}, io), {code:'outcome_uncertain'});
  assert.equal((await runStep(task, {status:'in_progress',evidence:{resource_id:33}}, io)).verified, true);
  const pending = { status:'in_progress',evidence:{approval_id:19} };
  assert.deepEqual(await runStep(task, pending, {...io,approval:async()=>({status:'pending'})}), {approval_id:19});
  await assert.rejects(runStep(task,pending,{...io,approval:async()=>({status:'expired'})}));
  assert.equal((await runStep(task,pending,{...io,approval:async()=>({status:'executed',result:{result:{id:33}}})})).verified, true);
});
