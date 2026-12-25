// Email tracking, compliance and statistics, W2.3 (GHL parity; migration 356).
//   provider webhooks   a signed Mailgun event feeds opens, clicks, bounces, complaints and unsubscribes (D-A1-115)
//   statistics          drill down from a number to the contacts, per-link clicks, a trend, revenue after a click, tag from stats (D-A1-120, D-A5-066, D-A5-068, GHL-301)
//   blocked domains     recipient domains this workspace never mails (D-A1-118)
//   sender              verification by a link sent to the address, and who wins when several From addresses exist (D-A1-119, D-A1-122)
//   per-type domains    marketing, transactional and calendar mail can each use their own sending domain (D-A2-110)
//   topics              a contact can opt out of one kind of email and keep the rest (D-A2-043)
// Nothing here mails a customer. The sender verification email goes only to the address the owner typed.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { seal, unseal } from '../vault.js';
import { consumeRateLimit } from '../security.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { emitEvent } from './events.js';
import { contactOwnSql } from '../field/job-access.js';
import { signalMessageEvent } from './workflow-resume.js';
import { raiseEmailEvent } from './workflow-ingest.js';
import { getToggles, looksLikeBot } from './account-w16.js';
import * as R from './email-rules-w23.js';

const toMysql = (d) => new Date(d).toISOString().slice(0, 19).replace('T', ' ');
const flag = (v) => (['1', 'true', 'on', true, 1].includes(v) ? 1 : 0);
const hookBinding = (workspaceId, id) => `crm_email_provider_hook:${workspaceId}:${id}`;

