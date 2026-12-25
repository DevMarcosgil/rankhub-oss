// Namecheap registrar adapter (W2.5, S-371 buy a domain, S-372 transfer a domain in). STATUS: built-needs-key. No Namecheap account is
// connected to this server, so none of this has run against the live API; the request and response shapes follow Namecheap's public API
// docs and are exercised in tests against an injected fetch. It is OFF unless CRM_REGISTRAR=namecheap and NAMECHEAP_API_USER,
// NAMECHEAP_API_KEY, NAMECHEAP_USERNAME and NAMECHEAP_CLIENT_IP are all set (the client address must be allow-listed in the Namecheap
// account). Try it with NAMECHEAP_SANDBOX=1 first. The host is one of two fixed names; no user-supplied host is ever contacted.
// The API key is sent in the request body only and is scrubbed from every error text.
import { config } from '../config.js';

const HOSTS = { live: 'api.namecheap.com', sandbox: 'api.sandbox.namecheap.com' };
const refuse = (message, statusCode = 409) => Object.assign(new Error(message), { crm: true, statusCode });
const attr = (tag, name) => { const m = new RegExp(`\\b${name}="([^"]*)"`, 'i').exec(tag || ''); return m ? m[1].replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>') : ''; };
const tagOf = (xml, name) => { const m = new RegExp(`<${name}\\b[^>]*?/?>`, 'i').exec(xml); return m ? m[0] : ''; };
const cents = (v) => { const n = Number.parseFloat(v); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null; };

// Registrant details Namecheap requires. A domain's registrant is the owner of record: it must be a real person or business.
export function cleanContact(c = {}) {
  const t = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  const v = { first_name: t(c.first_name, 60), last_name: t(c.last_name, 60), organization: t(c.organization, 100), address1: t(c.address1, 100), city: t(c.city, 60), state: t(c.state, 40), postal_code: t(c.postal_code, 16), country: t(c.country || 'US', 10).toUpperCase(), phone: String(c.phone ?? '').replace(/\D/g, ''), email: t(c.email, 254).toLowerCase() };
  for (const [k, label] of [['first_name', 'first name'], ['last_name', 'last name'], ['address1', 'street address'], ['city', 'city'], ['state', 'state'], ['postal_code', 'postal code']]) if (!v[k]) return { error: `Registrant ${label} is required` };
  if (!/^[A-Z]{2}$/.test(v.country)) return { error: 'Registrant country is a two-letter code such as US' };
  if (v.phone.length < 10 || v.phone.length > 15) return { error: 'Registrant phone needs the full number with area code' };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.email)) return { error: 'Registrant email is not valid' };
  return { value: v };
}
const nanpPhone = (digits, country) => (country === 'US' || country === 'CA' ? `+1.${digits.slice(-10)}` : `+${digits}`);

export function namecheapConfigured(cfg = config.registrar) {
  return cfg?.provider === 'namecheap' && !!(cfg.apiUser && cfg.apiKey && cfg.userName && cfg.clientIp);
}

