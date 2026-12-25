// Buying a domain, transferring one in, and checking where a domain points (W2.5: GHL-129 custom domains, S-371, S-372).
// Owner and admin only, scoped to the workspace and project. Nothing is bought or moved unless a registrar adapter is connected
// (registrar.js: none by default; registrar-namecheap.js behind CRM_REGISTRAR=namecheap) AND the owner types the exact price shown.
// Every bought or transferred domain lands on the Domains tab as a normal row, still gated by the TXT record before any site is served.
import dns from 'node:dns/promises';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, idOf } from '../crm/store.js';
import { ipAllowed } from '../engines/broken-links-guard.js';
import { registrar, buyDomain } from './registrar.js';
import { namecheapFromConfig, cleanContact } from './registrar-namecheap.js';
import { addDomain, cleanDomain, appHost } from './domains.js';
import { cleanEpp, transferStateFrom, TRANSFER_OPEN } from '../crm/phone/w25-rules.js';

export const MAX_PURCHASES_PER_DAY = 5;
const flag = (v) => ['1', 'true', 'on', 1, true].includes(v);
// The adapter in use: a test or operator-installed one wins; else Namecheap when configured; else "none".
export const activeRegistrar = () => { const r = registrar(); return r.name !== 'none' ? r : (namecheapFromConfig() || r); };
export async function registrarStatus() { const r = activeRegistrar(); return { adapter: r.name, ...(await r.status()), maxPriceCents: config.registrar?.maxPriceCents || 0 }; }
const releaseReservation = (scope, id) => q('DELETE FROM site_domains WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
const clean = (input) => { try { return cleanDomain(input.domain); } catch (e) { fail(400, e.message); } };

// ---------- search / quote ----------
export async function searchDomain(scope, input) {
  const domain = clean(input);
  const r = activeRegistrar();
  const found = (await r.search(domain)).find((x) => x.domain === domain);
  if (!found) fail(502, 'The registrar did not answer for that name');
  return { ...found, within_ceiling: found.price_cents > 0 && found.price_cents <= (config.registrar?.maxPriceCents || 0) };
}

// ---------- buy ----------
export async function purchaseDomain(scope, input) {
  const domain = clean(input);
  if (!flag(input.confirm)) fail(400, 'Confirm the purchase: the registrar charges your account');
  const price = Number(input.confirm_price_cents);
  const ceiling = config.registrar?.maxPriceCents || 0;
  if (ceiling <= 0) fail(409, 'No purchase limit is set on this server (REGISTRAR_MAX_PRICE_CENTS), so nothing can be bought');
  if (Number.isInteger(price) && price > ceiling) fail(409, 'That price is above this server\'s purchase limit');
  const contact = cleanContact(input.registrant || input);
  if (contact.error) fail(400, contact.error);
  const today = Number((await one('SELECT COUNT(*) AS n FROM site_domain_purchases WHERE workspace_id=? AND created_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 1 DAY)', [scope.workspaceId])).n);
  if (today >= MAX_PURCHASES_PER_DAY) fail(429, `Up to ${MAX_PURCHASES_PER_DAY} domains can be bought per day`);
  const adapter = activeRegistrar();
  // Reserve the name on this project first (the domain column is unique across accounts, so a name another account already holds is refused
  // here, before any money moves). If the registrar then refuses, the reservation is released.
  const reserved = await addDomain(scope, { domain });
  let bought;
  try { bought = await buyDomain({ domain, confirm_price_cents: price, registrant: contact.value }, { ...adapter, purchase: (a) => adapter.purchase({ ...a, registrant: contact.value }) }); }
  catch (e) { await releaseReservation(scope, reserved.id); throw e; }
  const siteDomainId = reserved.id;
  await q('INSERT INTO site_domain_purchases (workspace_id, project_id, domain, price_cents, currency, adapter, order_id, site_domain_id, created_by) VALUES (?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, domain, price, 'USD', adapter.name, String(bought.order_id || '').slice(0, 64), siteDomainId, scope.userId ?? null]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'site.domain_bought',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, siteDomainId, `${domain} (${price} cents)`]);
  return { domain, order_id: bought.order_id || '', site_domain_id: siteDomainId, over_confirmed: !!bought.over_confirmed };
}
export const listPurchases = (scope) => q('SELECT id, domain, price_cents, currency, adapter, order_id, site_domain_id, created_at FROM site_domain_purchases WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);

// ---------- transfer in ----------
export async function quoteTransfer(scope, input) {
  const domain = clean(input);
  const quote = await activeRegistrar().transferQuote(domain);
  return { domain, ...quote };
}
export async function startTransfer(scope, input) {
  const domain = clean(input);
  if (!flag(input.confirm)) fail(400, 'Confirm the transfer: the registrar charges your account (a transfer includes a year of renewal)');
  const epp = cleanEpp(input.epp_code);
  if (epp.error) fail(400, epp.error);
  const price = Number(input.confirm_price_cents);
  if (!Number.isInteger(price) || price <= 0) fail(400, 'Confirm the exact price first');
  const ceiling = config.registrar?.maxPriceCents || 0;
  if (ceiling <= 0) fail(409, 'No purchase limit is set on this server (REGISTRAR_MAX_PRICE_CENTS), so nothing can be moved');
  if (price > ceiling) fail(409, 'That price is above this server\'s purchase limit');
  const adapter = activeRegistrar();
  const quote = await adapter.transferQuote(domain);
  if (quote.price_cents !== price) fail(409, 'The price changed. Look it up again before moving the domain');
  // Reserve the name on this project (unique across accounts: a name another account holds is refused here); released if the registrar refuses.
  const reserved = await addDomain(scope, { domain });
  // One row per workspace, project and domain: a second start while one is open is refused, a failed or cancelled one may be retried.
  const id = await tx(async (db) => {
    const prior = await db.get('SELECT id, status FROM site_domain_transfers WHERE workspace_id=? AND project_id=? AND domain=? FOR UPDATE', [scope.workspaceId, scope.projectId, domain]);
    if (prior && !['failed', 'cancelled', 'draft'].includes(prior.status)) { await releaseReservation(scope, reserved.id); fail(409, 'A transfer for that domain is already under way or finished'); }
    if (prior) { await db.run("UPDATE site_domain_transfers SET status='draft', last_error='', registrar_status='', transfer_id='', order_id='' WHERE id=? AND workspace_id=?", [prior.id, scope.workspaceId]); return Number(prior.id); }
    const r = await db.run('INSERT INTO site_domain_transfers (workspace_id, project_id, domain, status, adapter, created_by) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, domain, 'draft', adapter.name, scope.userId ?? null]);
    return Number(r.insertId);
  });
  let res;
  try { res = await adapter.transfer({ domain, epp_code: epp.value, price_cents: price }); }
  catch (e) {
    await q("UPDATE site_domain_transfers SET status='failed', last_error=? WHERE id=? AND workspace_id=?", [String(e.message || 'Failed').slice(0, 255), id, scope.workspaceId]);
    await releaseReservation(scope, reserved.id);
    throw e;
  }
  await q("UPDATE site_domain_transfers SET status='submitted', transfer_id=?, order_id=?, adapter=?, site_domain_id=? WHERE id=? AND workspace_id=?", [String(res.transfer_id || '').slice(0, 64), String(res.order_id || '').slice(0, 64), adapter.name, reserved.id, id, scope.workspaceId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'site.domain_transfer_started',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, id, domain]);
  return { id, domain, status: 'submitted' };
}
export const listTransfers = (scope) => q('SELECT id, domain, status, adapter, order_id, transfer_id, registrar_status, last_error, site_domain_id, created_at, updated_at FROM site_domain_transfers WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
// Ask the registrar where the transfer stands. Read-only at the registrar. A finished transfer is connected like any other domain.
export async function refreshTransfer(scope, input) {
  const t = await one('SELECT * FROM site_domain_transfers WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.transfer_id, 'Transfer'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Transfer not found');
  if (!TRANSFER_OPEN.has(t.status)) return { id: Number(t.id), status: t.status, changed: false };
  const adapter = activeRegistrar();
  let word;
  try { word = (await adapter.transferStatus(t.transfer_id)).status; }
  catch (e) { await q('UPDATE site_domain_transfers SET last_error=? WHERE id=? AND workspace_id=?', [String(e.message || '').slice(0, 255), t.id, scope.workspaceId]); throw e; }
  const status = transferStateFrom(word);
  let siteDomainId = t.site_domain_id;
  if (status === 'completed' && !siteDomainId) { try { siteDomainId = (await addDomain(scope, { domain: t.domain })).id; } catch { /* already connected */ } }
  await q('UPDATE site_domain_transfers SET status=?, registrar_status=?, last_error=?, site_domain_id=? WHERE id=? AND workspace_id=?', [status, String(word || '').slice(0, 80), '', siteDomainId, t.id, scope.workspaceId]);
  return { id: Number(t.id), status, registrar_status: word || '', changed: status !== t.status, site_domain_id: siteDomainId };
}
export async function cancelTransfer(scope, input) {
  const r = await q("UPDATE site_domain_transfers SET status='cancelled' WHERE id=? AND workspace_id=? AND project_id=? AND status IN ('draft','failed')", [idOf(input.transfer_id, 'Transfer'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(409, 'Only a transfer that has not been accepted by the registrar can be dropped here. Cancel an accepted one at the registrar.');
  return { cancelled: true };
}

// ---------- where does the domain point ----------
// `resolver` is injected so tests never touch the network. Answers pointing at private or internal addresses are refused with the same
// network guard the rest of the app uses, and a domain that does not lead to this app is reported, never assumed fine.
export async function checkPointing(scope, input, { resolver = dns } = {}) {
  const d = await one('SELECT id, domain, status FROM site_domains WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.domain_id, 'Domain'), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Domain not found');
  const target = appHost();
  const out = { domain: d.domain, target, verified: d.status === 'verified', points_here: false, detail: '' };
  let cnames = []; let addrs = [];
  try { cnames = (await resolver.resolveCname(d.domain)).map((x) => x.toLowerCase().replace(/\.$/, '')); } catch { /* none */ }
  try { addrs = [...(await resolver.resolve4(d.domain).catch(() => [])), ...(await resolver.resolve6(d.domain).catch(() => []))]; } catch { /* none */ }
  const unsafe = addrs.find((a) => !ipAllowed(a));
  if (unsafe) { out.detail = 'The domain points at a private or internal address, which RankHub will not serve'; return out; }
  if (cnames.includes(target)) { out.points_here = true; out.detail = `CNAME to ${target}`; return out; }
  let mine = [];
  try { mine = [...(await resolver.resolve4(target).catch(() => [])), ...(await resolver.resolve6(target).catch(() => []))]; } catch { /* none */ }
  if (addrs.length && mine.length && addrs.some((a) => mine.includes(a))) { out.points_here = true; out.detail = 'Address matches this app'; return out; }
  out.detail = !addrs.length && !cnames.length ? 'No address record found yet. DNS changes can take a while' : `It points somewhere else${cnames[0] ? ` (CNAME ${cnames[0]})` : ''}. Point it at ${target}`;
  return out;
}