// ---------------------------------------------------------------- provider webhooks (D-A1-115)
export async function webhookSettings(scope) {
  const rows = await q("SELECT id, label, kind, webhook_token, (webhook_key IS NOT NULL) AS has_key FROM crm_email_providers WHERE workspace_id=? AND kind='mailgun' ORDER BY priority, id LIMIT 20", [scope.workspaceId]);
  return rows.map((r) => ({ id: Number(r.id), label: r.label, has_key: !!Number(r.has_key), url: r.webhook_token ? `${config.appUrl}/hooks/email/${r.webhook_token}` : '' }));
}
// Saves the provider's webhook signing key (sealed; never shown again) and gives it its own address. rotate=1 makes a new address.
export async function saveWebhook(scope, input) {
  const key = String(input.signing_key ?? '').trim();
  if (key && (key.length < 16 || key.length > 200 || /\s/.test(key))) fail(400, 'The signing key looks wrong. Copy the HTTP webhook signing key from your Mailgun account.');
  return tx(async (db) => {
    const p = await db.get("SELECT * FROM crm_email_providers WHERE id=? AND workspace_id=? AND kind='mailgun' FOR UPDATE", [idOf(input.provider_id, 'Provider'), scope.workspaceId]);
    if (!p) fail(404, 'Mailgun provider not found');
    if (!key && !p.webhook_key) fail(400, 'Paste the HTTP webhook signing key from Mailgun');
    let token = p.webhook_token;
    if (!token || flag(input.rotate)) token = crypto.randomBytes(16).toString('hex');
    await db.run('UPDATE crm_email_providers SET webhook_token=? WHERE id=? AND workspace_id=?', [token, p.id, scope.workspaceId]);
    if (key) await db.run('UPDATE crm_email_providers SET webhook_key=? WHERE id=? AND workspace_id=?', [JSON.stringify(seal({ key }, hookBinding(scope.workspaceId, p.id))), p.id, scope.workspaceId]);
    await activity(db, scope, 'email_provider.webhook', p.id, `${p.label}: webhook ${key ? 'key saved' : 'address changed'}`);
    return { id: Number(p.id), url: `${config.appUrl}/hooks/email/${token}` };
  });
}
// One call from the provider. The workspace comes from the provider row the secret address names, never from the body. A call whose
// signature does not verify is refused and touches nothing.
export async function receiveProviderEvent(token, body, { nowMs = Date.now() } = {}) {
  if (!/^[a-f0-9]{32}$/.test(String(token || ''))) return { status: 404, body: { error: 'not_found' } };
  const p = await one("SELECT id, workspace_id, webhook_key FROM crm_email_providers WHERE webhook_token=? AND kind='mailgun' AND enabled=1 AND workspace_id>0", [token]); // the secret address names the provider, and so the workspace
  if (!p || !p.webhook_key) return { status: 404, body: { error: 'not_found' } };
  let key = '';
  try { key = unseal(JSON.parse(p.webhook_key), hookBinding(p.workspace_id, p.id)).key; } catch { return { status: 401, body: { error: 'unauthorized' } }; }
  const v = R.verifyMailgun(key, body?.signature, { nowMs });
  if (!v.ok) return { status: 401, body: { error: 'unauthorized' } };
  // A signature token is good once: the same signed call sent again inside the replay window is refused, whatever it says.
  const seen = await q('INSERT IGNORE INTO crm_email_webhook_tokens (provider_id, workspace_id, token_hash) VALUES (?,?,?)', [p.id, p.workspace_id, R.hashToken(String(body.signature.token))]);
  if (!seen.affectedRows) return { status: 401, body: { error: 'unauthorized' } };
  await q('DELETE FROM crm_email_webhook_tokens WHERE provider_id=? AND workspace_id=? AND seen_at<DATE_SUB(NOW(), INTERVAL 1 DAY)', [p.id, p.workspace_id]);
  const ev = R.mailgunEvent(body);
  if (!ev) return { status: 200, body: { ok: true, ignored: true } };
  const ws = Number(p.workspace_id);
  const msg = ev.messageKey ? await one("SELECT id, project_id, destination, link_urls, status FROM crm_messages WHERE workspace_id=? AND provider_message_id=? AND channel='email' AND direction='outbound'", [ws, ev.messageKey]) : null;
  const ins = await q('INSERT IGNORE INTO crm_email_events (workspace_id, provider_id, event_id, kind, message_id, address) VALUES (?,?,?,?,?,?)', [ws, p.id, ev.id, ev.kind, msg ? msg.id : null, ev.address.slice(0, 254)]);
  if (!ins.affectedRows) return { status: 200, body: { ok: true, duplicate: true } };
  let outcome = 'logged';
  try {
    if (ev.kind === 'opened' && msg) outcome = await openById(msg.id, ev.userAgent) ? 'counted' : 'skipped';
    else if (ev.kind === 'clicked' && msg) outcome = await clickByUrl(msg, ev) ? 'counted' : 'skipped';
    else if ((ev.kind === 'hard_bounce' || ev.kind === 'soft_bounce') && ev.address) {
      const { recordBounce } = await import('./email-health.js');
      const r = await recordBounce({ workspaceId: ws, address: ev.address, messageId: msg?.id, kind: ev.kind === 'hard_bounce' ? 'hard' : 'soft', statusCode: ev.code || '', reason: ev.reason, source: 'webhook' });
      outcome = r.recorded ? 'recorded' : 'no contact';
    } else if (ev.kind === 'complaint' && ev.address) {
      const { recordBounce } = await import('./email-health.js');
      const r = await recordBounce({ workspaceId: ws, address: ev.address, messageId: msg?.id, kind: 'complaint', reason: 'Marked as spam (provider report)', source: 'webhook' });
      outcome = r.recorded ? 'recorded' : 'no contact';
    } else if (ev.kind === 'unsubscribed' && msg) {
      const { unsubscribe, unsubscribeToken } = await import('./email-out.js');
      outcome = (await unsubscribe(unsubscribeToken(msg.id), { reason: 'provider report' })) ? 'unsubscribed' : 'skipped';
    }
  } catch (e) { outcome = 'error'; console.error('provider event failed:', e.message); }
  await q('UPDATE crm_email_events SET outcome=? WHERE workspace_id=? AND provider_id=? AND event_id=?', [outcome, ws, p.id, ev.id]);
  return { status: 200, body: { ok: true } };
}
export async function openById(messageId, userAgent) {
  const m = await one("SELECT workspace_id, sent_at FROM crm_messages WHERE id=? AND workspace_id>0 AND status='sent'", [messageId]);
  if (!m) return false;
  if (userAgent && (await getToggles(m.workspace_id)).bot_detection && looksLikeBot({ userAgent, sentAt: m.sent_at })) return false;
  const r = await q("UPDATE crm_messages SET opened_at=COALESCE(opened_at, CURRENT_TIMESTAMP(3)), open_count=open_count+1 WHERE id=? AND workspace_id=? AND status='sent'", [messageId, m.workspace_id]);
  if (r.affectedRows > 0) { await signalMessageEvent('email_opened', messageId); await raiseEmailEvent('opened', messageId); await autoTag(messageId, 'open'); }
  return r.affectedRows > 0;
}
async function clickByUrl(msg, ev) {
  let links = [];
  try { links = JSON.parse(msg.link_urls || '[]'); } catch { links = []; }
  const i = Array.isArray(links) ? links.findIndex((u) => u === ev.url) : -1;
  const { recordClick } = await import('./click-track.js');
  return (await recordClick(msg.id, { userAgent: ev.userAgent || undefined, linkIndex: i >= 0 ? i : undefined })) !== false;
}
export async function listProviderEvents(scope, { limit = 50 } = {}) {
  return q('SELECT id, provider_id, kind, address, outcome, message_id, created_at FROM crm_email_events WHERE workspace_id=? ORDER BY id DESC LIMIT ?', [scope.workspaceId, Math.min(200, Math.max(1, Number(limit) || 50))]);
}

