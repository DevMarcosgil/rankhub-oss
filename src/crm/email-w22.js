// Email compliance and sending checks, W2.2 (GHL parity). Unsubscribe styles (GHL-794), the contact's own resubscribe link (D-A2-042),
// a test send to the signed-in person's own address (D-A2-046), the risk check before sending (D-A2-109), the campaign data export
// (D-A2-113), the scheduled address re-check (D-A2-114) and the provider Test button (GHL-783).
// Nothing here mails a customer. A test email is addressed to the signed-in user's own address and to nobody else.
import { q, one } from '../db.js';
import { registerJob, enqueue } from '../jobs.js';
import { consumeRateLimit } from '../security.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { contactOwnSql } from '../field/job-access.js';
import { emailSettings, fromAddress, verifyUnsubscribe, resubscribeToken, verifyResubscribe, sendDirect, canSend } from './email-out.js';
import { emitDndChange, listTemplates as listSnippets } from './messaging.js';
import { validateContacts } from './email-health.js';
import { readCampaign, readTemplate, previewEmail } from './email-templates.js';
import { renderText } from './email-builder.js';
import { readBlocks } from './email-builder.js';
import { providerRow, recordTest } from './email-providers.js';
import { cleanUnsub, canResubscribe, riskAssess, campaignCsv, textOf } from './email-rules-w22.js';

// ---------- unsubscribe style (GHL-794) ----------
export async function saveUnsubSettings(scope, input) {
  const before = await emailSettings(scope.workspaceId);
  const c = cleanUnsub(input, before);
  if (c.error) fail(400, c.error);
  const v = c.value;
  await q('INSERT INTO crm_workspace_settings (workspace_id, unsub_mode, unsub_text, unsub_redirect) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE unsub_mode=VALUES(unsub_mode), unsub_text=VALUES(unsub_text), unsub_redirect=VALUES(unsub_redirect)',
    [scope.workspaceId, v.unsub_mode, v.unsub_text, v.unsub_redirect]);
  return v;
}
const messageOf = (id) => one("SELECT m.id, m.workspace_id, m.project_id, m.destination, m.sent_at, v.contact_id FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id WHERE m.id=? AND m.channel='email' AND m.direction='outbound'", [id]);
// What the public unsubscribe page needs: the style this workspace chose, its own words, and where the contact stands.
export async function unsubPageInfo(token) {
  const id = verifyUnsubscribe(token);
  if (!id) return { valid: false };
  const m = await messageOf(id);
  if (!m) return { valid: false };
  const s = await emailSettings(m.workspace_id);
  const consent = await one("SELECT suppressed, status, source, address FROM crm_consent WHERE contact_id=? AND channel='email' AND workspace_id=?", [m.contact_id, m.workspace_id]);
  const already = Number(consent?.suppressed) === 1;
  return { valid: true, sentAt: m.sent_at, mode: s.unsub_mode || 'two_step', text: s.unsub_text || '', redirect: s.unsub_redirect || '', already, resubToken: already && canResubscribe(consent) ? resubscribeToken(id) : '' };
}
export async function landingFor(workspaceId) {
  const s = await emailSettings(workspaceId);
  return { text: s.unsub_text || '', redirect: s.unsub_redirect || '' };
}

// ---------- resubscribe (D-A2-042) ----------
// Only the contact, through their own signed link, and only for an address they unsubscribed from themselves. A bounce, a spam
// complaint or a do-not-disturb a person set stays in force. There is no staff-side or bulk version of this on purpose.
export async function resubPageInfo(token) {
  const id = verifyResubscribe(token);
  if (!id) return { valid: false };
  const m = await messageOf(id);
  if (!m) return { valid: false };
  const consent = await one("SELECT suppressed, status, source, address FROM crm_consent WHERE contact_id=? AND channel='email' AND workspace_id=?", [m.contact_id, m.workspace_id]);
  return { valid: true, canResubscribe: canResubscribe(consent) && consent.address === m.destination, subscribed: !!consent && Number(consent.suppressed) === 0 && consent.status === 'granted' };
}
export async function resubscribe(token) {
  const id = verifyResubscribe(token);
  if (!id) return null;
  const m = await messageOf(id);
  if (!m) return null;
  return tx(async (db) => {
    const c = await db.get("SELECT * FROM crm_consent WHERE contact_id=? AND channel='email' AND workspace_id=? FOR UPDATE", [m.contact_id, m.workspace_id]);
    if (!canResubscribe(c) || c.address !== m.destination) return { resubscribed: false };
    await db.run("UPDATE crm_consent SET suppressed=0, status='granted', source='Resubscribed by the contact', updated_at=CURRENT_TIMESTAMP(3) WHERE contact_id=? AND channel='email' AND workspace_id=?", [m.contact_id, m.workspace_id]);
    await activity(db, { workspaceId: m.workspace_id, projectId: m.project_id, userId: null }, 'consent.resubscribed', m.contact_id, 'Resubscribed by the contact (email link)');
    await emitDndChange(db, { workspaceId: m.workspace_id, projectId: m.project_id, userId: null }, m.contact_id, 'email', 1, 0, 'resubscribe');
    return { resubscribed: true, workspace_id: m.workspace_id };
  });
}

