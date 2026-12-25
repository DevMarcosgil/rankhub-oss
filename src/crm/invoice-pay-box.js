// src/crm/invoice-pay-box.js - the "Pay online" box on an invoice PDF (link + QR code).
// payBoxDecision is pure: it says whether the box prints. invoicePayUrl asks online-pay (the same readiness check the public
// page uses) and returns the customer's own public token URL, or null. Nothing here charges anything; the link opens the
// existing /d/<token> page, whose Pay button starts the Stripe checkout. The URL carries only the token, never an internal id.
import { config } from '../config.js';
import { mintLink, TOKEN } from './public-links.js';
import { publicStatus } from './online-pay.js';

// view = payments.documentView shape. Returns the cents still owed (credits and payments taken off).
export const balanceOf = (view) => Number(view.balance_cents ?? (Number(view.total_cents) - Number(view.paid_cents || 0) - Number(view.credited_cents || 0)));
// True only for an issued or part-paid invoice with money still due.
export const payableInvoice = (view) => !!view && view.kind === 'invoice' && ['issued', 'partial'].includes(view.status) && balanceOf(view) > 0;
// ready: online payment is ready for this project and the invoice channel. url: the public pay URL. Both needed to print the box.
export function payBoxDecision(view, { ready = false, url = '' } = {}) {
  const u = String(url || '');
  if (!ready || !/^https?:\/\/[^\s]+$/.test(u) || !payableInvoice(view)) return { show: false, url: '' };
  return { show: true, url: u };
}
export const publicPayUrl = (token, origin = config.appUrl) => `${String(origin).replace(/\/$/, '')}/d/${token}`;

// The pay URL to print on this document's PDF, or null. A caller on the public path already holds the visitor's own token
// (view.public_token); a staff download has none (links are hashed at rest), so a fresh link is made, as a sent email does.
export async function invoicePayUrl(view, { mint = mintLink } = {}) {
  if (!payableInvoice(view)) return null;
  const scope = { workspaceId: view.workspace_id, projectId: view.project_id, userId: null };
  const st = await publicStatus(scope, 'invoice');
  if (!st.ready) return null;
  const token = TOKEN.test(String(view.public_token || '')) ? view.public_token : await mint(scope, 'document', view.id, { source: 'pdf' });
  return publicPayUrl(token);
}