// ---------------------------------------------------------------- per-link clicks and auto tagging, called from click-track.js (D-A5-068, D-A5-066)
export async function countLink(messageId, linkIndex) {
  if (!Number.isInteger(linkIndex) || linkIndex < 0 || linkIndex > 999) return;
  const m = await one('SELECT workspace_id, project_id, campaign_id FROM crm_messages WHERE id=? AND workspace_id>0', [messageId]);
  if (!m) return;
  await q(`INSERT INTO crm_email_link_clicks (message_id, link_index, workspace_id, project_id, campaign_id, clicks) VALUES (?,?,?,?,?,1)
    ON DUPLICATE KEY UPDATE clicks=clicks+1, last_at=CURRENT_TIMESTAMP(3)`, [messageId, linkIndex, m.workspace_id, m.project_id, m.campaign_id ?? null]);
}
// kind: 'open' | 'click'. The campaign's "tag openers" / "tag clickers" setting adds the tag to the contact and writes a log line.
export async function autoTag(messageId, kind) {
  const m = await one("SELECT m.workspace_id, m.project_id, m.campaign_id, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id WHERE m.id=? AND m.campaign_id IS NOT NULL", [messageId]);
  if (!m) return;
  const t = await one('SELECT open_tag, click_tag FROM crm_campaign_tagging WHERE campaign_id=? AND workspace_id=?', [m.campaign_id, m.workspace_id]);
  const tag = R.tagOk(kind === 'click' ? t?.click_tag : t?.open_tag);
  if (!tag) return;
  await tagContact({ workspaceId: m.workspace_id, projectId: m.project_id, userId: null }, m.contact_id, tag, { campaignId: m.campaign_id, source: kind === 'click' ? 'auto_click' : 'auto_open' });
}
async function tagContact(scope, contactId, tag, { campaignId = null, source }) {
  return tx(async (db) => {
    const r = await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [scope.workspaceId, contactId, tag]);
    if (!r.affectedRows) return false; // already has it
    await db.run('INSERT INTO crm_tag_log (workspace_id, project_id, campaign_id, contact_id, tag, source, user_id) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, campaignId, contactId, tag, source, scope.userId ?? null]);
    await emitEvent(db, scope, 'contact_tag', contactId, { tag, change: 'added' });
    return true;
  });
}

