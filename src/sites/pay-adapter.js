// Card payment for store orders (GHL parity wave 2, lane 11). An order is a normal RankHub invoice; paying it by card goes through a
// processor adapter, the same pattern as the email and SMS providers. No processor is configured, so checkout places the order,
// issues the invoice, and says plainly that payment is arranged with the business. The Stripe adapter is built in the payments
// lane (17) and plugs in with useProcessor(); this file only defines what it must provide.
//   adapter.configured() -> boolean
//   adapter.createCheckout({ amount_cents, currency, order_ref, customer_email, success_url, cancel_url }) -> { url }
export const noProcessor = { name: 'none', configured: () => false, async createCheckout() { throw Object.assign(new Error('No card processor is connected'), { crm: true, statusCode: 409 }); } };
let current = noProcessor;
export const processor = () => current;
export function useProcessor(adapter) { current = adapter || noProcessor; }
export async function startPayment(order, urls, adapter = current) {
  if (!adapter.configured()) return null;
  const r = await adapter.createCheckout({ amount_cents: Number(order.total_cents), currency: 'usd', order_ref: `site-order-${order.id}`, customer_email: order.email, success_url: urls.success, cancel_url: urls.cancel });
  return r?.url && /^https:\/\//.test(r.url) ? r.url : null;
}
