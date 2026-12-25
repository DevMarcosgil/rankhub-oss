// Custom domains for native sites (GHL parity wave 2, lane 11, GHL-732 to 735). The owner adds a domain, puts one DNS TXT
// record at _rankhub.<domain> to prove it is theirs, and points the domain at RankHub. Nothing is served for a domain until
// that TXT record is seen. HTTPS comes from the web server in front of RankHub, which asks /site/_domain-ok?domain=<name>
// before it requests a certificate for a name (Caddy's on_demand_tls "ask" endpoint); the SSL status shown here is read
// from a real TLS connection to the domain, never assumed. Buying a domain needs a registrar account: see registrar.js.
import dns from 'node:dns/promises';
import tls from 'node:tls';
import crypto from 'node:crypto';
import net from 'node:net';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { fail, idOf, activity, tx } from '../crm/store.js';
import { bad } from './rules.js';
import { ownedSite } from './store.js';
import { guardedLookup, ipAllowed } from '../engines/broken-links-guard.js';
import { unseal } from '../vault.js';
import * as dnsProviders from '../crm/dns-providers.js'; // Batch R2 GHL-129: the same add-missing-only DNS push the sending domains use

export const MAX_DOMAINS_PER_PROJECT = 10;
export const TXT_PREFIX = 'rankhub-verify=';
export const appHost = () => { try { return new URL(config.appUrl).hostname.toLowerCase(); } catch { return ''; } };

