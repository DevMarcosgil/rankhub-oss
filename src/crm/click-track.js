// r13-crm BQ-19: the click redirect /k/<click_token>/<n>. The token names one drafted campaign message (32 hex, made
// at snapshot by src/crm/email-templates.js attachRendered); n is the index of a link in that message's link_urls. The
// redirect ONLY ever goes to an address stored on that message, re-checked as http(s) here, so it cannot be used as an
// open redirect: an unknown token, a bad n or anything that is not a stored http(s) address is a 404. Each GET counts
// one click (crm_messages.click_count, clicked_at = the first click). Sending stays off; this only counts what exists.
import { q, one } from '../db.js';
import { safeUrl } from './email-builder.js';
import { signalMessageEvent } from './workflow-resume.js';
import { getToggles, looksLikeBot } from './account-w16.js'; // W1.6 D-A1-102
import { raiseEmailEvent } from './workflow-ingest.js'; // wave 2 lane 9: the Email Events trigger + engagement points

export const CLICK_RE = /^[a-f0-9]{32}$/;

// The stored address for (token, n), or null.
export async function resolveClick(token, n) {
  if (!CLICK_RE.test(String(token || ''))) return null;
  if (!/^\d{1,3}$/.test(String(n ?? ''))) return null;
  const m = await one('SELECT id, workspace_id, link_urls FROM crm_messages WHERE click_token=?', [String(token)]);
  if (!m || !m.link_urls) return null;
  let links;
  try { links = JSON.parse(m.link_urls); } catch { return null; }
  if (!Array.isArray(links)) return null;
  const raw = links[Number(n)];
  if (typeof raw !== 'string') return null;
  const url = safeUrl(raw);
  return url && /^https?:\/\//i.test(url) ? { messageId: Number(m.id), workspaceId: Number(m.workspace_id), url } : null;
}
export async function recordClick(messageId, { userAgent, linkIndex } = {}) {
  if (userAgent !== undefined) { // W1.6 D-A1-102: bot detection also keeps scanner clicks out of the counts and the workflows
    const m = await one('SELECT workspace_id, sent_at FROM crm_messages WHERE id=? AND workspace_id>0', [messageId]);
    if (m && (await getToggles(m.workspace_id)).bot_detection && looksLikeBot({ userAgent, sentAt: m.sent_at })) return false;
  }
  await q('UPDATE crm_messages SET click_count=click_count+1, clicked_at=COALESCE(clicked_at, CURRENT_TIMESTAMP(3)) WHERE id=?', [messageId]);
  await signalMessageEvent('email_clicked', messageId); // 247: a run waiting for "the contact clicks a link" resumes
  await raiseEmailEvent('clicked', messageId);
  const w23 = await import('./email-w23.js'); // W2.3: per-link counts (D-A5-068) and the campaign's tag-clickers setting (D-A5-066)
  if (Number.isInteger(linkIndex)) await w23.countLink(messageId, linkIndex).catch((e) => console.error('link count failed:', e.message));
  await w23.autoTag(messageId, 'click').catch((e) => console.error('auto tag failed:', e.message));
  return true;
}
