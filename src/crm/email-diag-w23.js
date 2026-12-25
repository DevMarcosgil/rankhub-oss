// Email diagnostics, system email wording, block library, brand kit from a web page and Google Postmaster Tools, W2.3 (GHL parity; migration 356).
// DNS lookups only, each with a timeout. A web page is read through the shared network guard (src/util/safe-fetch.js). Google is called only on the two
// fixed Google hosts, and only when CRM_POSTMASTER=1. Nothing here mails a customer.
import dns from 'node:dns';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { seal, unseal } from '../vault.js';
import { fail, str, idOf } from './store.js';
import { emailSettings, fromAddress } from './email-out.js';
import { deliverability } from './email-health.js';
import { readCampaign, appendRawBlock } from './email-templates.js';
import { parseBlocks, readBlocks, escapeHtml } from './email-builder.js';
import { saveBoard } from './brand-boards.js';
import * as R from './email-rules-w23.js';

const flag = (v) => (['1', 'true', 'on', true, 1].includes(v) ? 1 : 0);
const withTimeout = (p, ms = 4000) => { let t; return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), ms); })]).finally(() => clearTimeout(t)); };
const domainOfAddr = (a) => String(a || '').slice(String(a || '').lastIndexOf('@') + 1).toLowerCase();

// ---------------------------------------------------------------- diagnostics (D-A1-117)
// Which mail server addresses this workspace sends from: its own SMTP providers and the server mailbox. Mailgun and similar services send from their own
// pool, which is not ours to look up, and the page says so.
async function sendingHosts(workspaceId) {
  const rows = await q("SELECT host, kind FROM crm_email_providers WHERE workspace_id=? AND enabled=1 AND kind='smtp'", [workspaceId]);
  const hosts = rows.map((r) => String(r.host).toLowerCase());
  if (config.smtp?.host) hosts.push(String(config.smtp.host).toLowerCase());
  return [...new Set(hosts)].slice(0, 4);
}
export async function runDiagnostics(scope, { resolve4 = (n) => dns.promises.resolve4(n), now = new Date() } = {}) {
  const s = await emailSettings(scope.workspaceId);
  const hosts = await sendingHosts(scope.workspaceId);
  const ips = [];
  for (const h of hosts) { try { for (const ip of (await withTimeout(resolve4(h))).slice(0, 2)) ips.push(ip); } catch { /* an unresolvable host is shown as having no address */ } }
  const doms = (await q('SELECT domain FROM crm_sending_domains WHERE workspace_id=? ORDER BY domain LIMIT 4', [scope.workspaceId])).map((r) => r.domain);
  const from = fromAddress(s);
  if (from && !doms.includes(domainOfAddr(from)) && doms.length < 4) doms.push(domainOfAddr(from));
  const lists = await R.runBlocklists({ ips: [...new Set(ips)], domains: [...new Set(doms)].filter(Boolean), resolve4 });
  // A sample message built the way the sender builds one, so the header rules run on what would really go out.
  const host = domainOfAddr(from) || 'example.com';
  const headers = [['From', from || ''], ['To', 'recipient@example.com'], ['Subject', 'Sample subject'], ['Date', now.toUTCString()], ['Message-ID', `<rh.0.sample@${host}>`],
    ['List-Unsubscribe', `<${config.appUrl}/u/0.sample>`], ['MIME-Version', '1.0']];
  const header = R.checkHeaders(headers, { marketing: true });
  const result = { checked_at: now.toISOString(), hosts, ips: [...new Set(ips)], blocklists: lists, headers: header, sample: headers.map(([k, v]) => ({ name: k, value: v })),
    note: hosts.length ? '' : 'No SMTP server of your own is set up, so there is no sending address to look up. Services such as Mailgun send from their own addresses.' };
  await q('INSERT INTO crm_email_diag (workspace_id, kind, result) VALUES (?,?,?) ON DUPLICATE KEY UPDATE result=VALUES(result), checked_at=CURRENT_TIMESTAMP(3)', [scope.workspaceId, 'check', JSON.stringify(result).slice(0, 60000)]);
  return result;
}
export async function readDiagnostics(scope) {
  const r = await one("SELECT result, checked_at FROM crm_email_diag WHERE workspace_id=? AND kind='check'", [scope.workspaceId]);
  if (!r) return null;
  try { return JSON.parse(r.result); } catch { return null; }
}