// ---------------------------------------------------------------- statistics: drill-down, per-link, trend, revenue, tagging
async function campaignOf(scope, id) {
  const k = await one('SELECT id, name, channel FROM crm_campaigns WHERE id=? AND workspace_id=? AND project_id=?', [idOf(id, 'Campaign'), scope.workspaceId, scope.projectId]);
  if (!k) fail(404, 'Campaign not found');
  return k;
}
export const DRILL_PAGE = 50;
// The contacts behind one number of a campaign. A login limited to its own contacts (crm.assigned_only) sees only those.
export async function drillDown(scope, input) {
  const k = await campaignOf(scope, input.campaign_id);
  const metric = String(input.metric || '');
  const where = R.drillWhere(metric);
  if (!where) fail(400, `Choose one of: ${Object.keys(R.DRILL_METRICS).join(', ')}`);
  const own = await contactOwnSql(scope, 'c');
  const page = Math.max(1, Math.min(1000, Number(input.page) || 1));
  const base = `FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id JOIN crm_contacts c ON c.id=v.contact_id AND c.workspace_id=m.workspace_id
    WHERE m.campaign_id=? AND m.workspace_id=? AND m.project_id=? AND m.direction='outbound' AND c.deleted_at IS NULL AND (${where})${own.sql}`;
  const args = [k.id, scope.workspaceId, scope.projectId, ...own.args];
  const total = Number((await one(`SELECT COUNT(DISTINCT c.id) AS n ${base}`, args)).n);
  const rows = await q(`SELECT c.id AS contact_id, c.name, c.email, MAX(m.open_count) AS opens, MAX(m.click_count) AS clicks, MAX(m.sent_at) AS sent_at ${base} GROUP BY c.id, c.name, c.email ORDER BY c.name, c.id LIMIT ? OFFSET ?`, [...args, DRILL_PAGE, (page - 1) * DRILL_PAGE]);
  return { campaign_id: Number(k.id), metric, label: R.DRILL_METRICS[metric], total, page, pages: Math.max(1, Math.ceil(total / DRILL_PAGE)), contacts: rows.map((r) => ({ contact_id: Number(r.contact_id), name: r.name, email: r.email, opens: Number(r.opens || 0), clicks: Number(r.clicks || 0), sent_at: r.sent_at })) };
}
// Per-link clicks: unique (people) and total, with the link's address from the campaign's own stored list.
export async function linkReport(scope, campaignId) {
  const k = await campaignOf(scope, campaignId);
  const rows = await q('SELECT link_index, COUNT(*) AS unique_clicks, SUM(clicks) AS total_clicks FROM crm_email_link_clicks WHERE workspace_id=? AND project_id=? AND campaign_id=? GROUP BY link_index', [scope.workspaceId, scope.projectId, k.id]);
  const one1 = await one("SELECT link_urls FROM crm_messages WHERE campaign_id=? AND workspace_id=? AND project_id=? AND link_urls IS NOT NULL AND link_urls<>'' ORDER BY id LIMIT 1", [k.id, scope.workspaceId, scope.projectId]);
  let urls = [];
  try { urls = JSON.parse(one1?.link_urls || '[]'); } catch { urls = []; }
  const delivered = Number((await one("SELECT COUNT(*) AS n FROM crm_messages WHERE campaign_id=? AND workspace_id=? AND project_id=? AND status='sent' AND (bounce_type IS NULL OR bounce_type NOT IN ('hard','soft','complaint'))", [k.id, scope.workspaceId, scope.projectId])).n);
  return { campaign_id: Number(k.id), delivered, links: R.linkTable(rows, Array.isArray(urls) ? urls : [], delivered) };
}
// Sends, opens and clicks by day, zero filled; plus the money that came in after a click (owners and anyone with money.view only).
export async function trendReport(scope, campaignId, { money = false } = {}) {
  const k = await campaignOf(scope, campaignId);
  const days = await q(`SELECT DATE_FORMAT(DATE(m.sent_at), '%Y-%m-%d') AS day, COUNT(*) AS sent, SUM(m.open_count>0) AS opened, SUM(m.click_count>0) AS clicked FROM crm_messages m
    WHERE m.campaign_id=? AND m.workspace_id=? AND m.project_id=? AND m.direction='outbound' AND m.status='sent' AND m.sent_at IS NOT NULL GROUP BY day ORDER BY day LIMIT 400`, [k.id, scope.workspaceId, scope.projectId]);
  const out = { campaign_id: Number(k.id), days: R.fillTrend(days) };
  if (money) out.revenue = await revenueAfterClick(scope, k.id);
  return out;
}
// Payments that succeeded within 30 days after the contact's first click on this campaign. Counted once per payment. This is attribution by
// timing, not proof the email caused it, and the page says so.
export async function revenueAfterClick(scope, campaignId) {
  const own = await contactOwnSql(scope, 'c');
  const r = await one(`SELECT COUNT(*) AS orders, COALESCE(SUM(t.amount_cents - t.refunded_cents),0) AS cents FROM crm_pay_transactions t
    WHERE t.workspace_id=? AND t.project_id=? AND t.status='succeeded' AND t.id IN (
      SELECT t2.id FROM crm_pay_transactions t2 JOIN crm_conversations v ON v.contact_id=t2.contact_id AND v.workspace_id=t2.workspace_id
      JOIN crm_messages m ON m.conversation_id=v.id AND m.workspace_id=v.workspace_id JOIN crm_contacts c ON c.id=t2.contact_id AND c.workspace_id=t2.workspace_id
      WHERE m.campaign_id=? AND m.workspace_id=? AND m.clicked_at IS NOT NULL AND t2.succeeded_at>=m.clicked_at AND t2.succeeded_at<=DATE_ADD(m.clicked_at, INTERVAL ${R.ATTRIBUTION_DAYS} DAY)${own.sql})`,
  [scope.workspaceId, scope.projectId, campaignId, scope.workspaceId, ...own.args]);
  return { orders: Number(r.orders), cents: Number(r.cents), window_days: R.ATTRIBUTION_DAYS, basis: 'Payments from people who clicked, within 30 days after their first click' };
}
export async function readTagging(scope, campaignId) {
  const k = await campaignOf(scope, campaignId);
  const t = await one('SELECT open_tag, click_tag FROM crm_campaign_tagging WHERE campaign_id=? AND workspace_id=?', [k.id, scope.workspaceId]);
  return { campaign_id: Number(k.id), open_tag: t?.open_tag || '', click_tag: t?.click_tag || '' };
}
export async function saveTagging(scope, input) {
  const k = await campaignOf(scope, input.campaign_id);
  const open = String(input.open_tag ?? '').trim() ? R.tagOk(input.open_tag) : '';
  const click = String(input.click_tag ?? '').trim() ? R.tagOk(input.click_tag) : '';
  if (open === null || click === null) fail(400, 'A tag is 1 to 50 characters');
  await q(`INSERT INTO crm_campaign_tagging (campaign_id, workspace_id, project_id, open_tag, click_tag, updated_by) VALUES (?,?,?,?,?,?)
    ON DUPLICATE KEY UPDATE open_tag=VALUES(open_tag), click_tag=VALUES(click_tag), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)`, [k.id, scope.workspaceId, scope.projectId, open, click, scope.userId ?? null]);
  return { campaign_id: Number(k.id), open_tag: open, click_tag: click };
}
export const TAG_BULK_MAX = 5000;
// Tag everyone behind one metric, by hand. A login limited to its own contacts tags only those; the rest are counted as left out.
export async function tagFromStats(scope, input) {
  const tag = R.tagOk(input.tag);
  if (!tag) fail(400, 'Type a tag of 1 to 50 characters');
  const k = await campaignOf(scope, input.campaign_id);
  const where = R.drillWhere(String(input.metric || ''));
  if (!where) fail(400, `Choose one of: ${Object.keys(R.DRILL_METRICS).join(', ')}`);
  const own = await contactOwnSql(scope, 'c');
  const base = `FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id JOIN crm_contacts c ON c.id=v.contact_id AND c.workspace_id=m.workspace_id
    WHERE m.campaign_id=? AND m.workspace_id=? AND m.project_id=? AND m.direction='outbound' AND c.deleted_at IS NULL AND (${where})`;
  const all = Number((await one(`SELECT COUNT(DISTINCT c.id) AS n ${base}`, [k.id, scope.workspaceId, scope.projectId])).n);
  const ids = (await q(`SELECT DISTINCT c.id ${base}${own.sql} LIMIT ?`, [k.id, scope.workspaceId, scope.projectId, ...own.args, TAG_BULK_MAX])).map((r) => Number(r.id));
  let added = 0;
  for (const id of ids) if (await tagContact(scope, id, tag, { campaignId: k.id, source: 'manual' })) added++;
  return { campaign_id: Number(k.id), metric: input.metric, tag, matched: ids.length, added, left_out: Math.max(0, all - ids.length) };
}
export async function listTagLog(scope, campaignId, { limit = 50 } = {}) {
  const own = await contactOwnSql(scope, 'c');
  return q(`SELECT l.id, l.tag, l.source, l.created_at, l.contact_id, c.name, u.name AS by_name FROM crm_tag_log l JOIN crm_contacts c ON c.id=l.contact_id AND c.workspace_id=l.workspace_id
    LEFT JOIN users u ON u.id=l.user_id AND u.workspace_id=l.workspace_id WHERE l.workspace_id=? AND l.project_id=?${campaignId ? ' AND l.campaign_id=?' : ''}${own.sql} ORDER BY l.id DESC LIMIT ?`,
  [scope.workspaceId, scope.projectId, ...(campaignId ? [Number(campaignId)] : []), ...own.args, Math.min(200, Math.max(1, Number(limit) || 50))]);
}

