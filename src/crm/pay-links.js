// Payment links, order forms and text to pay (GHL parity wave 2, lane 17; migration 313).
//   link        one page that sells one or more products (a payment link)
//   one_step    an order form: contact, delivery and payment details on one page
//   two_step    an order form: contact details first, then a review page and payment
//   text to pay a link made for ONE customer and ONE invoice, and a message (a draft while sending is off) that carries it
//   subscription link: a link whose only line is a recurring price; the customer enters a card and the processor bills every period
// The address of a link is a random token shown once; only its SHA-256 is stored (src/util/token-hash.js). Prices on the page
// are copied from the catalog when the link is saved, and the server prices the order again at checkout from those copies, so
// a browser can never name an amount. Nothing is charged unless online payments are on (src/crm/online-pay.js resolveStatus).
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { hashToken, tokenHint, newHexToken } from '../util/token-hash.js';
import { createDocument, addLine, finalize, money, centsOf, readDocument } from './payments.js';
import { dollarsText } from './order-math.js';
import { resolveStatus, startInvoicePayment, MIN_ONLINE_CENTS } from './online-pay.js';
import { placeOrder, loadStore, getOptions, quote } from './pay-orders.js';
import { startSubscriptionCheckout } from './pay-subscriptions.js';
import { queueMoneyMessage } from './pay-messages.js';
import { customerMessage } from './pay-prefs.js';
import { businessDay } from '../field/store.js';

const STYLES = ['link', 'one_step', 'two_step'];
const flag = (v) => (['1', 'true', 'on', 'yes', true, 1].includes(v) ? 1 : 0);
const asArray = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const day = (v) => (v == null || v === '' ? null : String(v instanceof Date ? v.toISOString() : v).slice(0, 10));
// The link's address is the credential and names its own project, so this one lookup cannot be scoped by the request.
const LINK_LOOKUP = 'SELECT * FROM crm_pay_links WHERE token_hash=?';
export const TOKEN = /^[a-f0-9]{32}$/;
export const linkPath = (token) => `/pay/${token}`;

function rawLines(input) {
  if (Array.isArray(input.lines)) return input.lines;
  const prod = asArray(input.line_product); const price = asArray(input.line_price); const qty = asArray(input.line_qty); const allow = asArray(input.line_allow_qty);
  return prod.map((p, i) => ({ product_id: p, price_id: price[i], quantity: qty[i], allow_quantity: allow[i] })).filter((l) => l.product_id);
}
async function resolveLines(db, scope, raws) {
  if (!raws.length) fail(400, 'Add at least one product to sell');
  if (raws.length > 10) fail(400, 'Use up to 10 products on one link');
  const out = [];
  for (const [i, r] of raws.entries()) {
    const p = await db.get('SELECT * FROM crm_products WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [idOf(r.product_id, 'Product'), scope.workspaceId, scope.projectId]);
    if (!p) fail(404, 'A product was not found');
    let amount = BigInt(p.price_cents); let label = p.name; let priceId = null; let unit = null; let count = 1;
    if (r.price_id) {
      const cp = await db.get('SELECT * FROM crm_prices WHERE id=? AND workspace_id=? AND project_id=? AND product_id=? AND archived_at IS NULL', [idOf(r.price_id, 'Price'), scope.workspaceId, scope.projectId, p.id]);
      if (!cp) fail(404, 'A price was not found');
      amount = BigInt(cp.amount_cents); priceId = cp.id; if (cp.label) label = `${p.name} - ${cp.label}`;
      if (cp.kind === 'recurring') { unit = cp.interval_unit; count = Number(cp.interval_count) || 1; }
    }
    if (amount < BigInt(MIN_ONLINE_CENTS)) fail(400, `${p.name} costs less than the smallest online payment (${money(MIN_ONLINE_CENTS)})`);
    const qty = Number(r.quantity ?? 1);
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) fail(400, 'Quantity is a whole number from 1 to 999');
    out.push({ position: i, product_id: p.id, price_id: priceId, description: label.slice(0, 500), quantity_milli: BigInt(qty) * 1000n, unit_price_cents: amount, taxable: Number(p.taxable) ? 1 : 0, allow_quantity: flag(r.allow_quantity), recurring_unit: unit, recurring_count: count });
  }
  const recurring = out.filter((l) => l.recurring_unit);
  if (recurring.length && out.length > 1) fail(400, 'A subscription link sells one recurring price on its own');
  return out;
}
const urlOf = (v) => {
  const s = str(v, { max: 500, label: 'Redirect address' });
  if (!s) return '';
  try { const u = new URL(s); if (u.protocol !== 'https:') fail(400, 'The redirect address must start with https://'); return u.toString(); } catch (e) { if (e.crm) throw e; fail(400, 'Enter a full redirect address like https://example.com/thanks'); }
  return '';
};