export function createNamecheap(cfg = config.registrar, { fetchImpl = globalThis.fetch, timeoutMs = 20000 } = {}) {
  if (!namecheapConfigured(cfg)) throw refuse('Namecheap is not configured on this server.');
  const host = cfg.sandbox ? HOSTS.sandbox : HOSTS.live;
  const scrub = (s) => String(s ?? '').split(cfg.apiKey).join('[key]').slice(0, 300);

  async function call(command, params = {}) {
    const body = new URLSearchParams({ ApiUser: cfg.apiUser, ApiKey: cfg.apiKey, UserName: cfg.userName, ClientIp: cfg.clientIp, Command: command, ...params });
    let res; let xml;
    try {
      res = await fetchImpl(`https://${host}/xml.response`, { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      xml = await res.text();
    } catch (e) { throw refuse(`Namecheap could not be reached: ${scrub(e.message)}`, 502); }
    if (!res.ok) throw refuse(`Namecheap returned ${res.status}`, 502);
    if (/<ApiResponse[^>]*Status="ERROR"/i.test(xml)) {
      const m = /<Error\b[^>]*>([^<]*)<\/Error>/i.exec(xml);
      throw refuse(`Namecheap refused: ${scrub((m ? m[1] : 'unknown error').trim())}`, 502);
    }
    return xml;
  }
  // Per-year price in cents for one action on one TLD. Namecheap prices are per year; we only ever buy or transfer one year.
  async function price(action, tld) {
    const xml = await call('namecheap.users.getPricing', { ProductType: 'DOMAIN', ProductCategory: 'DOMAINS', ActionName: action, ProductName: tld });
    const tags = xml.match(/<Price\b[^>]*\/?>/gi) || [];
    const one = tags.find((t) => attr(t, 'Duration') === '1' && /year/i.test(attr(t, 'DurationType'))) || tags[0];
    const c = cents(attr(one, 'YourPrice') || attr(one, 'Price'));
    if (c === null || c <= 0) throw refuse(`Namecheap did not return a price for .${tld}`, 502);
    return { price_cents: c, currency: attr(one, 'Currency') || 'USD' };
  }
  const tldOf = (domain) => String(domain).split('.').slice(1).join('.');
  const registrantParams = (c) => {
    const out = {};
    for (const role of ['Registrant', 'Tech', 'Admin', 'AuxBilling']) {
      Object.assign(out, { [`${role}FirstName`]: c.first_name, [`${role}LastName`]: c.last_name, [`${role}Address1`]: c.address1, [`${role}City`]: c.city, [`${role}StateProvince`]: c.state, [`${role}PostalCode`]: c.postal_code, [`${role}Country`]: c.country, [`${role}Phone`]: nanpPhone(c.phone, c.country), [`${role}EmailAddress`]: c.email });
      if (c.organization) out[`${role}OrganizationName`] = c.organization;
    }
    return out;
  };

  return {
    name: 'namecheap',
    status: () => ({ configured: true, sandbox: !!cfg.sandbox }),
    async search(domain) {
      const xml = await call('namecheap.domains.check', { DomainList: domain });
      const tag = tagOf(xml, 'DomainCheckResult');
      if (!tag) throw refuse('Namecheap did not answer for that name', 502);
      const available = attr(tag, 'Available').toLowerCase() === 'true';
      // A premium name is priced separately by the registry; this adapter does not buy those.
      if (attr(tag, 'IsPremiumName').toLowerCase() === 'true') return [{ domain, available: false, premium: true, price_cents: 0, currency: 'USD' }];
      if (!available) return [{ domain, available: false, price_cents: 0, currency: 'USD' }];
      return [{ domain, available: true, ...(await price('REGISTER', tldOf(domain))) }];
    },
    // price_cents was confirmed by the owner; registrant is a cleanContact() value.
    async purchase({ domain, price_cents, registrant }) {
      if (!registrant) throw refuse('Registrant details are required', 400);
      const xml = await call('namecheap.domains.create', { DomainName: domain, Years: '1', AddFreeWhoisguard: 'yes', WGEnabled: 'yes', ...registrantParams(registrant) });
      const tag = tagOf(xml, 'DomainCreateResult');
      if (attr(tag, 'Registered').toLowerCase() !== 'true') throw refuse('Namecheap did not register the domain', 502);
      const charged = cents(attr(tag, 'ChargedAmount'));
      return { domain, order_id: attr(tag, 'OrderID') || attr(tag, 'TransactionID'), charged_cents: charged, over_confirmed: charged !== null && charged > price_cents };
    },
    async transferQuote(domain) { return price('TRANSFER', tldOf(domain)); },
    async transfer({ domain, epp_code }) {
      const xml = await call('namecheap.domains.transfer.create', { DomainName: domain, Years: '1', EPPCode: epp_code });
      const tag = tagOf(xml, 'DomainTransferCreateResult');
      if (attr(tag, 'Transfer').toLowerCase() !== 'true') throw refuse('Namecheap did not accept the transfer', 502);
      return { transfer_id: attr(tag, 'TransferID'), order_id: attr(tag, 'OrderID') };
    },
    async transferStatus(transferId) {
      const xml = await call('namecheap.domains.transfer.getStatus', { TransferID: String(transferId) });
      const tag = tagOf(xml, 'DomainTransferGetStatusResult');
      if (!tag) throw refuse('Namecheap did not return a status', 502);
      return { status: attr(tag, 'Status') || attr(tag, 'StatusDescription') };
    },
  };
}
export const namecheapFromConfig = () => (namecheapConfigured() ? createNamecheap() : null);
