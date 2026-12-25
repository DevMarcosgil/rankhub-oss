// Sender setup, W2.4 (migration 357): the opt-out line and sender name added to texts (D-A1-104) and the sending-domain DNS records
// created at the DNS host (GHL-132, Cloudflare, behind CRM_DNS_AUTOSETUP=1, default off). Rules first (pure), then the stores.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { seal, unseal } from '../vault.js';
import { fail, idOf } from './store.js';
import { listDomains } from './email-health.js';
import * as dnsProviders from './dns-providers.js'; // Batch R2 GHL-132: the DNS push runs through a provider adapter (Cloudflare or Hostinger)

const clean = (v, n) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const flag = (v) => ['1', 'true', 'on', 'yes', 1, true].includes(v);
const ownerOnly = (scope) => { if (!['owner', 'admin'].includes(scope.role)) fail(403, 'Only an owner or admin can change this.'); };

// ---------------------------------------------------------------------------------------------------------- SMS opt-out line (pure)
export const DEFAULT_OPTOUT = 'Reply STOP to opt out.';
const STOP = /\bstop\b/i;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 .&',-]{0,39}$/;
export function cleanSmsSettings(input = {}) {
  const optout = clean(input.optout_text ?? DEFAULT_OPTOUT, 160);
  const name = clean(input.sender_name, 40);
  if (optout && !STOP.test(optout)) return { error: 'The opt-out line has to tell people to reply STOP' };
  if (name && !NAME.test(name)) return { error: 'The sender name can use letters, numbers, spaces and . & \' , - (up to 40 characters)' };
  return { value: { enabled: flag(input.enabled) ? 1 : 0, optout_text: optout, sender_name: name, first_only: flag(input.first_only) ? 1 : 0 } };
}
/**
 * The text that goes out: "Sender: message" then the opt-out line. Nothing is added when the message already asks people to reply STOP
 * or already starts with the sender name, and with "first text only" the line goes on a contact's first text and not the later ones.
 */
export function composeSms(body, settings, { first = true } = {}) {
  const text = String(body ?? '');
  if (!settings || !Number(settings.enabled)) return text;
  let out = text;
  const name = String(settings.sender_name || '').trim();
  if (name && !out.toLowerCase().startsWith(name.toLowerCase())) out = `${name}: ${out}`;
  const line = String(settings.optout_text || '').trim();
  if (line && !STOP.test(text) && (!Number(settings.first_only) || first)) out = `${out}\n${line}`;
  return out;
}
export async function smsSettings(workspaceId, db = null) {
  const sql = 'SELECT enabled, optout_text, sender_name, first_only FROM crm_sms_compliance WHERE workspace_id=?';
  const r = db ? await db.get(sql, [workspaceId]) : await one(sql, [workspaceId]);
  return r || { enabled: 0, optout_text: DEFAULT_OPTOUT, sender_name: '', first_only: 0 };
}
export async function saveSmsSettings(scope, input) {
  ownerOnly(scope);
  const c = cleanSmsSettings(input);
  if (c.error) fail(400, c.error);
  const v = c.value;
  await q('INSERT INTO crm_sms_compliance (workspace_id, enabled, optout_text, sender_name, first_only) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE enabled=VALUES(enabled), optout_text=VALUES(optout_text), sender_name=VALUES(sender_name), first_only=VALUES(first_only)', [scope.workspaceId, v.enabled, v.optout_text, v.sender_name, v.first_only]);
  return v;
}
/** Is this the contact's first text? (No earlier outbound text sent or sending in the thread.) */
export async function isFirstText(db, workspaceId, conversationId, exceptId) {
  const r = await db.get("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND conversation_id=? AND direction='outbound' AND channel='sms' AND status IN ('sending','sent') AND id<>?", [workspaceId, conversationId, exceptId]);
  return Number(r.n) === 0;
}

// ---------------------------------------------------------------------------------------------------------- DNS auto-setup (Cloudflare)
export const dnsOn = () => !!config.crm?.dnsAutosetup;
const CF = 'https://api.cloudflare.com/client/v4';
const binding = (workspaceId) => `crm_dns_connection:${workspaceId}`;
let testHttp = null; // tests: setHttp(fake) so nothing reaches Cloudflare
export function setHttp(fn) { testHttp = fn || null; dnsProviders.setHttp(fn); }
const httpFor = () => testHttp || fetch;

