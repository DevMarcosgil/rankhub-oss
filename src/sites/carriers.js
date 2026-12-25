// Shipping carriers and print-on-demand (GHL parity wave 2, lane 11: ShipStation, Shippo, custom carrier, Printify, Shopify).
// The built-in shipping zones and rates (store-rules.js) always work. Carriers are optional extras behind one adapter shape:
//   adapter.configured(carrier) -> boolean
//   adapter.quote({ carrier, dest, items }) -> [{ name, price_cents }]
// custom: the owner gives an https address; RankHub POSTs the destination and the parcel weight and reads back a rate list.
// shipstation, shippo, printify: slots only. No account or key exists for them, so they report "needs a key" and are off; nothing
// is stored for them. Shopify is an import of a public storefront's products (commerce.js), not a carrier.
import { safeFetch } from '../util/safe-fetch.js';
import * as R from './rules.js';
import { bad } from './rules.js';

export const CARRIER_KINDS = ['custom', 'shipstation', 'shippo', 'printify'];
export const NEEDS_KEY = { shipstation: 'a ShipStation API key and secret', shippo: 'a Shippo API token', printify: 'a Printify API token and shop id' };

export function cleanCarrier(input) {
  const kind = R.pick(input.kind, CARRIER_KINDS, 'custom', 'Carrier');
  const name = R.text(input.name, { max: 80, min: 1, label: 'Carrier name' });
  if (kind === 'custom') {
    const quote_url = R.href(input.quote_url, { label: 'Rate address', allowEmpty: false, shortcuts: false, httpsOnly: true });
    return { kind, name, config: { quote_url }, enabled: R.flag(input.enabled) ? 1 : 0 };
  }
  return { kind, name, config: {}, enabled: 0 };
}
export const customCarrier = {
  name: 'custom',
  configured: (c) => !!c?.config?.quote_url,
  async quote({ carrier, dest, items, fetcher = safeFetch }) {
    const res = await fetcher(carrier.config.quote_url, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, maxBytes: 64 * 1024, timeoutMs: 8000,
      body: JSON.stringify({ destination: { country: dest.country, region: dest.region, postal: dest.postal }, weight_g: items.reduce((a, i) => a + i.weight_g * i.qty, 0), subtotal_cents: items.reduce((a, i) => a + i.unit_price_cents * i.qty, 0) }),
    });
    if (res.status >= 400) bad(`The carrier answered ${res.status}`);
    let j; try { j = await res.json(); } catch { bad('The carrier did not answer with JSON'); }
    const rates = (Array.isArray(j?.rates) ? j.rates : []).slice(0, 10).map((r) => ({
      name: R.text(r?.name, { max: 80, min: 1, label: 'Rate name' }),
      price_cents: Number.isInteger(r?.price_cents) && r.price_cents >= 0 && r.price_cents <= 100000000 ? r.price_cents : bad('The carrier sent a price that is not whole cents'),
    }));
    if (!rates.length) bad('The carrier sent no rates');
    return rates;
  },
};
const slot = (kind) => ({ name: kind, configured: () => false, async quote() { bad(`${kind} is switched off: it needs ${NEEDS_KEY[kind]}, and none is connected`, 409); } });
export const adapters = { custom: customCarrier, shipstation: slot('shipstation'), shippo: slot('shippo'), printify: slot('printify') };
export const adapterFor = (kind) => adapters[kind] || null;
export const carrierStatus = (c) => (c.kind === 'custom' ? { ready: !!c.enabled && customCarrier.configured(c), needs: '' } : { ready: false, needs: `Needs ${NEEDS_KEY[c.kind]}` });