// ---------------------------------------------------------------- reputation and rate-limit status (D-A5-065)
export async function reputationStatus(scope, { now = new Date() } = {}) {
  const d = await deliverability(scope, { now });
  const since = new Date(now.getTime() - 7 * 86400000).toISOString().slice(0, 19).replace('T', ' ');
  const failures = await q("SELECT delivery_error FROM crm_messages WHERE workspace_id=? AND project_id=? AND channel='email' AND direction='outbound' AND status='failed' AND updated_at>=? ORDER BY id DESC LIMIT 300", [scope.workspaceId, scope.projectId, since]);
  const throttled = failures.filter((f) => R.isThrottleReason(f.delivery_error)).length;
  const capped = Number((await one("SELECT COUNT(*) AS n FROM crm_messages WHERE workspace_id=? AND project_id=? AND channel='email' AND status='queued' AND (blocked_reason LIKE 'Daily email limit%' OR blocked_reason LIKE 'Warmup limit%')", [scope.workspaceId, scope.projectId])).n);
  const s = await emailSettings(scope.workspaceId);
  const first = d.domains.find((x) => x.checks) || null;
  const auth = first ? { spf: first.checks.spf?.ok ?? null, dkim: first.checks.dkim?.ok ?? null, dmarc: first.checks.dmarc?.ok ?? null } : {};
  const diag = await readDiagnostics(scope);
  const pm = await postmasterState(scope);
  const status = R.throttleStatus({ bounceRate: d.stats.attempts >= 1 ? d.stats.rate : null, attempts: d.stats.attempts, throttled, capped, cap: s.email_daily_cap, paused: d.paused, listed: diag?.blocklists?.listed || 0, auth, postmaster: pm.snapshot });
  return { ...status, bounce: { attempts: d.stats.attempts, hard: d.stats.hard, rate: d.stats.rate }, throttled, capped, daily_cap: s.email_daily_cap, paused: d.paused, suspended_until: d.suspended_until, blocklists: diag?.blocklists || null, blocklists_checked_at: diag?.checked_at || null, auth, postmaster: pm.snapshot };
}

// ---------------------------------------------------------------- Google Postmaster Tools (D-A2-045)
let pmFetch = null;
export function setPostmasterFetch(fn) { pmFetch = fn || null; }
const pmBinding = (workspaceId) => `crm_postmaster:${workspaceId}`;
export const postmasterOn = () => !!config.crm?.postmasterEnabled;
export async function postmasterState(scope) {
  const r = await one('SELECT domain, last_status, last_error, last_checked_at, snapshot, (secret IS NOT NULL) AS has_secret FROM crm_postmaster WHERE workspace_id=?', [scope.workspaceId]);
  let snapshot = null; try { snapshot = r?.snapshot ? JSON.parse(r.snapshot) : null; } catch { snapshot = null; }
  return { enabled: postmasterOn(), connected: !!(r && Number(r.has_secret)), domain: r?.domain || '', last_status: r?.last_status || 'untested', last_error: r?.last_error || '', last_checked_at: r?.last_checked_at || null, snapshot };
}
// The owner brings their own Google OAuth client and a refresh token with the postmaster.readonly scope. RankHub holds no Google key of its own for this.
export async function savePostmaster(scope, input) {
  if (!postmasterOn()) fail(409, 'Google Postmaster Tools is switched off on this server (CRM_POSTMASTER).');
  const domain = R.cleanDomain(input.domain);
  const cid = String(input.client_id ?? '').trim(); const secret = String(input.client_secret ?? '').trim(); const refresh = String(input.refresh_token ?? '').trim();
  const have = await one('SELECT secret FROM crm_postmaster WHERE workspace_id=?', [scope.workspaceId]);
  if (!have?.secret && (!cid || !secret || !refresh)) fail(400, 'Enter the OAuth client id, client secret and refresh token');
  for (const [v, label] of [[cid, 'client id'], [secret, 'client secret'], [refresh, 'refresh token']]) if (v && (v.length > 600 || /\s/.test(v))) fail(400, `The ${label} looks wrong`);
  if (cid && secret && refresh) await q(`INSERT INTO crm_postmaster (workspace_id, domain, secret, last_status, last_error, updated_by) VALUES (?,?,?,'untested','',?)
    ON DUPLICATE KEY UPDATE domain=VALUES(domain), secret=VALUES(secret), last_status='untested', last_error='', updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)`,
  [scope.workspaceId, domain, JSON.stringify(seal({ cid, secret, refresh }, pmBinding(scope.workspaceId))), scope.userId ?? null]);
  else await q('UPDATE crm_postmaster SET domain=?, last_status=\'untested\', updated_by=? WHERE workspace_id=?', [domain, scope.userId ?? null, scope.workspaceId]);
  return { domain, connected: true };
}
export async function disconnectPostmaster(scope) {
  await q('DELETE FROM crm_postmaster WHERE workspace_id=?', [scope.workspaceId]);
  return { disconnected: true };
}
export async function checkPostmaster(scope) {
  if (!postmasterOn()) fail(409, 'Google Postmaster Tools is switched off on this server (CRM_POSTMASTER).');
  const row = await one('SELECT domain, secret FROM crm_postmaster WHERE workspace_id=?', [scope.workspaceId]);
  if (!row?.secret) fail(409, 'Connect Google Postmaster Tools first');
  const f = pmFetch || fetch;
  const record = async (status, error, snapshot = null) => q('UPDATE crm_postmaster SET last_status=?, last_error=?, last_checked_at=CURRENT_TIMESTAMP, snapshot=COALESCE(?, snapshot) WHERE workspace_id=?', [status, String(error || '').slice(0, 250), snapshot ? JSON.stringify(snapshot) : null, scope.workspaceId]);
  let creds;
  try { creds = unseal(JSON.parse(row.secret), pmBinding(scope.workspaceId)); } catch { await record('error', 'The saved credentials could not be read. Connect again.'); fail(502, 'The saved credentials could not be read. Connect again.'); }
  try {
    const tok = await f(R.POSTMASTER_TOKEN_URL, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000), headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: creds.cid, client_secret: creds.secret, refresh_token: creds.refresh, grant_type: 'refresh_token' }).toString() });
    const tj = await tok.json().catch(() => ({}));
    if (!tok.ok || !tj.access_token) { await record('error', 'Google refused the credentials'); fail(502, 'Google refused the credentials. Make a new refresh token with the postmaster.readonly scope.'); }
    const res = await f(`https://${R.POSTMASTER_HOST}/v1/domains/${encodeURIComponent(row.domain)}/trafficStats?pageSize=1`, { redirect: 'error', signal: AbortSignal.timeout(15000), headers: { Authorization: `Bearer ${tj.access_token}` } });
    if (res.status === 404 || res.status === 403) { await record('error', 'Domain not verified in Postmaster Tools'); fail(404, 'Google has no data for that domain. Verify it in Postmaster Tools first.'); }
    if (!res.ok) { await record('error', `Google answered ${res.status}`); fail(502, `Google answered ${res.status}.`); }
    const snap = R.mapPostmaster(await res.json());
    await record('ok', '', snap);
    return snap;
  } catch (e) { if (e.crm) throw e; await record('error', 'Google could not be reached'); fail(502, 'Google could not be reached. Try again later.'); }
}

