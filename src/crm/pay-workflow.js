// Workflow hooks for payments (GHL parity wave 2, lane 17). src/crm/workflows.js reads three things from here and calls one function:
//   PAY_TRIGGER_FILTERS  which payload fields each new trigger can be narrowed by
//   PAY_STEP_FIELDS      the fields of the three new payment steps
//   runPayStep()         what each step does
// The triggers themselves are emitted where the thing happens (order, refund, subscription and coupon changes: src/crm/pay-orders.js,
// online-pay.js, pay-subscriptions.js, catalog.js; documents and contracts: crm/contracts.js, field/doc-signing.js).
//
// Steps
//   stripe_one_time_charge       makes an invoice for the amount and charges the contact's default saved card with no one present.
//                                Blocked (and says why) unless online payments are on. The charge runs after the step commits, as a job
//                                (crm_pay_charge) keyed by workflow run and step, so a retried step never charges twice.
//   send_recurring_invoice       makes the next invoice of a recurring invoice schedule now (src/crm/recurring-invoices.js). The invoice is
//                                a draft or issued as the schedule says; add a Send Invoice step to email it (only while Outbound email is on).
//   send_documents_and_contracts drafts a contract from a template for the contact. With a Send by choice (email or sms; W6.3) it then sends the
//                                contact their own signing link through the same gates every message uses (Outbound email, texting, opt-outs): a gate that is
//                                closed leaves the contract drafted and the step logged blocked with the reason. With no choice nothing is sent.
import { q, one } from '../db.js';
import { enqueue, registerJob } from '../jobs.js';
import { createDocument, addLine, finalize } from './payments.js';
import { dollarsText } from './order-math.js';
import { resolveStatus, chargeSavedCard, MIN_ONLINE_CENTS, MAX_ONLINE_CENTS } from './online-pay.js';
import { uuidFrom } from './processor/index.js';

export const CHARGE_JOB = 'crm_pay_charge';
export const PAY_TRIGGER_FILTERS = {
  order_form_submission: ['link_id'], order_submitted: ['link_id'], order_fulfilled: [], refund: [],
  subscription: ['event', 'status'], coupon_code_applied: ['code'], coupon_redemption_limit_reached: ['code'], coupon_code_redeemed: ['code'], coupon_code_expired: ['code'],
  abandoned_checkout: [], product_review_submitted: ['rating'], documents_contracts: ['status', 'document_type'],
};
export const PAY_STEP_FIELDS = {
  stripe_one_time_charge: [['amount_cents', 'Amount in cents (whole number)', 'number'], ['description', 'What it is for (on the invoice)', 'text']],
  send_recurring_invoice: [['schedule_id', 'Recurring invoice schedule (its number on the Recurring tab)', 'number']],
  send_documents_and_contracts: [['template_id', 'Contract template (its number)', 'number'], ['title', 'Title (empty = the template name)', 'text'], ['channel', 'Send the signing link by: email or sms (empty = only draft it)', 'text']],
};
export const PAY_STEPS = new Set(Object.keys(PAY_STEP_FIELDS));

