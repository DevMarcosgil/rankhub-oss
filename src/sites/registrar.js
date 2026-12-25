// Buying a domain from inside RankHub (GHL parity wave 2, lane 11, GHL-735). The registrar is behind an adapter, the same way
// email and SMS providers are: nothing is bought unless an adapter is configured and an owner confirms the exact price. No
// registrar account exists for this workspace, so the live adapter reports "needs a key" and the page says so. Tests use a fake.
const NEEDS = { configured: false, needs: 'A registrar API key (for example Namecheap or Cloudflare Registrar) in the server settings.' };
const refuse = (message) => Object.assign(new Error(message), { crm: true, statusCode: 409 });

export const noRegistrar = {
  name: 'none',
  status: () => NEEDS,
  async search() { throw refuse('No registrar is connected, so domains cannot be searched or bought here. Buy it at your registrar and connect it on the Domains tab.'); },
  async purchase() { throw refuse('No registrar is connected, so nothing was bought.'); },
  async transferQuote() { throw refuse('No registrar is connected, so a transfer cannot be started here. Start it at the new registrar.'); },
  async transfer() { throw refuse('No registrar is connected, so nothing was transferred.'); },
  async transferStatus() { throw refuse('No registrar is connected.'); },
};

let current = noRegistrar;
export const registrar = () => current;
export function useRegistrar(adapter) { current = adapter || noRegistrar; }

// W2.5 adds to the contract: transferQuote(domain) -> { price_cents, currency }; transfer({ domain, epp_code, price_cents }) -> { transfer_id, order_id };
// transferStatus(transfer_id) -> { status: <registrar's own words> }. The live adapter is registrar-namecheap.js (off unless CRM_REGISTRAR=namecheap).
// Contract an adapter must meet: search(name) -> [{ domain, available, price_cents, currency }];
// purchase({ domain, price_cents, confirm_price_cents }) -> { domain, order_id }. The price the owner saw must equal the price charged.
export async function buyDomain(input, adapter = current) {
  const domain = String(input.domain || '').trim().toLowerCase();
  const price = Number(input.confirm_price_cents);
  if (!Number.isInteger(price) || price <= 0) throw Object.assign(new Error('Confirm the exact price first'), { crm: true, statusCode: 400 });
  const found = (await adapter.search(domain)).find((r) => r.domain === domain && r.available);
  if (!found) throw refuse('That domain is not available');
  if (found.price_cents !== price) throw refuse('The price changed. Look it up again before buying');
  return adapter.purchase({ domain, price_cents: price, confirm_price_cents: price });
}