// ---------------------------------------------------------------- system email wording (D-A1-123)
export async function listSystemEmails(scope) {
  const rows = await q('SELECT tmpl_key, subject, body, updated_at FROM crm_system_templates WHERE workspace_id=?', [scope.workspaceId]);
  const by = new Map(rows.map((r) => [r.tmpl_key, r]));
  return {
    editable: Object.entries(R.SYSTEM_EMAILS).map(([key, d]) => {
      const saved = by.get(key);
      return { key, label: d.label, when: d.when, vars: d.vars, required: d.required, security: R.SECURITY_LINE[key], subject: saved?.subject || d.subject, body: saved?.body || d.body, customised: !!saved, default_subject: d.subject, default_body: d.body, updated_at: saved?.updated_at || null };
    }),
    fixed: R.FIXED_EMAILS,
  };
}
export async function saveSystemEmail(scope, input) {
  const key = String(input.key || '');
  const t = R.cleanSystemTemplate(key, input);
  await q('INSERT INTO crm_system_templates (workspace_id, tmpl_key, subject, body, updated_by) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE subject=VALUES(subject), body=VALUES(body), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)', [scope.workspaceId, key, t.subject, t.body, scope.userId ?? null]);
  return { key, subject: t.subject };
}
export async function resetSystemEmail(scope, input) {
  const key = String(input.key || '');
  if (!R.SYSTEM_EMAILS[key]) fail(404, 'That system email cannot be edited');
  await q('DELETE FROM crm_system_templates WHERE workspace_id=? AND tmpl_key=?', [scope.workspaceId, key]);
  return { key, reset: true };
}
const SAMPLE = { link: 'https://example.com/sign-in-link', code: '123456', expires: '30 minutes' };
export function previewSystemEmail(input) {
  const key = String(input.key || '');
  if (!R.SYSTEM_EMAILS[key]) fail(404, 'That system email cannot be edited');
  const t = R.cleanSystemTemplate(key, input);
  return R.renderSystemEmail(key, t, SAMPLE);
}
const linkify = (s) => escapeHtml(s).replace(/https?:\/\/[^\s<]+/g, (u) => `<a href="${u}">${u}</a>`);
// What a system email says for this workspace: its saved wording (or the default) with the fixed security sentence last; with a default brand
// board that has a logo, an HTML copy with the logo on top. `workspaceId` may be null (no workspace known): defaults apply.
export async function systemEmail(workspaceId, key, vars = {}) {
  const def = R.SYSTEM_EMAILS[key];
  if (!def) throw new Error(`unknown system email ${key}`);
  let saved = null; let logo = null;
  if (workspaceId) {
    try {
      saved = await one('SELECT subject, body FROM crm_system_templates WHERE workspace_id=? AND tmpl_key=?', [workspaceId, key]);
      logo = await one("SELECT logo_url, logo_alt FROM crm_brand_boards WHERE workspace_id=? AND is_default=1 AND status='active' AND logo_url<>'' ORDER BY updated_at DESC LIMIT 1", [workspaceId]);
    } catch { saved = null; logo = null; } // a database hiccup must never stop a password reset: the defaults go out
  }
  const out = R.renderSystemEmail(key, saved, vars);
  if (logo && /^https?:\/\//i.test(logo.logo_url)) out.html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5"><p><img src="${escapeHtml(logo.logo_url)}" alt="${escapeHtml(logo.logo_alt || '')}" style="max-width:200px;height:auto;border:0"></p>${out.text.split(/\n\s*\n/).map((p) => `<p>${linkify(p).replace(/\n/g, '<br>')}</p>`).join('')}</div>`;
  return out;
}

// ---------------------------------------------------------------- block library (GHL-291)
export async function listSavedBlocks(scope) {
  const rows = await q('SELECT id, name, block, created_at FROM crm_saved_blocks WHERE workspace_id=? AND project_id=? ORDER BY name LIMIT 100', [scope.workspaceId, scope.projectId]);
  return rows.map((r) => { let b = null; try { b = JSON.parse(r.block); } catch { b = null; } return { id: Number(r.id), name: r.name, type: b?.type || '', created_at: r.created_at }; });
}
async function blocksOf(scope, input) {
  if (input.target === 'template') {
    const t = await one('SELECT blocks FROM crm_email_templates WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.template_id, 'Template'), scope.workspaceId, scope.projectId]);
    if (!t) fail(404, 'Template not found');
    return readBlocks(t.blocks);
  }
  return (await readCampaign(scope, input.campaign_id)).blocks;
}
export async function saveBlockToLibrary(scope, input) {
  const name = str(input.name, { max: 80, min: 1, label: 'Name' });
  const blocks = await blocksOf(scope, input);
  const i = Number(input.index);
  if (!Number.isInteger(i) || i < 0 || i >= blocks.length) fail(400, 'Block not found');
  const n = Number((await one('SELECT COUNT(*) AS n FROM crm_saved_blocks WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
  if (n >= 100) fail(400, 'Use up to 100 saved blocks');
  try {
    const r = await q('INSERT INTO crm_saved_blocks (workspace_id, project_id, name, block, created_by) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, JSON.stringify(parseBlocks([blocks[i]])[0]), scope.userId ?? null]);
    return { id: Number(r.insertId) };
  } catch (e) { if (e.errno === 1062) fail(409, 'A saved block with that name exists'); throw e; }
}
export async function useSavedBlock(scope, input) {
  const r = await one('SELECT block FROM crm_saved_blocks WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.saved_id, 'Saved block'), scope.workspaceId, scope.projectId]);
  if (!r) fail(404, 'Saved block not found');
  let block; try { block = parseBlocks([JSON.parse(r.block)])[0]; } catch { fail(409, 'That saved block can no longer be read'); }
  return appendRawBlock(scope, input, block);
}
export async function deleteSavedBlock(scope, input) {
  const r = await q('DELETE FROM crm_saved_blocks WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.saved_id, 'Saved block'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Saved block not found');
  return { deleted: true };
}

// ---------------------------------------------------------------- design kit from a web page (GHL-320)
// Reads one page through the network guard (no private addresses, no redirects into them) and fills a draft kit: the most used colours, the logo and
// a second picture, the fonts it names. The owner reviews and activates it; nothing is published.
export async function boardFromSite(scope, input, { fetchPage = null } = {}) {
  const url = String(input.url ?? '').trim();
  if (!/^https?:\/\/[^\s]+$/i.test(url) || url.length > 500) fail(400, 'The address must start with https:// or http://');
  const mod = await import('../engines/content-text.js');
  let page;
  try { page = await (fetchPage || mod.fetchPage)(url); } catch (e) { fail(502, `That page could not be read (${String(e.message || e).slice(0, 120)}).`); }
  const kit = R.kitFromHtml(page.html, page.finalUrl || url);
  const c = kit.colors;
  const fields = { title: kit.title || new URL(url).hostname, status: 'draft', logo_url: kit.logo_url, logo2_url: kit.logo2_url, logo_alt: kit.title.slice(0, 120),
    color_primary: c[0], color_secondary: c[1], color_accent: c[2], custom_colors: c.slice(3, 9).join(','), font_heading: kit.fonts[0], font_body: kit.fonts[1] || kit.fonts[0], font_extra: kit.fonts.slice(2, 5).join(',') };
  const saved = await saveBoard(scope, fields);
  return { id: saved.id, found: { colors: c.length, fonts: kit.fonts.length, logo: !!kit.logo_url, second_logo: !!kit.logo2_url } };
}
