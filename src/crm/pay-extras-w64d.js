// GHL parity lane A (2026-11-13): three small additions to estimates and invoices, each behind its own flag in config.crm (default off).
//   D-A1-148 optional items (estimateOptionalItems): staff mark a line of a DRAFT estimate optional; the customer ticks the optional lines
//            they want on the estimate's own page (/d/<token>, while it is sent) and the total follows. A line left out is not counted
//            (payments.js excludedLine), not printed and not copied to the invoice. Accepting stays the existing Accept button.
//   GHL-170  service fee (invoiceServiceFee): the owner sets one fee rule (label, percent and/or fixed amount; every part starts empty).
//            "Add service fee" puts one fee line on a draft invoice or estimate, worked out from the other lines; pressing it again
//            replaces that line. Nothing is charged here: the fee is a line on the document like any other.
//   D-A1-147 redirect after paying (payRedirect): the owner's own page the customer is sent to when they come back from paying an invoice.
// No message is sent, no outside service is called, nothing is deleted except the fee line this module made. Every query names the
// workspace and the project.
import { one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { centsOf, roundDiv, recompute, ownedDoc, excludedLine, money } from './payments.js';
import { validRedirectUrl } from './contract-w63.js';

const yes = (v) => ['1', 'true', 'on', 'yes', true, 1].includes(v);
const off = () => fail(404, 'Not found');

// ---------- pure ----------
// A percent like 3 or 2.9 (two decimals at most) as basis points, 0 to 30%. Blank = no percent part.
export function feePercentOf(v) {
  if (v == null || String(v).trim() === '') return null;
  const s = String(v).trim().replace(/%$/, '');
  if (!/^\d+(\.\d{1,2})?$/.test(s)) fail(400, 'The fee percent is a number like 3 or 2.9');
  const bp = Math.round(Number(s) * 100);
  if (bp > 3000) fail(400, 'A fee above 30% is not accepted');
  return bp;
}
// The rule from a form. Every part may be blank; all blank clears the rule. A rule with a label but no amount is refused.
export function feeRuleOf(input = {}) {
  const label = str(input.fee_label, { max: 80, label: 'Fee name' });
  const pct = feePercentOf(input.fee_percent);
  const fixed = input.fee_fixed == null || String(input.fee_fixed).trim() === '' ? null : centsOf(input.fee_fixed, 'Fixed fee');
  if (pct == null && fixed == null) {
    if (label) fail(400, 'Type a percent, a fixed amount, or both');
    return { fee_label: null, fee_percent_bp: null, fee_fixed_cents: null };
  }
  if (!pct && !fixed) fail(400, 'A fee of zero is not a fee. Leave both boxes empty to have no fee.');
  return { fee_label: label || null, fee_percent_bp: pct, fee_fixed_cents: fixed == null ? null : fixed.toString() };
}
export const hasFeeRule = (r) => !!r && (Number(r.fee_percent_bp || 0) > 0 || Number(r.fee_fixed_cents || 0) > 0);
// The fee on a base amount in cents (BigInt): the percent of the base, rounded half up, plus the fixed part.
export function feeCents(base, rule) {
  const b = BigInt(base); const bp = BigInt(Number(rule?.fee_percent_bp || 0)); const fixed = BigInt(rule?.fee_fixed_cents || 0);
  return (bp > 0n && b > 0n ? roundDiv(b * bp, 10000n) : 0n) + fixed;
}
export function feeText(rule) {
  if (!hasFeeRule(rule)) return '';
  const parts = [];
  if (Number(rule.fee_percent_bp)) parts.push(`${(Number(rule.fee_percent_bp) / 100).toFixed(2).replace(/\.?0+$/, '')}%`);
  if (Number(rule.fee_fixed_cents)) parts.push(money(rule.fee_fixed_cents));
  return parts.join(' + ');
}
// The chosen optional line ids from a form: option_<id>=1 boxes, or a list in `options`.
export function chosenIds(input = {}) {
  const ids = new Set();
  const list = Array.isArray(input.options) ? input.options : input.options != null && input.options !== '' ? String(input.options).split(',') : [];
  for (const v of list) { const n = Number(v); if (Number.isSafeInteger(n) && n > 0) ids.add(n); }
  for (const [k, v] of Object.entries(input)) { const m = /^option_(\d{1,15})$/.exec(k); if (m && yes(v)) ids.add(Number(m[1])); }
  return ids;
}

// ---------- settings (owner/admin; the page checks) ----------
async function payRow(scope) {
  return one('SELECT pay_redirect_url, fee_label, fee_percent_bp, fee_fixed_cents FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
}
export async function laneSettings(scope) {
  const r = await payRow(scope);
  return { pay_redirect_url: r?.pay_redirect_url || '', fee_label: r?.fee_label || '', fee_percent_bp: r?.fee_percent_bp ?? null, fee_fixed_cents: r?.fee_fixed_cents ?? null };
}
export async function saveFeeRule(scope, input) {
  if (!config.crm.invoiceServiceFee) off();
  const r = feeRuleOf(input);
  await tx(async (db) => {
    await db.run(`INSERT INTO crm_payment_settings (project_id, workspace_id, fee_label, fee_percent_bp, fee_fixed_cents) VALUES (?,?,?,?,?)
      ON DUPLICATE KEY UPDATE fee_label=VALUES(fee_label), fee_percent_bp=VALUES(fee_percent_bp), fee_fixed_cents=VALUES(fee_fixed_cents), updated_at=CURRENT_TIMESTAMP(3)`,
    [scope.projectId, scope.workspaceId, r.fee_label, r.fee_percent_bp, r.fee_fixed_cents]);
    await activity(db, scope, 'payments.fee_rule', null, hasFeeRule(r) ? `${r.fee_label || 'Service fee'}: ${feeText(r)}` : 'service fee cleared');
  });
  return { saved: true, fee: hasFeeRule(r) ? feeText(r) : '' };
}
export async function savePayRedirect(scope, input) {
  if (!config.crm.payRedirect) off();
  const url = validRedirectUrl(input.pay_redirect_url);
  await tx(async (db) => {
    await db.run(`INSERT INTO crm_payment_settings (project_id, workspace_id, pay_redirect_url) VALUES (?,?,?)
      ON DUPLICATE KEY UPDATE pay_redirect_url=VALUES(pay_redirect_url), updated_at=CURRENT_TIMESTAMP(3)`, [scope.projectId, scope.workspaceId, url || null]);
    await activity(db, scope, 'payments.pay_redirect', null, url ? `after paying: ${url.slice(0, 200)}` : 'after paying: the invoice page');
  });
  return { saved: true, pay_redirect_url: url };
}
// Where a customer coming back from paying this invoice goes. '' = stay on the invoice page (flag off, no address, or not an invoice).
export async function payRedirectFor(doc) {
  if (!config.crm.payRedirect || !doc || doc.kind !== 'invoice') return '';
  const r = await payRow({ workspaceId: doc.workspace_id, projectId: doc.project_id });
  return r?.pay_redirect_url || '';
}

// ---------- service fee (GHL-170) ----------
export async function applyServiceFee(scope, input) {
  if (!config.crm.invoiceServiceFee) off();
  const rule = await payRow(scope);
  if (!hasFeeRule(rule)) fail(400, 'Set a service fee on the Settings tab first. No fee is filled in for you.');
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (!['invoice', 'estimate'].includes(d.kind)) fail(400, 'A service fee goes on an invoice or an estimate');
    if (d.status !== 'draft') fail(409, 'Only drafts can be edited');
    if (d.adjusted_subtotal_cents != null) fail(409, 'This document has an adjusted subtotal, so a fee line would be printed but not charged. Clear the adjusted subtotal first.');
    const lines = await db.all('SELECT * FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND project_id=? ORDER BY position, id', [d.id, scope.workspaceId, scope.projectId]);
    // A percent fee is a fixed amount on its line, so it cannot follow the customer's ticks: refuse the mix rather than charge a stale fee.
    if (d.kind === 'estimate' && Number(rule.fee_percent_bp || 0) > 0 && lines.some((l) => Number(l.is_optional))) fail(409, 'A percent fee cannot go on an estimate with optional items, because the customer can change the total. Use a fixed fee or remove the optional items.');
    const base = lines.filter((l) => !Number(l.is_fee) && !Number(l.is_tip) && !excludedLine(l))
      .reduce((s, l) => s + (l.sub_total_cents != null ? BigInt(l.sub_total_cents) : roundDiv(BigInt(l.quantity_milli) * BigInt(l.unit_price_cents), 1000n)), 0n);
    const fee = feeCents(base, rule);
    if (fee <= 0n) fail(400, 'Add the other lines first: the fee is worked out from them');
    await db.run('DELETE FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND project_id=? AND is_fee=1', [d.id, scope.workspaceId, scope.projectId]);
    const pos = lines.reduce((m, l) => Math.max(m, Number(l.position) || 0), 0) + 1;
    const label = String(rule.fee_label || 'Service fee').slice(0, 80);
    await db.run('INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, description, unit, quantity_milli, unit_price_cents, taxable, line_total_cents, is_fee) VALUES (?,?,?,?,?,?,?,?,0,?,1)',
      [scope.workspaceId, scope.projectId, d.id, pos, `${label} (${feeText(rule)})`.slice(0, 500), 'each', '1000', fee.toString(), fee.toString()]);
    const t = await recompute(db, d);
    await activity(db, scope, `${d.kind}.service_fee`, d.id, `${label} ${money(fee)} on ${money(base)}`);
    return { id: Number(d.id), fee_cents: Number(fee), total_cents: Number(t.total) };
  });
}
export async function removeServiceFee(scope, input) {
  if (!config.crm.invoiceServiceFee) off();
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (d.status !== 'draft') fail(409, 'Only drafts can be edited');
    const r = await db.run('DELETE FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND project_id=? AND is_fee=1', [d.id, scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'This document has no service fee line');
    const t = await recompute(db, d);
    await activity(db, scope, `${d.kind}.service_fee`, d.id, 'service fee removed');
    return { id: Number(d.id), total_cents: Number(t.total) };
  });
}

