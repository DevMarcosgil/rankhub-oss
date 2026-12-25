// {{timer.<32 hex>}} in an email draft becomes the address of that contact's countdown image (lane 11, GHL-742). The same key
// opens the page with the same deadline (?k=), so the email and the page agree. A timer from another project is left empty.
import { q } from '../db.js';
import { config } from '../config.js';
import { emailKey } from './timers.js';

export async function renderTimers(scope, text, contactId) {
  const tokens = [...new Set([...String(text).matchAll(/\{\{\s*timer\.([a-f0-9]{32})\s*\}\}/g)].map((m) => m[1]))];
  if (!tokens.length) return String(text);
  const rows = await q(`SELECT id, token FROM site_timers WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND token IN (${tokens.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...tokens]);
  const known = new Map(rows.map((r) => [r.token, r]));
  const base = String(config.appUrl || '').replace(/\/+$/, '');
  return String(text).replace(/\{\{\s*timer\.([a-f0-9]{32})\s*\}\}/g, (_, t) => {
    const timer = known.get(t);
    if (!timer) return '';
    return `${base}/site/timer/${t}/${contactId ? emailKey(timer, contactId) : 'x'}.png`;
  });
}