export async function runPayStep(db, scope, run, step, cfg, contact, { dry, next }) {
  const ok = (detail) => ({ outcome: 'ok', detail, next });
  if (step.type === 'stripe_one_time_charge') {
    const amount = Number(cfg.amount_cents);
    if (!Number.isInteger(amount) || amount < MIN_ONLINE_CENTS || BigInt(amount) > MAX_ONLINE_CENTS) return { outcome: 'failed', detail: `Amount must be whole cents from ${MIN_ONLINE_CENTS} up`, next: '' };
    const st = await resolveStatus({ workspaceId: run.workspace_id, projectId: run.project_id }, { channel: 'invoice' });
    if (!st.ready) return { outcome: 'blocked', detail: `Stripe One-Time Charge: not charged. ${st.reason}`, next };
    const card = await db.get('SELECT id FROM crm_pay_methods WHERE workspace_id=? AND project_id=? AND contact_id=? AND removed_at IS NULL LIMIT 1', [run.workspace_id, run.project_id, contact.id]);
    if (!card) return { outcome: 'skipped', detail: 'The contact has no saved card, so nothing was charged', next };
    if (dry) return ok(`Would charge ${dollarsText(amount)} to the saved card`);
    const key = `charge:${run.id}:${run.seq}`;
    db.after(() => enqueue(CHARGE_JOB, { key, workspaceId: run.workspace_id, projectId: run.project_id, contactId: contact.id, amountCents: amount, description: String(cfg.description || 'One-time charge').slice(0, 200), runId: run.id, seq: run.seq }, { workspaceId: run.workspace_id, dedupe: true }));
    return ok(`Charge of ${dollarsText(amount)} queued; the result is recorded on the invoice and in Activity`);
  }
  if (step.type === 'send_recurring_invoice') {
    const id = Number(cfg.schedule_id);
    if (!Number.isInteger(id) || id <= 0) return { outcome: 'failed', detail: 'Choose a recurring invoice schedule', next: '' };
    const s = await db.get("SELECT id, name, contact_id, status FROM crm_invoice_schedules WHERE id=? AND workspace_id=? AND project_id=?", [id, run.workspace_id, run.project_id]);
    if (!s) return { outcome: 'failed', detail: `Schedule ${id} was not found`, next: '' };
    if (s.status !== 'active') return { outcome: 'skipped', detail: `Schedule "${s.name}" is ${s.status}`, next };
    if (String(s.contact_id) !== String(contact.id)) return { outcome: 'skipped', detail: `Schedule "${s.name}" belongs to another customer`, next };
    if (dry) return ok(`Would make the next invoice of "${s.name}" now`);
    const { runScheduleNow } = await import('./recurring-invoices.js');
    const r = await runScheduleNow({ workspaceId: run.workspace_id, projectId: run.project_id, userId: null }, { schedule_id: id });
    return ok(r.made.length ? `Invoice made from "${s.name}" (${r.issued.length ? 'issued' : 'draft'})` : `"${s.name}" had nothing more to make`);
  }
  if (step.type === 'send_documents_and_contracts') {
    const tid = Number(cfg.template_id);
    if (!Number.isInteger(tid) || tid <= 0) return { outcome: 'failed', detail: 'Choose a contract template', next: '' };
    const t = await db.get('SELECT id, name FROM crm_contract_templates WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [tid, run.workspace_id, run.project_id]);
    if (!t) return { outcome: 'failed', detail: `Contract template ${tid} was not found`, next: '' };
    const by = String(cfg.channel || '').trim().toLowerCase();
    if (by && !['email', 'sms'].includes(by)) return { outcome: 'failed', detail: 'Send by email or sms, or leave it empty to only draft the contract', next: '' };
    if (dry) return ok(`Would draft "${t.name}" for the contact${by ? ` and send the signing link by ${by === 'sms' ? 'text' : 'email'}` : '; nothing is sent'}`);
    const { makeContract } = await import('./contracts.js');
    const actor = { workspaceId: run.workspace_id, projectId: run.project_id, userId: null };
    const c = await makeContract(actor, { template_id: t.id, contact_id: contact.id, title: cfg.title || '' });
    if (!by) return ok(`Contract ${c.id} drafted from "${t.name}". Nothing was sent: contracts are signed in person or by a signing link a person shares`);
    try {
      const r = await (await import('./contract-w63.js')).deliver(actor, { contract_id: c.id, channel: by });
      return ok(`Contract ${c.id} drafted from "${t.name}" and sent by ${by === 'sms' ? 'text' : 'email'} to ${r.to}; the link works until ${r.expires_on}`);
    } catch (e) {
      if (!e.crm) throw e;
      return { outcome: 'blocked', detail: `Contract ${c.id} drafted from "${t.name}". Not sent: ${e.message}`, next };
    }
  }
  return { outcome: 'failed', detail: `No executor for ${step.type}`, next: '' };
}

// The queued charge: invoice first (so Books has it), then the saved-card charge. Both are repeatable: the invoice is found again by its
// marker title, the charge by its key.
registerJob(CHARGE_JOB, async (job) => {
  const p = job.payload || {};
  const scope = { workspaceId: p.workspaceId, projectId: p.projectId, userId: null };
  const marker = `Workflow charge r${p.runId}s${p.seq}`;
  let doc = await one("SELECT id, status FROM crm_documents WHERE workspace_id=? AND project_id=? AND kind='invoice' AND contact_id=? AND title=? AND status<>'void' LIMIT 1", [scope.workspaceId, scope.projectId, p.contactId, marker]);
  if (!doc) {
    const d = await createDocument(scope, { kind: 'invoice', contact_id: p.contactId, title: marker, tax_rate: '0' });
    await addLine(scope, { document_id: d.id, description: p.description || 'One-time charge', quantity: '1', unit_price: dollarsText(p.amountCents), taxable: '0' });
    await finalize(scope, { document_id: d.id });
    doc = { id: d.id, status: 'issued' };
  }
  const r = await chargeSavedCard(scope, { documentId: doc.id, requestKey: uuidFrom(`wf:${p.runId}:${p.seq}`), source: 'workflow' });
  if (!r.charged) { // the invoice stays issued and unpaid; Activity says why, and a person can send it or try again
    await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,NULL,'workflow.charge_failed',?,?)", [scope.workspaceId, scope.projectId, doc.id, String(r.reason || 'The charge did not go through').slice(0, 500)]);
  }
  return { done: true, result: { charged: !!r.charged } };
});