// ---------------------------------------------------------------- blocked recipient domains (D-A1-118)
export async function listBlocked(scope) {
  return q('SELECT domain, reason, created_at FROM crm_blocked_domains WHERE workspace_id=? ORDER BY domain LIMIT 500', [scope.workspaceId]);
}
export async function addBlocked(scope, input) {
  const domain = R.cleanDomain(input.domain);
  const n = Number((await one('SELECT COUNT(*) AS n FROM crm_blocked_domains WHERE workspace_id=?', [scope.workspaceId])).n);
  if (n >= 500) fail(400, 'Use up to 500 blocked domains');
  const r = await q('INSERT IGNORE INTO crm_blocked_domains (workspace_id, domain, reason, created_by) VALUES (?,?,?,?)', [scope.workspaceId, domain, str(input.reason, { max: 160 }), scope.userId ?? null]);
  if (!r.affectedRows) fail(409, 'That domain is already blocked');
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'email.domain_blocked',NULL,?)", [scope.workspaceId, scope.projectId, scope.userId ?? null, domain]);
  return { domain };
}
export async function removeBlocked(scope, input) {
  const domain = R.cleanDomain(input.domain);
  const r = await q('DELETE FROM crm_blocked_domains WHERE workspace_id=? AND domain=?', [scope.workspaceId, domain]);
  if (!r.affectedRows) fail(404, 'That domain is not in the list');
  return { removed: domain };
}
// The send gate calls this: the blocked domain that covers `address`, or null.
export async function blockedDomainFor(db, workspaceId, address) {
  const rows = await db.all('SELECT domain FROM crm_blocked_domains WHERE workspace_id=?', [workspaceId]);
  return R.blockedBy(address, rows.map((r) => r.domain));
}