async function cf(token, path, { method = 'GET', body } = {}) {
  const res = await httpFor()(`${CF}${path}`, { method, headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.success === false) throw new Error(String(j.errors?.[0]?.message || `request failed (${res.status})`).slice(0, 200));
  return j;
}
function tokenOf(row, workspaceId) {
  try { return unseal(row.secret, binding(workspaceId))?.api_token || ''; } catch { return ''; }
}
export async function dnsStatus(scope) {
  const r = await one('SELECT provider, zone_id, zone_name, status, last_error, last_run_json, updated_at FROM crm_dns_connections WHERE workspace_id=?', [scope.workspaceId]);
  if (!r) return { connected: false, enabled: dnsOn() };
  return { connected: true, enabled: dnsOn(), provider: r.provider, zone_name: r.zone_name, zone_id: `…${String(r.zone_id).slice(-4)}`, status: r.status, last_error: r.last_error, updated_at: r.updated_at, last_run: (() => { try { return JSON.parse(r.last_run_json); } catch { return null; } })() };
}
export async function saveDnsConnection(scope, input) {
  ownerOnly(scope);
  if (!dnsOn()) fail(409, 'Automatic DNS setup is off on this server (CRM_DNS_AUTOSETUP is not set). Add the records by hand from the list.');
  const token = String(input.api_token || '').trim();
  // Batch R2 GHL-132: a second host, Hostinger, whose zone is the domain name itself (no zone id). Cloudflare stays the default.
  if (String(input.provider || 'cloudflare') === 'hostinger') {
    const zone = String(input.zone_name || input.zone_id || '').trim().toLowerCase().replace(/\.$/, '');
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) fail(400, 'Paste a Hostinger API token that can edit DNS for this domain');
    if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(zone)) fail(400, 'Enter the domain name the DNS zone belongs to, like example.com');
    try { await dnsProviders.hostingerZone(token, zone); } catch (e) { fail(400, `Hostinger did not accept these details: ${e.message}`); }
    await q("INSERT INTO crm_dns_connections (workspace_id, provider, zone_id, zone_name, secret, status, last_error, updated_by) VALUES (?,'hostinger','',?,?,'ok','',?) ON DUPLICATE KEY UPDATE provider=VALUES(provider), zone_id=VALUES(zone_id), zone_name=VALUES(zone_name), secret=VALUES(secret), status='ok', last_error='', updated_by=VALUES(updated_by)",
      [scope.workspaceId, zone, JSON.stringify(seal({ api_token: token }, binding(scope.workspaceId))), scope.userId ?? null]);
    return { connected: true, provider: 'hostinger', zone_name: zone };
  }
  const zone = String(input.zone_id || '').trim().toLowerCase();
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) fail(400, 'Paste a Cloudflare API token that can edit DNS for this zone');
  if (!/^[a-f0-9]{32}$/.test(zone)) fail(400, 'The zone ID is the 32-character value on the zone overview page');
  let info;
  try { info = (await cf(token, `/zones/${zone}`)).result; } catch (e) { fail(400, `Cloudflare did not accept these details: ${e.message}`); }
  await q("INSERT INTO crm_dns_connections (workspace_id, provider, zone_id, zone_name, secret, status, last_error, updated_by) VALUES (?,'cloudflare',?,?,?,'ok','',?) ON DUPLICATE KEY UPDATE zone_id=VALUES(zone_id), zone_name=VALUES(zone_name), secret=VALUES(secret), status='ok', last_error='', updated_by=VALUES(updated_by)",
    [scope.workspaceId, zone, String(info?.name || '').toLowerCase().slice(0, 253), JSON.stringify(seal({ api_token: token }, binding(scope.workspaceId))), scope.userId ?? null]);
  return { connected: true, zone_name: String(info?.name || '') };
}
export async function removeDnsConnection(scope) {
  ownerOnly(scope);
  await q('DELETE FROM crm_dns_connections WHERE workspace_id=?', [scope.workspaceId]);
  return { connected: false };
}
/** Create the missing records of one sending domain at the DNS host. Never edits or deletes a record that is already there. */
export async function pushDomainRecords(scope, input) {
  ownerOnly(scope);
  if (!dnsOn()) fail(409, 'Automatic DNS setup is off on this server (CRM_DNS_AUTOSETUP is not set).');
  const row = await one('SELECT * FROM crm_dns_connections WHERE workspace_id=?', [scope.workspaceId]);
  if (!row) fail(400, 'Connect your DNS host first');
  const token = tokenOf(row, scope.workspaceId);
  if (!token) fail(400, 'The saved DNS token cannot be read. Save it again.');
  const domain = (await listDomains(scope)).find((d) => d.id === Number(idOf(input.domain_id, 'Domain')));
  if (!domain) fail(404, 'Domain not found');
  // Batch R2 GHL-132: the push runs through the saved connection's provider adapter; the add-missing-only rules are dns-providers'.
  const results = await dnsProviders.pushRecords(dnsProviders.adapterFor(row, token), String(row.zone_name), domain.records.filter((r) => r.key !== 'mx'));
  const failed = results.some((r) => r.state === 'error');
  await q('UPDATE crm_dns_connections SET last_run_json=?, status=?, last_error=? WHERE workspace_id=?', [JSON.stringify({ domain: domain.domain, at: new Date().toISOString(), results }), failed ? 'error' : 'ok', failed ? results.find((r) => r.state === 'error').detail : '', scope.workspaceId]);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'email.dns_pushed',?,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, domain.id, `${domain.domain}: ${results.filter((r) => r.state === 'created').length} created`]);
  return { domain: domain.domain, results, created: results.filter((r) => r.state === 'created').length };
}
