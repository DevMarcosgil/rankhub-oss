// Only typed operations with a server-owned readback verifier may run unattended.
// The caller never supplies a dispatch envelope, a verification query or an approval marker.
const fail = (code, message = code) => { throw Object.assign(new Error(message), { code }); };
const positive = n => Number.isSafeInteger(n) && n > 0;
const text = (s, max) => typeof s === 'string' && s.trim() && s === s.trim() && s.length <= max;
const specs = {
  'crm/tasks.create': ['contact_id', 'due_date'],
  'crm/contacts.new-job': ['contact_id', 'address'],
  'crm/conversations.draft': ['conversation_id', 'body', 'invoice_id'],
  'crm/payments.create-document': ['contact_id','field_job_id','template_id','template_revision'],
  'harness/sop-get': ['slug', 'version'],
};

export function normalizeOperations(tasks, families) {
  if (!Array.isArray(tasks) || !tasks.some(t => t?.operation != null)) return null;
  if (!Array.isArray(families) || tasks.length > 30) fail('invalid_plan', 'Provide tool_families and at most 30 operations');
  return tasks.map((step, index) => {
    const op = step?.operation;
    const fields = typeof op === 'string' && Object.hasOwn(specs, op) && specs[op];
    const bad = () => fail('invalid_plan', 'Unsupported or invalid operation at step ' + (index + 1));
    if (!fields || !families.includes(op.split('/')[0]) || !text(step.title, 160)) bad();
    const allowed = new Set(['operation', 'title', 'definition_of_done', ...fields]);
    if (Object.keys(step).some(k => !allowed.has(k))) bad();
    if (step.definition_of_done != null && !text(step.definition_of_done, 2000)) bad();
    if (fields.includes('contact_id') && !positive(step.contact_id)) bad();
    if (op === 'crm/payments.create-document') {
      const previous=tasks[index-1];
      if (!positive(step.template_id) || !positive(step.template_revision)) bad();
      if (step.field_job_id==='previous_job') {
        if (previous?.operation!=='crm/contacts.new-job' || previous.contact_id!==step.contact_id) bad();
      } else if (!positive(step.field_job_id)) bad();
    }
    if (op === 'crm/conversations.draft' && step.invoice_id !== undefined && !positive(step.invoice_id)) bad();
    if (op === 'crm/contacts.new-job' && !text(step.address, 255)) bad();
    if (op === 'crm/tasks.create' && step.due_date !== undefined) {
      const d = step.due_date;
      if (!text(d, 10) || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0,10) !== d) bad();
    }
    if (op === 'crm/conversations.draft' && (!positive(step.conversation_id) || !text(step.body, 10000) || step.body.includes('{{'))) bad();
    if (op === 'harness/sop-get' && (!text(step.slug, 100) || !/^[a-z0-9-]+$/.test(step.slug) || !positive(step.version))) bad();
    return { ...step };
  });
}

// The only supported dependency is the verified job immediately before an
// estimate. Never search by name, use the newest job, or resolve caller text.
export function bindJobReceipt(plan,items,index) {
  const step=plan[index];
  if(step?.field_job_id!=='previous_job') return step;
  const prior=items[index-1], job=plan[index-1];
  const receipt=prior?.evidence;
  if(step.operation!=='crm/payments.create-document' || job?.operation!=='crm/contacts.new-job' ||
      job.contact_id!==step.contact_id || prior?.status!=='done' || receipt?.verified!==true ||
      receipt.operation!==job.operation || !positive(receipt.resource_id)) fail('missing_receipt');
  return {...step,field_job_id:receipt.resource_id};
}

export function nextStep(items) {
  if (!items.length) fail('empty_plan');
  for (const [index, item] of items.entries()) {
    if (item.status !== 'done') return index;
    if (item.evidence?.verified !== true) fail('missing_receipt');
  }
  return items.length;
}

export function verifyReceipt(step, id, row) {
  const mismatch = () => fail('verification_failed');
  if (!positive(id) || Number(row?.id) !== id) mismatch();
  if (step.contact_id && Number(row.contact_id) !== step.contact_id) mismatch();
  switch (step.operation) {
    case 'crm/tasks.create':
      if (row.title !== step.title || row.due_on !== (step.due_date ?? null)) mismatch();
      break;
    case 'crm/contacts.new-job':
      if (row.address !== step.address) mismatch();
      break;
    case 'crm/payments.create-document': {
      if (row.status !== 'draft' || row.kind !== 'estimate' || row.title !== step.title ||
          Number(row.field_job_id) !== step.field_job_id || Number(row.template_id) !== step.template_id ||
          Number(row.revision_at_read) !== step.template_revision || !(Number(row.line_count) > 0) ||
          row.line_sum == null || BigInt(row.line_sum) !== BigInt(row.subtotal_cents) ||
          BigInt(row.subtotal_cents) - BigInt(row.discount_cents) + BigInt(row.tax_cents) + BigInt(row.roofr_fee_cents ?? 0) !== BigInt(row.total_cents)) mismatch();
      break;
    }
    case 'crm/conversations.draft':
      if (step.invoice_id && Number(row.overdue_invoice_id) !== step.invoice_id) mismatch();
      if (Number(row.conversation_id) !== step.conversation_id || row.status !== 'draft' ||
          row.direction !== 'outbound' || !(row.body === step.body || row.body?.startsWith(step.body + '\n'))) mismatch();
      break;
    case 'harness/sop-get':
      if (row.slug !== step.slug || Number(row.version) !== step.version || row.status !== 'current') mismatch();
      break;
    default: mismatch();
  }
  return { verified:true, operation: step.operation, resource_id:id, checked_at:new Date().toISOString() };
}

// Persist the receipt before reading back. A crash between claim and receipt is
// ambiguous. Refuse to replay a write even when the queue lease has been lost.
export async function runStep(step, item, io) {
  await io.guard();
  let receipt = item.evidence || {};
  if (item.status === 'pending') {
    if (!await io.claim()) fail('claim_lost');
    await io.guard();
    const out = await io.dispatch();
    if (out.status === 202 && positive(Number(out.body?.approval_id))) {
      receipt = { approval_id:Number(out.body.approval_id) };
      await io.save(receipt);
      return receipt;
    }
    if (out.status !== 200 || out.body?.error) fail('dispatch_failed');
    const id = Number(out.body?.result?.id);
    if (!positive(id)) fail('outcome_uncertain');
    receipt = { resource_id:id };
    await io.save(receipt);
  } else if (item.status !== 'in_progress') fail('blocked_step');
  if (receipt.approval_id) {
    const a = await io.approval(receipt.approval_id);
    if (a?.status === 'pending' || a?.status === 'executing') return receipt;
    if (a?.status !== 'executed') fail('approval_not_executed');
    receipt = { ...receipt, resource_id:Number(a.result?.result?.id) };
  }
  if (!positive(receipt.resource_id)) fail('outcome_uncertain');
  return { ...receipt, ...verifyReceipt(step, receipt.resource_id, await io.read(receipt.resource_id)) };
}