// ---------------------------------------------------------------- sender verification (D-A1-119)
export async function verifiedSet(workspaceId, db = null) {
  const sql = 'SELECT DISTINCT address FROM crm_sender_verifications WHERE workspace_id=? AND verified_at IS NOT NULL';
  const rows = db ? await db.all(sql, [workspaceId]) : await q(sql, [workspaceId]);
  return new Set(rows.map((r) => String(r.address).toLowerCase()));
}
export async function listVerifications(scope) {
  const rows = await q(`SELECT address, MAX(verified_at) AS verified_at, MAX(requested_at) AS requested_at FROM crm_sender_verifications WHERE workspace_id=? GROUP BY address ORDER BY address LIMIT 100`, [scope.workspaceId]);
  return rows.map((r) => ({ address: r.address, verified: !!r.verified_at, verified_at: r.verified_at, requested_at: r.requested_at }));
}
// Sends one email, to the address itself, with a link. Opening the link proves the person can read that mailbox.
export async function requestSenderVerification(scope, input, { send = null } = {}) {
  const address = String(input.address ?? '').trim().toLowerCase();
  if (!R.emailOk(address)) fail(400, 'Enter a valid email address');
  if (!await consumeRateLimit(`sender-verify:${scope.workspaceId}`, { limit: 10, seconds: 3600 })) fail(429, 'Too many verification emails this hour. Try again later.');
  const { token, hash } = R.newVerifyToken();
  await q('INSERT INTO crm_sender_verifications (workspace_id, address, token_hash, requested_by, expires_at) VALUES (?,?,?,?,?)', [scope.workspaceId, address, hash, scope.userId ?? null, toMysql(Date.now() + R.VERIFY_HOURS * 3600000)]);
  const { sendDirect } = await import('./email-out.js');
  const url = `${config.appUrl}/vs/${token}`;
  const r = await (send || ((ws, msg) => sendDirect(ws, msg)))(scope.workspaceId, { to: address, subject: 'Confirm this sending address', text: `Someone on your team asked to send email from ${address}.\n\nConfirm it: ${url}\n\nThe link works for ${R.VERIFY_HOURS} hours. If you did not expect this, ignore it and nothing changes.` });
  if (!r?.sent) { await q('DELETE FROM crm_sender_verifications WHERE token_hash=? AND workspace_id=?', [hash, scope.workspaceId]); fail(502, `The confirmation email could not be sent (${String(r?.reason || 'no sending provider').slice(0, 120)}).`); }
  return { address, sent: true };
}
// The public link. Returns { ok, address } or { ok: false, reason }.
export async function confirmSender(token) {
  const t = String(token || '');
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(t)) return { ok: false, reason: 'invalid' };
  const row = await one('SELECT id, workspace_id, address, expires_at, verified_at FROM crm_sender_verifications WHERE token_hash=? AND workspace_id>0', [R.hashToken(t)]); // the link names the row, and so the workspace
  if (!row) return { ok: false, reason: 'invalid' };
  if (row.verified_at) return { ok: true, address: row.address, already: true };
  if (new Date(row.expires_at).getTime() < Date.now()) return { ok: false, reason: 'expired' };
  await q('UPDATE crm_sender_verifications SET verified_at=CURRENT_TIMESTAMP WHERE id=? AND workspace_id=? AND verified_at IS NULL', [row.id, row.workspace_id]);
  return { ok: true, address: row.address };
}
export async function setRequireVerified(scope, input) {
  const on = flag(input.on ?? input.require_verified_sender);
  await q('INSERT INTO crm_workspace_settings (workspace_id, require_verified_sender) VALUES (?,?) ON DUPLICATE KEY UPDATE require_verified_sender=VALUES(require_verified_sender)', [scope.workspaceId, on]);
  return { require_verified_sender: on };
}

