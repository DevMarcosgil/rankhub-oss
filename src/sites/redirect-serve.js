// GHL-725 (GHL parity W5.5): the public site answers a saved URL redirect (crm_redirects, made in the CRM) with its 301 or 302.
// Rules this file keeps:
//   - behind config.crm.redirectServe (CRM_REDIRECT_SERVE=1); with the flag off the site answers exactly as before;
//   - the target is checked again here, never trusted from the table: an https address (no user@host), or a path on this site
//     that does not start with // or /\ (a protocol-relative path would send the visitor to another host, an open redirect);
//   - the lookup is scoped to this site's own workspace and project, and runs only after the page lookup missed (see servePage);
//   - a miss is one indexed read with no write; a hit is rate limited per visitor address before it is logged or answered;
//   - a visit is logged once per visitor per day (crm_redirect_hits, hashed visitor) and the rows per redirect per day are capped;
//   - a redirect that points back at itself is not served;
//   - a missing or unsafe redirect answers "not handled", and the caller sends the usual 404.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { consumeRateLimit } from '../security.js';
import { visitorHash, isBot } from './analytics.js';

export function safeRedirectTarget(t) {
  const s = String(t || '').trim();
  if (!s || s.length > 1000 || /[\s\x00-\x1f\x7f\\]/.test(s)) return '';
  if (/^https:\/\/[^/?#]+/i.test(s)) {
    // No user@host: it hides the real host behind a trusted-looking name.
    try { const u = new URL(s); return u.protocol === 'https:' && u.hostname && !u.username && !u.password ? u.toString() : ''; } catch { return ''; }
  }
  // A path on this site. Non-ASCII is percent-encoded: a raw one in a Location header throws and the visitor gets a 500.
  if (/^\/(?![/\\])/.test(s)) {
    try { return s.replace(/[^\x21-\x7e]/g, (c) => encodeURIComponent(c)); } catch { return ''; }
  }
  return '';
}

// The path a target lands on, as a browser resolves it (query, hash, dot segments and a trailing slash dropped).
const landing = (p) => { try { return new URL(p, 'https://x.invalid').pathname.replace(/\/+$/, '') || '/'; } catch { return p; } };
// True when the target is the page being asked for: /a to /a/, /a?x=1, /./a, or this site's own https address of /a.
export function redirectsToItself(to, path, origin = '') {
  if (to.startsWith('/')) return landing(to) === path;
  try { const u = new URL(to); return !!origin && u.origin === origin && landing(u.pathname) === path; } catch { return false; }
}

// Visitor rows kept per redirect per day. The visitor hash includes the user agent, so rotating it must not grow the table without limit.
export const HIT_ROWS_PER_DAY = 5000;

// Returns true when this function answered the request (a redirect, or a 429), false when the caller should carry on.
export async function serveRedirect(req, reply, site, path, env) {
  if (!config.crm.redirectServe) return false;
  const row = await one('SELECT id, target_url, status_code FROM crm_redirects WHERE workspace_id=? AND project_id=? AND source_path=?', [site.workspace_id, site.project_id, path]);
  if (!row) return false;
  const to = safeRedirectTarget(row.target_url);
  if (!to || redirectsToItself(to, path, env.origin)) return false;
  if (!await consumeRateLimit(`site-redirect:${env.ip}`, { limit: 300, seconds: 60 })) {
    reply.code(429).header('Retry-After', '60').send('Too many requests');
    return true;
  }
  if (req.method !== 'HEAD' && !isBot(env.ua)) {
    try {
      const full = await one('SELECT 1 AS x FROM crm_redirect_hits WHERE redirect_id=? AND workspace_id=? AND project_id=? AND day=CURDATE() LIMIT 1 OFFSET ?', [row.id, site.workspace_id, site.project_id, HIT_ROWS_PER_DAY - 1]);
      if (!full) {
        await q('INSERT INTO crm_redirect_hits (workspace_id, project_id, redirect_id, day, visitor_hash) VALUES (?,?,?,CURDATE(),?) ON DUPLICATE KEY UPDATE hits=LEAST(hits+1, 4294967295), last_hit_at=CURRENT_TIMESTAMP(3)',
          [site.workspace_id, site.project_id, row.id, visitorHash(env.ip, env.ua)]);
      }
    } catch { /* the log never stops a redirect */ }
  }
  // Under /site/<slug> a same-site path keeps that prefix; on a custom domain env.base is empty.
  reply.redirect(to.startsWith('/') ? `${env.base || ''}${to}` : to, [301, 302].includes(Number(row.status_code)) ? Number(row.status_code) : 301);
  return true;
}