export async function saveLink(scope, input) {
  const title = str(input.title, { max: 120, min: 1, label: 'Title' });
  const style = STYLES.includes(input.form_style) ? input.form_style : 'link';
  const delivery = ['ship', 'pickup', 'choice', 'none'].includes(input.delivery) ? input.delivery : 'none'; // choice = the customer picks shipping or pickup
  let maxUses = null;
  if (input.max_uses !== undefined && input.max_uses !== '') { maxUses = Number(input.max_uses); if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 1000000) fail(400, 'The use limit is a whole number of 1 or more'); }
  const expires = day(input.expires_on);
  if (expires && (!/^\d{4}-\d{2}-\d{2}$/.test(expires) || new Date(`${expires}T00:00:00Z`).toISOString().slice(0, 10) !== expires)) fail(400, 'Expiry must be a valid date');
  const status = ['active', 'paused', 'archived'].includes(input.status) ? input.status : 'active';
  const redirect = urlOf(input.redirect_url);
  return tx(async (db) => {
    const lines = await resolveLines(db, scope, rawLines(input));
    const sub = lines.some((l) => l.recurring_unit);
    if (sub && delivery !== 'none') fail(400, 'A subscription link has no shipping or pickup');
    const channel = sub ? 'subscription' : style === 'link' ? 'payment_link' : 'order_form';
    const vals = [title, str(input.description, { max: 1000, label: 'Description' }), style, channel, delivery, flag(input.allow_coupon ?? 1), flag(input.collect_phone), str(input.success_message, { max: 300, label: 'Thank-you message' }), redirect, maxUses, expires, status];
    let id; let token = null;
    if (input.link_id) {
      const cur = await db.get("SELECT id FROM crm_pay_links WHERE id=? AND workspace_id=? AND project_id=? AND document_id IS NULL FOR UPDATE", [idOf(input.link_id, 'Link'), scope.workspaceId, scope.projectId]);
      if (!cur) fail(404, 'Link not found');
      await db.run('UPDATE crm_pay_links SET title=?, description=?, form_style=?, channel=?, delivery=?, allow_coupon=?, collect_phone=?, success_message=?, redirect_url=?, max_uses=?, expires_on=?, status=? WHERE id=? AND workspace_id=?', [...vals, cur.id, scope.workspaceId]);
      await db.run('DELETE FROM crm_pay_link_lines WHERE link_id=? AND workspace_id=?', [cur.id, scope.workspaceId]);
      id = cur.id;
    } else {
      const n = await db.get("SELECT COUNT(*) AS n FROM crm_pay_links WHERE workspace_id=? AND project_id=? AND document_id IS NULL AND status<>'archived'", [scope.workspaceId, scope.projectId]);
      if (Number(n.n) >= 200) fail(400, 'Use up to 200 live links');
      token = newHexToken();
      const r = await db.run('INSERT INTO crm_pay_links (workspace_id, project_id, token_hash, token_hint, title, description, form_style, channel, delivery, allow_coupon, collect_phone, success_message, redirect_url, max_uses, expires_on, status, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, hashToken(token), tokenHint(token), ...vals, scope.userId ?? null]);
      id = r.insertId;
    }
    for (const l of lines) {
      await db.run('INSERT INTO crm_pay_link_lines (workspace_id, project_id, link_id, position, product_id, price_id, description, quantity_milli, unit_price_cents, taxable, allow_quantity, recurring_unit, recurring_count) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, id, l.position, l.product_id, l.price_id, l.description, l.quantity_milli.toString(), l.unit_price_cents.toString(), l.taxable, l.allow_quantity, l.recurring_unit, l.recurring_count]);
    }
    await activity(db, scope, input.link_id ? 'paylink.updated' : 'paylink.created', id, title);
    return { id: Number(id), ...(token ? { token, public_path: linkPath(token) } : {}) };
  });
}
// A new address for a link; the old address stops working. Shown once.
export async function rotateLink(scope, input) {
  const token = newHexToken();
  const r = await q('UPDATE crm_pay_links SET token_hash=?, token_hint=? WHERE id=? AND workspace_id=? AND project_id=?', [hashToken(token), tokenHint(token), idOf(input.link_id, 'Link'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Link not found');
  return { id: Number(input.link_id), token, public_path: linkPath(token) };
}
export async function setLinkStatus(scope, input) {
  const status = ['active', 'paused', 'archived'].includes(input.status) ? input.status : fail(400, 'Choose active, paused or archived');
  const r = await q('UPDATE crm_pay_links SET status=? WHERE id=? AND workspace_id=? AND project_id=?', [status, idOf(input.link_id, 'Link'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Link not found');
  return { id: Number(input.link_id), status };
}
export async function listLinks(scope, { includeDocLinks = false } = {}) {
  return q(`SELECT l.id, l.title, l.form_style, l.channel, l.delivery, l.status, l.uses, l.max_uses, l.expires_on, l.token_hint, l.document_id, l.contact_id, l.sent_via, l.sent_at, l.created_at,
    (SELECT COUNT(*) FROM crm_pay_link_lines x WHERE x.link_id=l.id AND x.workspace_id=l.workspace_id) AS line_count,
    (SELECT COALESCE(SUM(x.quantity_milli * x.unit_price_cents) DIV 1000, 0) FROM crm_pay_link_lines x WHERE x.link_id=l.id AND x.workspace_id=l.workspace_id) AS list_total_cents
    FROM crm_pay_links l WHERE l.workspace_id=? AND l.project_id=?${includeDocLinks ? '' : ' AND l.document_id IS NULL'} ORDER BY l.id DESC LIMIT 300`, [scope.workspaceId, scope.projectId]);
}
export async function readLink(scope, id) {
  const l = await one('SELECT * FROM crm_pay_links WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Link'), scope.workspaceId, scope.projectId]);
  if (!l) fail(404, 'Link not found');
  const lines = await q('SELECT * FROM crm_pay_link_lines WHERE link_id=? AND workspace_id=? ORDER BY position', [l.id, scope.workspaceId]);
  const { token_hash, ...safe } = l; void token_hash;
  return { ...safe, lines };
}

// ---------------------------------------------------------------------------------------------- text to pay
// A pay link for one customer and one invoice, and the message that carries it. With via 'copy' nothing is written to the
// conversation. The message is a draft while sending is off (src/crm/pay-messages.js). The invoice is an existing issued one
// (document_id) or a new one-line invoice made from a typed amount.
export async function createTextToPay(scope, input) {
  const st = await resolveStatus(scope, { channel: 'text_to_pay' });
  if (!st.ready) fail(409, st.reason);
  const via = ['sms', 'email', 'copy'].includes(input.via) ? input.via : 'sms';
  const contactId = idOf(input.contact_id, 'Contact');
  let docId = input.document_id ? idOf(input.document_id, 'Invoice') : null;
  if (!docId) {
    const amount = centsOf(input.amount, 'Amount');
    if (amount < BigInt(MIN_ONLINE_CENTS)) fail(400, `The smallest online payment is ${money(MIN_ONLINE_CENTS)}`);
    const d = await createDocument(scope, { kind: 'invoice', contact_id: contactId, title: str(input.description, { max: 160, label: 'Description' }) || 'Payment request', tax_rate: '0' });
    await addLine(scope, { document_id: d.id, description: str(input.description, { max: 500, label: 'Description' }) || 'Payment request', quantity: '1', unit_price: dollarsText(amount), taxable: '0' });
    await finalize(scope, { document_id: d.id });
    docId = d.id;
  }
  const opts = await getOptions(scope);
  const expires = opts.link_expiry_days ? new Date(Date.now() + Number(opts.link_expiry_days) * 86400000).toISOString().slice(0, 10) : null;
  const token = newHexToken();
  const made = await tx(async (db) => {
    const d = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [docId, scope.workspaceId, scope.projectId]);
    if (!d || d.kind !== 'invoice') fail(404, 'Invoice not found');
    if (String(d.contact_id) !== String(contactId)) fail(409, 'That invoice belongs to another customer');
    if (!['issued', 'partial'].includes(d.status)) fail(409, d.status === 'paid' ? 'This invoice is already paid' : 'Issue the invoice first');
    const balance = BigInt(d.total_cents) - BigInt(d.paid_cents) - BigInt(d.credited_cents ?? 0);
    if (balance < BigInt(MIN_ONLINE_CENTS)) fail(409, 'The balance is too small to pay online');
    const r = await db.run('INSERT INTO crm_pay_links (workspace_id, project_id, token_hash, token_hint, title, form_style, channel, status, contact_id, document_id, fixed_amount_cents, expires_on, sent_via, sent_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, hashToken(token), tokenHint(token), `Pay ${d.number}`, 'link', 'text_to_pay', 'active', contactId, d.id, balance.toString(), expires, via === 'copy' ? '' : via, via === 'copy' ? null : new Date(), scope.userId ?? null]);
    let message = null;
    if (via !== 'copy') {
      const contact = await db.get('SELECT id, name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=?', [contactId, scope.workspaceId]);
      const biz = await db.get('SELECT business_name FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
      const url = `${String(config.appUrl || '').replace(/\/+$/, '')}${linkPath(token)}`;
      const first = String(contact.name).split(/\s+/)[0] || 'there';
      if (via === 'sms') message = await queueMoneyMessage(db, scope, contact, { channel: 'sms', body: `${biz?.business_name ? `${biz.business_name}: ` : ''}Hi ${first}, invoice ${d.number} has a balance of ${money(balance)}. Pay securely here: ${url}` });
      else {
        const m = await customerMessage(db, scope, 'text_to_pay', { first_name: first, invoice_number: d.number, amount: money(balance), url, business: biz?.business_name || 'Our team' },
          { subject: `Pay invoice ${d.number}${biz?.business_name ? ` - ${biz.business_name}` : ''}`, body: `Hello ${first},\n\nInvoice ${d.number} has a balance of ${money(balance)}. You can pay it securely here:\n${url}\n\nThank you,\n${biz?.business_name || 'Our team'}` });
        message = m ? await queueMoneyMessage(db, scope, contact, { channel: 'email', subject: m.subject, body: m.body }) : { message_id: null, status: 'skipped', reason: 'This message is switched off in Payments settings' };
      }
    }
    await activity(db, scope, 'texttopay.created', r.insertId, `${d.number} ${money(balance)} via ${via}`);
    return { id: Number(r.insertId), document_id: Number(d.id), balance_cents: Number(balance), message };
  });
  return { ...made, token, public_path: linkPath(token) };
}

// ---------------------------------------------------------------------------------------------- the public side
export async function publicLink(token) {
  if (!TOKEN.test(String(token))) return null;
  const l = await one(LINK_LOOKUP, [hashToken(token)]);
  if (!l) return null;
  return { link: l, scope: { workspaceId: l.workspace_id, projectId: l.project_id, userId: null } };
}
export function linkProblem(l) {
  if (l.status !== 'active') return l.status === 'archived' ? 'This link is no longer available' : 'This link is paused';
  if (l.expires_on && day(l.expires_on) < businessDay().date) return 'This link has expired';
  if (l.max_uses != null && Number(l.uses) >= Number(l.max_uses)) return 'This link has reached its limit';
  return null;
}
export async function publicView(token) {
  const found = await publicLink(token);
  if (!found) return null;
  const { link, scope } = found;
  const problem = linkProblem(link);
  const st = await resolveStatus(scope, { channel: link.channel });
  const payLater = !link.document_id && Number((await getOptions(scope)).allow_pay_later) === 1; // W6.2 D-A6-018
  const biz = await one('SELECT business_name, business_phone, business_email FROM crm_payment_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  const base = { id: Number(link.id), title: link.title, description: link.description, form_style: link.form_style, channel: link.channel, delivery: link.delivery, allow_coupon: Number(link.allow_coupon) === 1, collect_phone: Number(link.collect_phone) === 1, success_message: link.success_message, redirect_url: link.redirect_url, business: biz || {}, problem, allow_pay_later: payLater, ready: (st.ready || payLater) && !problem, unavailable: problem || (st.ready || payLater ? '' : 'Online payment is not open yet. Please contact the business.') }; // W6.2 D-A6-018: pay later keeps an order form open while online payment is off
  if (link.document_id) {
    const d = await readDocument(scope, link.document_id).catch(() => null);
    const balance = d ? BigInt(d.total_cents) - BigInt(d.paid_cents) - BigInt(d.credited_cents ?? 0) : 0n;
    const open = d && ['issued', 'partial'].includes(d.status) && balance > 0n;
    return { ...base, kind: 'invoice', invoice: d ? { number: d.number, total_cents: Number(d.total_cents), balance_cents: Number(balance), status: d.status, lines: (d.lines || []).map((x) => ({ description: x.description, line_total_cents: Number(x.line_total_cents) })) } : null, ready: base.ready && !!open, unavailable: base.unavailable || (open ? '' : 'This invoice has no balance to pay.') };
  }
  const lines = await q('SELECT * FROM crm_pay_link_lines WHERE link_id=? AND workspace_id=? ORDER BY position', [link.id, scope.workspaceId]);
  const ctx = await loadStore(scope);
  const states = [...new Set(ctx.zones.filter((z) => Number(z.active) !== 0).flatMap((z) => String(z.states).split(',')))];
  return { ...base, kind: lines.some((l) => l.recurring_unit) ? 'subscription' : 'order', lines: lines.map((l) => ({ id: Number(l.id), description: l.description, quantity: Number(l.quantity_milli) / 1000, unit_price_cents: Number(l.unit_price_cents), allow_quantity: Number(l.allow_quantity) === 1, recurring_unit: l.recurring_unit, recurring_count: Number(l.recurring_count) })),
    store: { shipping_enabled: Number(ctx.store.shipping_enabled) === 1, pickup_enabled: Number(ctx.store.pickup_enabled) === 1, ship_states: states.includes('*') ? 'all' : states, ship_countries: [...new Set(ctx.zones.filter((z) => Number(z.active) !== 0).map((z) => z.country || 'US'))].sort(), pickup_instructions: ctx.store.pickup_instructions }, project_id: Number(scope.projectId) };
}
// Items for a link's order, priced from the lines saved on the link; only the quantity of a line marked "customer picks" comes from the page.
async function itemsFor(scope, link, body) {
  const lines = await q('SELECT * FROM crm_pay_link_lines WHERE link_id=? AND workspace_id=? ORDER BY position', [link.id, scope.workspaceId]);
  const picked = body.qty && typeof body.qty === 'object' ? body.qty : {};
  return { lines, items: lines.map((l) => {
    let milli = BigInt(l.quantity_milli);
    if (Number(l.allow_quantity)) { const n = Number(picked[l.id]); if (Number.isInteger(n) && n >= 1 && n <= 999) milli = BigInt(n) * 1000n; }
    return { description: l.description, quantity_milli: milli, unit_price_cents: l.unit_price_cents, taxable: l.taxable, product_id: l.product_id, price_id: l.price_id };
  }) };
}
const deliveryFor = (link, body) => (link.delivery === 'choice' ? (body.delivery === 'pickup' ? 'pickup' : 'ship') : link.delivery);
export async function publicQuote(token, body) {
  const found = await publicLink(token); if (!found) fail(404, 'This link is unavailable');
  const { link, scope } = found;
  if (link.document_id) fail(400, 'This link pays an invoice');
  const { items } = await itemsFor(scope, link, body);
  return quote(scope, { delivery: deliveryFor(link, body), ship: body.ship, coupon_code: Number(link.allow_coupon) ? body.coupon_code : '', gift_code: String(body.gift_code || '').trim() ? body.gift_code : '' }, { trustedLines: items }); // W6.2 D-A6-039
}
// The customer pressed pay. Returns { url } for the hosted page. `origin` builds the return addresses.
export async function publicSubmit(token, body, { origin }) {
  const found = await publicLink(token); if (!found) fail(404, 'This link is unavailable');
  const { link, scope } = found;
  const problem = linkProblem(link); if (problem) fail(410, problem);
  const requestKey = String(body.request_key || '');
  const successUrl = link.redirect_url || `${origin}${linkPath(token)}/done`;
  const cancelUrl = `${origin}${linkPath(token)}`;
  if (link.document_id) {
    const out = await startInvoicePayment(scope, { document_id: link.document_id, request_key: requestKey }, { channel: 'text_to_pay', source: 'text_to_pay', linkId: link.id, successUrl, cancelUrl });
    return { url: out.url };
  }
  const { lines, items } = await itemsFor(scope, link, body);
  const rec = lines.find((l) => l.recurring_unit);
  if (rec) {
    const out = await startSubscriptionCheckout(scope, { request_key: requestKey, price_id: rec.price_id || fail(400, 'This subscription link has no price'), quantity: Number(items[0].quantity_milli) / 1000, customer: body.customer }, { linkId: link.id, successUrl, cancelUrl });
    return { url: out.url };
  }
  const out = await placeOrder(scope, { request_key: requestKey, customer: { ...(body.customer || {}), phone: Number(link.collect_phone) ? body.customer?.phone : '' }, delivery: deliveryFor(link, body), ship: body.ship, coupon_code: Number(link.allow_coupon) ? body.coupon_code : '', gift_code: String(body.gift_code || '').trim() ? body.gift_code : '', pay_later: body.pay_later, notes: body.notes },
    { channel: link.channel === 'order_form' ? 'order_form' : 'payment_link', source: link.form_style === 'link' ? 'link' : 'form', linkId: link.id, successUrl, cancelUrl, trustedLines: items });
  return { url: out.url };
}