// ---------- optional items (D-A1-148) ----------
// Staff, on a draft estimate: optional=1 makes the line optional; selected=1 makes it start ticked (counted) until the customer chooses.
export async function setLineOptional(scope, input) {
  if (!config.crm.estimateOptionalItems) off();
  const optional = yes(input.optional); const selected = optional && yes(input.selected);
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'estimate') fail(400, 'Optional items are for estimates');
    if (d.status !== 'draft') fail(409, 'Only drafts can be edited');
    const l = await db.get('SELECT id, description, is_fee FROM crm_document_lines WHERE id=? AND document_id=? AND workspace_id=? AND project_id=?', [idOf(input.line_id, 'Line'), d.id, scope.workspaceId, scope.projectId]);
    if (!l) fail(404, 'Line not found');
    if (optional && Number(l.is_fee)) fail(400, 'The service fee line cannot be optional');
    if (optional && await db.get("SELECT id FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND project_id=? AND is_fee=1 AND description REGEXP '[0-9]%'", [d.id, scope.workspaceId, scope.projectId])) fail(409, 'This estimate has a percent service fee, which would go stale when the customer changes the total. Remove the fee line first.');
    await db.run('UPDATE crm_document_lines SET is_optional=?, optional_selected=? WHERE id=? AND document_id=? AND workspace_id=?', [optional ? 1 : 0, selected ? 1 : 0, l.id, d.id, scope.workspaceId]);
    const t = await recompute(db, d);
    await activity(db, scope, 'estimate.line_optional', d.id, `${String(l.description).slice(0, 80)}: ${optional ? (selected ? 'optional, included to start' : 'optional, left out to start') : 'required'}`);
    return { id: Number(d.id), line_id: Number(l.id), optional, selected, total_cents: Number(t.total) };
  });
}
// The customer, from the estimate's own link: the optional lines they want. Only while the estimate is sent (not yet answered).
export async function chooseOptions(doc, input) {
  if (!config.crm.estimateOptionalItems) off();
  if (!doc) fail(404, 'Document unavailable');
  const scope = { workspaceId: doc.workspace_id, projectId: doc.project_id, userId: null };
  const want = chosenIds(input);
  return tx(async (db) => {
    const d = await ownedDoc(db, scope, doc.id, true);
    if (d.kind !== 'estimate') fail(400, 'Only an estimate has optional items');
    if (d.status !== 'sent') fail(409, `This estimate is ${d.status}; its items can no longer change`);
    const opts = await db.all('SELECT id FROM crm_document_lines WHERE document_id=? AND workspace_id=? AND project_id=? AND is_optional=1', [d.id, scope.workspaceId, scope.projectId]);
    if (!opts.length) fail(400, 'This estimate has no optional items');
    let n = 0;
    for (const o of opts) { const on = want.has(Number(o.id)); if (on) n += 1; await db.run('UPDATE crm_document_lines SET optional_selected=? WHERE id=? AND document_id=? AND workspace_id=?', [on ? 1 : 0, o.id, d.id, scope.workspaceId]); }
    const t = await recompute(db, d);
    await activity(db, scope, 'estimate.options_chosen', d.id, `${d.number || `#${d.id}`}: customer chose ${n} of ${opts.length} optional item(s), total ${money(t.total)}`);
    return { id: Number(d.id), chosen: n, of: opts.length, total_cents: Number(t.total) };
  });
}