// ---------- test send and risk check ----------
async function ownAddress(scope) {
  if (!scope.userId) fail(403, 'A test email goes to the signed-in person\'s own address, so it needs a login.');
  const u = await one('SELECT email FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  const email = String(u?.email || '').trim().toLowerCase();
  if (!email) fail(400, 'Your login has no email address.');
  return email;
}
// The subject, plain text and HTML of what is being tested: a campaign, a saved template, a snippet, or text typed in.
export async function contentOf(scope, input) {
  if (input.campaign_id) {
    const k = await readCampaign(scope, input.campaign_id);
    if (k.channel !== 'email') fail(400, 'Only an email campaign can be tested');
    if (k.blocks.length) { const p = await previewEmail(scope, { blocks: k.blocks, subject: k.subject }); return { subject: k.subject, html: p.html, text: renderText(k.blocks) }; }
    return { subject: k.subject, html: '', text: String(k.body || '') };
  }
  if (input.template_id) {
    const t = await readTemplate(scope, input.template_id);
    const blocks = readBlocks(t.blocks);
    const p = await previewEmail(scope, { blocks, subject: t.subject });
    return { subject: t.subject, html: p.html, text: renderText(blocks) };
  }
  if (input.snippet_id) {
    const list = await listSnippets(scope, 'email'); // already limited to the snippets this person may see
    const t = list.find((x) => Number(x.id) === Number(idOf(input.snippet_id, 'Snippet')));
    if (!t) fail(404, 'Snippet not found');
    return { subject: t.subject || t.name, html: '', text: String(t.body || '') };
  }
  const subject = str(input.subject, { max: 200, label: 'Subject' });
  const text = str(input.body, { max: 10000, min: 1, label: 'Message' });
  return { subject, html: '', text };
}
const plainToHtml = (t) => `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px">${String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r?\n/g, '<br>')}</div>`;
export async function sendTestEmail(scope, input) {
  const to = await ownAddress(scope);
  if (!await canSend(scope.workspaceId)) fail(409, 'No sending provider is set up. Add one under Email delivery, or ask the server owner to set SMTP_*.');
  if (!await consumeRateLimit(`email-test:${scope.userId}`, { limit: 10, seconds: 600 })) fail(429, 'Too many test emails. Wait a few minutes.');
  const c = await contentOf(scope, input);
  const s = await emailSettings(scope.workspaceId);
  const note = 'This is a test email from RankHub. It was sent only to you; merge fields like {{contact.first_name}} are shown unfilled.';
  const text = `${c.text}\n\n--\n${note}`;
  const html = c.html ? (c.html.includes('</body>') ? c.html.replace('</body>', `<p style="font-family:Arial,sans-serif;font-size:12px;color:#555;text-align:center">${note}</p></body>`) : `${c.html}<p>${note}</p>`) : plainToHtml(text);
  const r = await sendDirect(scope.workspaceId, { to: [to], subject: `[Test] ${c.subject}`.slice(0, 200), text, html, fromName: s.sender_name, replyTo: s.reply_to });
  if (!r?.sent) fail(502, `The test email could not be sent: ${String(r?.reason || 'unknown error').slice(0, 200)}`);
  await q("INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,'email.test_sent',NULL,?)", [scope.workspaceId, scope.projectId ?? null, scope.userId, `Test email to ${to}`]);
  return { sent: true, to };
}
export async function testProvider(scope, input) {
  const p = await providerRow(scope.workspaceId, input.provider_id);
  const to = await ownAddress(scope);
  if (!await consumeRateLimit(`email-test:${scope.userId}`, { limit: 10, seconds: 600 })) fail(429, 'Too many test emails. Wait a few minutes.');
  const s = await emailSettings(scope.workspaceId);
  const body = `This is a test from RankHub through your provider "${p.label}". If you can read this, the connection works. It was sent only to you.`;
  const r = await sendDirect(scope.workspaceId, { to: [to], subject: '[Test] Email provider connection', text: body, html: plainToHtml(body), fromName: s.sender_name, replyTo: s.reply_to }, { only: p });
  await recordTest(scope.workspaceId, p.id, !!r?.sent, r?.reason);
  if (!r?.sent) fail(502, `The test email could not be sent: ${String(r?.reason || 'unknown error').slice(0, 200)}`);
  return { sent: true, to, provider_id: Number(p.id) };
}
export async function riskCheck(scope, input) {
  const c = await contentOf(scope, input);
  const s = await emailSettings(scope.workspaceId);
  const r = riskAssess({ subject: c.subject, text: c.text || textOf(c.html), html: c.html, from: fromAddress(s), dns: s.dns || null });
  return { ...r, subject: c.subject };
}

// ---------- campaign data export (D-A2-113) ----------
// Opens, clicks, replies, bounces, spam complaints and unsubscribes per recipient. A login limited to "my contacts and deals only"
// gets only its own contacts' rows.
export async function campaignExport(scope, campaignId) {
  const k = await readCampaign(scope, campaignId);
  const own = await contactOwnSql(scope, 'c');
  const rows = await q(`SELECT c.name, m.destination AS email, m.status, m.sent_at, m.open_count, m.click_count, m.bounce_type,
      EXISTS(SELECT 1 FROM crm_messages r WHERE r.conversation_id=m.conversation_id AND r.workspace_id=m.workspace_id AND r.direction='inbound' AND r.created_at>m.sent_at) AS replied,
      EXISTS(SELECT 1 FROM crm_consent s WHERE s.contact_id=c.id AND s.workspace_id=m.workspace_id AND s.channel='email' AND s.suppressed=1 AND s.source='Unsubscribe link') AS unsubscribed
    FROM crm_messages m JOIN crm_conversations v ON v.id=m.conversation_id AND v.workspace_id=m.workspace_id JOIN crm_contacts c ON c.id=v.contact_id AND c.workspace_id=m.workspace_id
    WHERE m.campaign_id=? AND m.workspace_id=? AND m.project_id=? AND m.direction='outbound'${own.sql} ORDER BY m.id LIMIT 50000`, [k.id, scope.workspaceId, scope.projectId, ...own.args]);
  return { name: k.name, count: rows.length, csv: campaignCsv(rows) };
}

// ---------- scheduled address re-check (D-A2-114) ----------
export const REVERIFY_JOB = 'crm_email_reverify';
export async function saveReverify(scope, input) {
  const days = input.reverify_days === undefined || input.reverify_days === '' ? 0 : Number(input.reverify_days);
  if (!Number.isInteger(days) || (days !== 0 && (days < 30 || days > 365))) fail(400, 'Re-check every 30 to 365 days, or 0 to turn it off');
  await q('INSERT INTO crm_email_health (workspace_id, reverify_days) VALUES (?,?) ON DUPLICATE KEY UPDATE reverify_days=VALUES(reverify_days)', [scope.workspaceId, days]);
  if (days) await ensureReverifyJob();
  return { reverify_days: days };
}
export async function ensureReverifyJob() {
  try { return await enqueue(REVERIFY_JOB, { key: REVERIFY_JOB }, { workspaceId: null, dedupe: true }); } catch { return null; }
}
// One pass: every workspace that turned it on re-checks (at most 200 per project per day) the addresses last checked more than its number of days ago.
export async function reverifyDue({ resolveMx } = {}) {
  const rows = await q('SELECT workspace_id, reverify_days FROM crm_email_health WHERE reverify_days>0 AND workspace_id>0 LIMIT 500');
  const out = { workspaces: rows.length, checked: 0 };
  for (const w of rows) {
    const projects = await q('SELECT id FROM projects WHERE workspace_id=? LIMIT 50', [w.workspace_id]);
    for (const p of projects) {
      const t = await validateContacts({ workspaceId: w.workspace_id, projectId: p.id, userId: null }, { limit: 200, stale_days: w.reverify_days }, resolveMx ? { resolveMx } : undefined);
      out.checked += t.checked;
    }
    await q('UPDATE crm_email_health SET last_reverify_at=CURRENT_TIMESTAMP WHERE workspace_id=?', [w.workspace_id]);
  }
  return out;
}
registerJob(REVERIFY_JOB, async () => {
  const result = await reverifyDue();
  return { done: false, next: new Date(Date.now() + 24 * 3600 * 1000), payload: { key: REVERIFY_JOB, last: result } };
});