export function cleanDomain(v) {
  let s = String(v ?? '').trim().toLowerCase();
  s = s.replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.$/, '');
  if (!s || s.length > 190) bad('Enter a domain like www.example.com');
  if (net.isIP(s) || /^\[/.test(s)) bad('Use a domain name, not an IP address');
  if (!/^(?=.{4,190}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/.test(s)) bad('Enter a domain like www.example.com');
  if (/\.(local|localhost|internal|lan|home|test|invalid|example)$/.test(s) || s === 'localhost') bad('That domain cannot be used');
  const own = appHost();
  if (own && (s === own || s.endsWith(`.${own}`) || own.endsWith(`.${s}`))) bad('That is RankHub\'s own domain. Use a domain you own');
  return s;
}
export const domainKind = (d) => (d.split('.').length <= 2 || /\.(co|com|org|net|ac|gov)\.[a-z]{2}$/.test(d) && d.split('.').length <= 3 ? 'root' : 'subdomain');
export const txtName = (d) => `_rankhub.${d}`;
export const txtValue = (token) => `${TXT_PREFIX}${token}`;

export async function listDomains(scope) {
  const rows = await q('SELECT d.*, s.name AS site_name, s.slug AS site_slug FROM site_domains d LEFT JOIN site_sites s ON s.id=d.site_id AND s.workspace_id=d.workspace_id WHERE d.workspace_id=? AND d.project_id=? ORDER BY d.id DESC LIMIT 100', [scope.workspaceId, scope.projectId]);
  return rows.map((d) => ({ ...d, txt_name: txtName(d.domain), txt_value: txtValue(d.verify_token), host_target: appHost() }));
}
export async function addDomain(scope, input) {
  const domain = cleanDomain(input.domain);
  return tx(async (db) => {
    const n = Number((await db.get('SELECT COUNT(*) AS n FROM site_domains WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= MAX_DOMAINS_PER_PROJECT) fail(400, `Use up to ${MAX_DOMAINS_PER_PROJECT} domains per project`);
    let siteId = null;
    if (input.site_id) siteId = (await ownedSite(scope, input.site_id, db)).id;
    const token = crypto.randomBytes(16).toString('hex');
    try {
      const r = await db.run('INSERT INTO site_domains (workspace_id, project_id, site_id, domain, kind, verify_token) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, siteId, domain, domainKind(domain), token]);
      await activity(db, scope, 'site.domain_added', r.insertId, domain);
      return { id: r.insertId, domain, txt_name: txtName(domain), txt_value: txtValue(token) };
    } catch (e) { if (e.code === 'ER_DUP_ENTRY') fail(409, 'That domain is already connected to a RankHub account'); throw e; }
  });
}
export async function assignDomain(scope, input) {
  return tx(async (db) => {
    const d = await db.get('SELECT id, domain FROM site_domains WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.domain_id, 'Domain'), scope.workspaceId, scope.projectId]);
    if (!d) fail(404, 'Domain not found');
    const siteId = input.site_id ? (await ownedSite(scope, input.site_id, db)).id : null;
    await db.run('UPDATE site_domains SET site_id=?, portal=0 WHERE id=? AND workspace_id=? AND project_id=?', [siteId, d.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.domain_assigned', d.id, `${d.domain} -> ${siteId ?? 'none'}`);
    return { id: d.id };
  });
}
// S-086 (Batch P, flag CRM_MEMBERS_PORTAL_DOMAIN): assign a verified domain to the project's member portal instead of a
// site. One domain serves one thing: assigning it to the portal clears its site, and assignDomain clears the portal.
// Portal links are then built on this domain (src/memberships/welcome.js portalBase); the /share/member routes answer
// on any host, so the domain serves the portal as soon as its DNS points here.
export async function assignPortalDomain(scope, input) {
  if (!config.crm.membersPortalDomain) fail(403, 'Portal domains are not turned on for this install.');
  return tx(async (db) => {
    const d = await db.get('SELECT id, domain, status FROM site_domains WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.domain_id, 'Domain'), scope.workspaceId, scope.projectId]);
    if (!d) fail(404, 'Domain not found');
    if (input.portal !== false && d.status !== 'verified') fail(409, 'Verify the domain first, then assign it to the portal');
    await db.run('UPDATE site_domains SET portal=?, site_id=IF(?=1, NULL, site_id) WHERE id=? AND workspace_id=? AND project_id=?', [input.portal === false ? 0 : 1, input.portal === false ? 0 : 1, d.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.domain_portal', d.id, `${d.domain} -> ${input.portal === false ? 'none' : 'member portal'}`);
    return { id: d.id, portal: input.portal === false ? 0 : 1 };
  });
}
export async function portalDomainForProject(scope) {
  if (!config.crm.membersPortalDomain) return null;
  const d = await one("SELECT domain FROM site_domains WHERE workspace_id=? AND project_id=? AND portal=1 AND status='verified' ORDER BY id LIMIT 1", [scope.workspaceId, scope.projectId]);
  return d ? d.domain : null;
}
export async function removeDomain(scope, input) {
  const r = await q('DELETE FROM site_domains WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.domain_id, 'Domain'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Domain not found');
  return { removed: true };
}

// DNS check. `resolver` is injected so tests never touch the network.
export async function verifyDomain(scope, input, { resolver = dns, tlsProbe = probeTls } = {}) {
  const d = await one('SELECT * FROM site_domains WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.domain_id, 'Domain'), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Domain not found');
  let status = 'pending'; let detail = '';
  try {
    const records = (await resolver.resolveTxt(txtName(d.domain))).map((parts) => parts.join(''));
    if (records.includes(txtValue(d.verify_token))) { status = 'verified'; detail = 'TXT record found'; }
    else detail = records.length ? 'A TXT record exists at that name but with a different value' : 'No TXT record found yet';
  } catch (e) {
    detail = e.code === 'ENOTFOUND' || e.code === 'ENODATA' ? 'No TXT record found yet. DNS changes can take a while' : `DNS lookup failed: ${String(e.code || e.message).slice(0, 80)}`;
  }
  let ssl = d.ssl_status;
  if (status === 'verified') {
    const probe = await tlsProbe(d.domain).catch(() => ({ ok: false, reason: 'no TLS answer' }));
    ssl = probe.ok ? 'active' : 'pending';
    if (!probe.ok) detail += `; HTTPS not ready (${probe.reason})`;
  }
  await q('UPDATE site_domains SET status=?, ssl_status=?, last_check_at=CURRENT_TIMESTAMP(3), last_check_detail=?, verified_at=IF(?=\'verified\', COALESCE(verified_at, CURRENT_TIMESTAMP(3)), NULL) WHERE id=? AND workspace_id=? AND project_id=?', [status, ssl, detail.slice(0, 300), status, d.id, scope.workspaceId, scope.projectId]);
  return { status, ssl_status: ssl, detail };
}
// Batch R2 GHL-129: "Add the records for me" — create this domain's proof TXT (and, for a subdomain, its CNAME to
// RankHub) at the workspace's connected DNS host, through the same provider push as the sending domains
// (dns-providers: a record already there is left alone, a conflicting one is never changed). A root domain's
// address record is an A record to the server's address, which RankHub does not invent: it is reported as a
// by-hand step. Off unless CRM_DNS_AUTOSETUP is on and a DNS host is connected (the sender setup).
export async function addRecordsForMe(scope, input) {
  // The tool gates this action to owners/admins (ADMIN_ACTIONS in crm-sites-builder), the same gate as add-domain.
  if (!config.crm?.dnsAutosetup) fail(409, 'Automatic DNS setup is off on this server (CRM_DNS_AUTOSETUP is not set). Add the records by hand from the list.');
  const d = await one('SELECT * FROM site_domains WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.domain_id, 'Domain'), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Domain not found');
  const conn = await one('SELECT * FROM crm_dns_connections WHERE workspace_id=?', [scope.workspaceId]);
  if (!conn) fail(400, 'Connect your DNS host first (Email > Sending domains > DNS setup)');
  let token = '';
  try { token = unseal(conn.secret, `crm_dns_connection:${scope.workspaceId}`)?.api_token || ''; } catch { token = ''; }
  if (!token) fail(400, 'The saved DNS token cannot be read. Save it again.');
  const records = [{ key: 'verify', label: 'Ownership proof', type: 'TXT', name: txtName(d.domain), value: txtValue(d.verify_token) }];
  if (domainKind(d.domain) === 'subdomain') records.push({ key: 'address', label: 'Points at RankHub', type: 'CNAME', name: d.domain, value: appHost() });
  const results = await dnsProviders.pushRecords(dnsProviders.adapterFor(conn, token), String(conn.zone_name), records);
  if (domainKind(d.domain) === 'root') results.push({ key: 'address', label: 'Points at RankHub', type: 'A', name: d.domain, state: 'skipped', detail: 'A root domain points with an A record to the server address; add that one by hand' });
  await q('INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, scope.userId ?? null, 'site.domain_dns_pushed', d.id, `${d.domain}: ${results.filter((r) => r.state === 'created').length} created`]);
  return { domain: d.domain, results, created: results.filter((r) => r.state === 'created').length };
}

export function probeTls(host, { timeoutMs = 6000 } = {}) {
  return new Promise((resolve) => {
    if (net.isIP(host) && !ipAllowed(host)) { resolve({ ok: false, reason: 'refused: private or internal address' }); return; } // an IP literal skips the lookup, so it is checked here
    // Normal certificate checking: a connection that completes means a trusted certificate that matches the name.
    // W2.5: the name is resolved through the network guard, so a domain pointing at a private or internal address is never connected to.
    const s = tls.connect({ host, servername: host, port: 443, timeout: timeoutMs, lookup: guardedLookup() }, () => { s.end(); resolve({ ok: true, reason: '' }); });
    s.on('error', (e) => resolve({ ok: false, reason: String(e.code || e.message).slice(0, 60) }));
    s.on('timeout', () => { s.destroy(); resolve({ ok: false, reason: 'timed out' }); });
  });
}

// Public lookups. The host header decides which site answers, so only a verified domain with a site assigned qualifies.
export async function siteForHost(host) {
  const h = String(host || '').toLowerCase().replace(/:\d+$/, '');
  if (!h || h === appHost() || !/^[a-z0-9.-]+$/.test(h)) return null;
  return one(`SELECT s.* FROM site_domains d JOIN site_sites s ON s.id=d.site_id AND s.workspace_id=d.workspace_id AND s.project_id=d.project_id
    WHERE d.domain=? AND d.status='verified' AND s.archived_at IS NULL`, [h]);
}
export async function domainAllowed(host) {
  const h = String(host || '').toLowerCase();
  if (!/^[a-z0-9.-]{4,190}$/.test(h)) return false;
  return !!await one("SELECT id FROM site_domains WHERE domain=? AND status='verified'", [h]);
}