// ---------------------------------------------------------------- sender priority (D-A1-122) and per-type domains (D-A2-110)
export async function mySender(scope) {
  const r = await one('SELECT from_name, from_email FROM crm_user_senders WHERE workspace_id=? AND user_id=?', [scope.workspaceId, scope.userId]);
  return { from_name: r?.from_name || '', from_email: r?.from_email || '' };
}
export async function saveMySender(scope, input) {
  const name = str(input.from_name, { max: 120 }).replace(/["\r\n<>]/g, '');
  const email = String(input.from_email ?? '').trim().toLowerCase();
  if (email && !R.emailOk(email)) fail(400, 'Enter a valid From address, or leave it empty to use the workspace one');
  if (!name && !email) { await q('DELETE FROM crm_user_senders WHERE workspace_id=? AND user_id=?', [scope.workspaceId, scope.userId]); return { cleared: true }; }
  await q('INSERT INTO crm_user_senders (workspace_id, user_id, from_name, from_email) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE from_name=VALUES(from_name), from_email=VALUES(from_email), updated_at=CURRENT_TIMESTAMP(3)', [scope.workspaceId, scope.userId, name, email]);
  return { from_name: name, from_email: email };
}
export async function saveCampaignSender(scope, input) {
  const k = await campaignOf(scope, input.campaign_id);
  const name = str(input.sender_name, { max: 120 }).replace(/["\r\n<>]/g, '');
  const email = String(input.sender_email ?? '').trim().toLowerCase();
  if (email && !R.emailOk(email)) fail(400, 'Enter a valid From address');
  await q('UPDATE crm_campaigns SET sender_name=?, sender_email=? WHERE id=? AND workspace_id=?', [name, email, k.id, scope.workspaceId]);
  return { campaign_id: Number(k.id), sender_name: name, sender_email: email };
}
export async function listTypeDomains(scope) {
  const rows = await q('SELECT email_type, domain FROM crm_email_type_domains WHERE workspace_id=?', [scope.workspaceId]);
  const by = new Map(rows.map((r) => [r.email_type, r.domain]));
  return Object.entries(R.EMAIL_TYPES).map(([type, label]) => ({ type, label, domain: by.get(type) || '' }));
}
export async function saveTypeDomain(scope, input) {
  const type = String(input.email_type || '');
  if (!R.EMAIL_TYPES[type]) fail(400, `Type is one of: ${Object.keys(R.EMAIL_TYPES).join(', ')}`);
  const raw = String(input.domain ?? '').trim();
  if (!raw) { await q('DELETE FROM crm_email_type_domains WHERE workspace_id=? AND email_type=?', [scope.workspaceId, type]); return { type, domain: '' }; }
  const domain = R.cleanDomain(raw);
  const d = await one("SELECT status FROM crm_sending_domains WHERE workspace_id=? AND domain=?", [scope.workspaceId, domain]);
  if (!d) fail(400, 'Add that domain under Sending domains first');
  if (d.status !== 'verified') fail(400, 'That domain is not verified yet. Press Check on the Sending domains page first.');
  await q('INSERT INTO crm_email_type_domains (workspace_id, email_type, domain) VALUES (?,?,?) ON DUPLICATE KEY UPDATE domain=VALUES(domain), updated_at=CURRENT_TIMESTAMP(3)', [scope.workspaceId, type, domain]);
  return { type, domain };
}
// The send gate calls this with the message row, the workspace settings and the first provider's address.
export async function senderFor(db, workspaceId, m, s, { providerFrom = '', serverFrom = '' } = {}) {
  const userRow = m.created_by ? await db.get('SELECT from_name, from_email FROM crm_user_senders WHERE workspace_id=? AND user_id=?', [workspaceId, m.created_by]) : null;
  const camp = m.campaign_id ? await db.get('SELECT sender_name, sender_email FROM crm_campaigns WHERE id=? AND workspace_id=?', [m.campaign_id, workspaceId]) : null;
  // Batch R1 GHL-403: a workflow email uses its own workflow's sender (the per-workflow settings of the version the
  // run is on), ahead of the workspace sender, while CRM_WORKFLOW_PER_WORKFLOW_SETTINGS is on.
  let wfSender = null;
  if (config.crm?.workflowPerWorkflowSettings && m.workflow_run_id) {
    const run = await db.get('SELECT v.definition FROM crm_workflow_runs r JOIN crm_workflow_versions v ON v.id=r.version_id AND v.workspace_id=r.workspace_id WHERE r.id=? AND r.workspace_id=?', [m.workflow_run_id, workspaceId]);
    try { const st = (JSON.parse(run?.definition || '{}') || {}).settings || {}; if (st.from_email) wfSender = { name: st.from_name || '', email: st.from_email }; } catch { /* a bad definition never blocks a send */ }
  }
  const verified = Number(s.require_verified_sender) === 1 ? await verifiedSet(workspaceId, db) : null;
  const picked = R.pickSender({ campaign: wfSender || (camp && { name: camp.sender_name, email: camp.sender_email }), user: userRow && { name: userRow.from_name, email: userRow.from_email }, workspace: { name: s.sender_name, email: s.sender_email }, provider: { email: providerFrom }, server: { email: serverFrom } }, { verified });
  if (picked.blocked) return { blocked: picked.blocked, name: picked.name };
  if (!picked.email) return { email: '', name: picked.name, source: '', explicit: false };
  const type = R.typeOfMessage({ campaign: m.campaign_id, sequence: m.sequence_id });
  const td = await db.get('SELECT domain FROM crm_email_type_domains WHERE workspace_id=? AND email_type=?', [workspaceId, type]);
  const swapped = !!td?.domain && R.withTypeDomain(picked.email, td.domain) !== picked.email;
  return { email: swapped ? R.withTypeDomain(picked.email, td.domain) : picked.email, name: picked.name, source: picked.source, type, explicit: swapped || ['campaign', 'user', 'workspace'].includes(picked.source) };
}

// ---------------------------------------------------------------- topics (D-A2-043)
export async function listTopics(scope) {
  const rows = await q(`SELECT t.id, t.name, t.description, (SELECT COUNT(*) FROM crm_topic_optouts o WHERE o.topic_id=t.id AND o.workspace_id=t.workspace_id) AS opted_out,
    (SELECT COUNT(*) FROM crm_campaigns k WHERE k.topic_id=t.id AND k.workspace_id=t.workspace_id) AS campaigns FROM crm_email_topics t WHERE t.workspace_id=? AND t.project_id=? ORDER BY t.name LIMIT 50`, [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ id: Number(r.id), name: r.name, description: r.description, opted_out: Number(r.opted_out), campaigns: Number(r.campaigns) }));
}
export async function saveTopic(scope, input) {
  const t = R.cleanTopic(input);
  try {
    if (input.topic_id) {
      const r = await q('UPDATE crm_email_topics SET name=?, description=? WHERE id=? AND workspace_id=? AND project_id=?', [t.name, t.description, idOf(input.topic_id, 'Topic'), scope.workspaceId, scope.projectId]);
      if (!r.affectedRows) fail(404, 'Topic not found');
      return { id: Number(input.topic_id) };
    }
    const n = Number((await one('SELECT COUNT(*) AS n FROM crm_email_topics WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
    if (n >= R.MAX_TOPICS) fail(400, `Use up to ${R.MAX_TOPICS} topics`);
    const r = await q('INSERT INTO crm_email_topics (workspace_id, project_id, name, description, created_by) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, t.name, t.description, scope.userId ?? null]);
    return { id: Number(r.insertId) };
  } catch (e) { if (e.errno === 1062) fail(409, 'A topic with that name already exists'); throw e; }
}
export async function deleteTopic(scope, input) {
  if (!flag(input.confirm)) fail(400, 'Confirm the delete');
  const id = idOf(input.topic_id, 'Topic');
  const r = await q('DELETE FROM crm_email_topics WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Topic not found');
  await q('DELETE FROM crm_topic_optouts WHERE topic_id=? AND workspace_id=?', [id, scope.workspaceId]);
  await q('UPDATE crm_campaigns SET topic_id=NULL WHERE topic_id=? AND workspace_id=?', [id, scope.workspaceId]);
  return { deleted: true };
}
export async function setCampaignTopic(scope, input) {
  const k = await campaignOf(scope, input.campaign_id);
  let topic = null;
  if (input.topic_id !== undefined && String(input.topic_id) !== '') {
    topic = idOf(input.topic_id, 'Topic');
    if (!await one('SELECT id FROM crm_email_topics WHERE id=? AND workspace_id=? AND project_id=?', [topic, scope.workspaceId, scope.projectId])) fail(404, 'Topic not found');
  }
  await q('UPDATE crm_campaigns SET topic_id=? WHERE id=? AND workspace_id=?', [topic, k.id, scope.workspaceId]);
  return { campaign_id: Number(k.id), topic_id: topic };
}
// The contact's own page: a signed link per message (a different signature from the unsubscribe and resubscribe ones).
const signPref = (id) => crypto.createHmac('sha256', config.sessionSecret || 'dev-secret-not-for-production').update(`pref:${id}`).digest('base64url').slice(0, 22);
export const prefToken = (messageId) => `${messageId}.${signPref(messageId)}`;
export function verifyPref(token) {
  const m = /^(\d{1,15})\.([A-Za-z0-9_-]{22})$/.exec(String(token || ''));
  if (!m) return null;
  const a = Buffer.from(m[2]); const b = Buffer.from(signPref(m[1]));
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? Number(m[1]) : null;
}
async function prefContext(token) {
  const id = verifyPref(token);
  if (!id) return null;
  return one("SELECT m.id, m.workspace_id, m.project_id, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id WHERE m.id=? AND m.channel='email' AND m.direction='outbound'", [id]);
}
export async function hasTopics(workspaceId, projectId) {
  return !!(await one('SELECT 1 AS x FROM crm_email_topics WHERE workspace_id=? AND project_id=? LIMIT 1', [workspaceId, projectId]));
}
export async function prefPage(token) {
  const m = await prefContext(token);
  if (!m) return { valid: false };
  const topics = await q(`SELECT t.id, t.name, t.description, (o.contact_id IS NULL) AS subscribed FROM crm_email_topics t LEFT JOIN crm_topic_optouts o ON o.topic_id=t.id AND o.contact_id=? AND o.workspace_id=t.workspace_id
    WHERE t.workspace_id=? AND t.project_id=? ORDER BY t.name LIMIT 50`, [m.contact_id, m.workspace_id, m.project_id]);
  return { valid: true, topics: topics.map((t) => ({ id: Number(t.id), name: t.name, description: t.description, subscribed: !!Number(t.subscribed) })) };
}
// `keep`: the topic ids the contact wants. Every other topic of this project becomes an opt-out. Ids of other projects are ignored.
export async function savePrefs(token, keep) {
  const m = await prefContext(token);
  if (!m) return null;
  const want = new Set((Array.isArray(keep) ? keep : [keep]).map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0));
  const topics = await q('SELECT id FROM crm_email_topics WHERE workspace_id=? AND project_id=?', [m.workspace_id, m.project_id]);
  for (const t of topics) {
    if (want.has(Number(t.id))) await q('DELETE FROM crm_topic_optouts WHERE contact_id=? AND topic_id=? AND workspace_id=?', [m.contact_id, t.id, m.workspace_id]);
    else await q('INSERT IGNORE INTO crm_topic_optouts (workspace_id, contact_id, topic_id) VALUES (?,?,?)', [m.workspace_id, m.contact_id, t.id]);
  }
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,NULL,'consent.topics',?,?)", [m.workspace_id, m.project_id, m.contact_id, `Email topics changed by the contact (${want.size} of ${topics.length} kept)`]);
  return { saved: true, kept: want.size };
}
// The send gate: a campaign with a topic is not sent to a contact who opted out of it.
export async function topicBlock(db, workspaceId, campaignId, contactId) {
  if (!campaignId) return null;
  const r = await db.get('SELECT t.name FROM crm_campaigns k JOIN crm_topic_optouts o ON o.topic_id=k.topic_id AND o.workspace_id=k.workspace_id AND o.contact_id=? JOIN crm_email_topics t ON t.id=k.topic_id WHERE k.id=? AND k.workspace_id=?', [contactId, campaignId, workspaceId]);
  return r ? `The contact opted out of the topic "${r.name}"` : null;
}

// The unsubscribe page offers "choose which emails you get" when the project has topics. `unsubToken` is the page's own signed token.
export async function prefLinkFor(unsubToken) {
  const { verifyUnsubscribe } = await import('./email-out.js');
  const id = verifyUnsubscribe(unsubToken);
  if (!id) return '';
  const m = await one("SELECT workspace_id, project_id FROM crm_messages WHERE id=? AND workspace_id>0 AND channel='email'", [id]);
  return m && await hasTopics(m.workspace_id, m.project_id) ? prefToken(id) : '';
}
