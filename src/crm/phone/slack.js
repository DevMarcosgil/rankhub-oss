// Slack message adapter (GHL-533): one POST to an incoming-webhook URL the owner pasted into Settings. Status: built-needs-key (no
// Slack webhook exists yet). The URL is a secret: it is kept in the sealed project connection "slack", never logged or returned.
import { one } from '../../db.js';
import { config } from '../../config.js';
import { unseal } from '../../vault.js';

export const SLACK_URL = /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{10,120}$/;
let fetchImpl = null; // tests
export function setSlackFetch(fn) { fetchImpl = fn || null; }

export async function slackWebhook(workspaceId, projectId) {
  const row = await one("SELECT encrypted_config FROM project_connections WHERE workspace_id=? AND project_id=? AND kind='slack'", [workspaceId, projectId]);
  if (!row) return '';
  try { const c = unseal(row.encrypted_config, `${workspaceId}:${projectId}:slack`); return SLACK_URL.test(String(c?.webhook_url || '')) ? c.webhook_url : ''; } catch { return ''; }
}
export const slackReady = async (workspaceId, projectId) => !!config.crm?.slackEnabled && !!(await slackWebhook(workspaceId, projectId));

export async function sendSlack(workspaceId, projectId, text) {
  const url = await slackWebhook(workspaceId, projectId);
  if (!config.crm?.slackEnabled || !url) return { sent: false, reason: 'Slack is off or not connected' };
  const f = fetchImpl || globalThis.fetch;
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const res = await f(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: String(text).slice(0, 3000) }), signal: ctl.signal, redirect: 'error' });
    return res.ok ? { sent: true } : { sent: false, reason: `Slack returned ${res.status}` };
  } catch (e) { return { sent: false, reason: e.name === 'AbortError' ? 'Slack did not answer in time' : 'Could not reach Slack' }; }
  finally { clearTimeout(timer); }
}
