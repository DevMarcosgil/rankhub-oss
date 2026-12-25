// Public reviewer page for social approval links (D-A5-005, Batch S): /social/approve/<token>. Rate limited per IP;
// a locked link asks for its password first — a correct password sets a short signed cookie for this link only, the
// password itself never travels in a URL. The page never exposes the workspace or project.
import * as links from '../social/approval-links.js';
import { consumeRateLimit, wantsJson } from '../security.js';
import { signSession, readSession } from '../auth.js';
import { verifyPassword } from '../auth.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const COOKIE = 'rh_social_approve';
const unlocked = (req, link) => {
  if (!link.password_hash) return true;
  const raw = String(req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(`${COOKIE}=`));
  if (!raw) return false;
  const data = readSession(decodeURIComponent(raw.slice(COOKIE.length + 1)));
  return !!data && Number(data.link) === Number(link.id) && Number(data.exp) > Date.now();
};
export default async function socialApproveRoutes(app) {
  app.get('/social/approve/:token', async (req, reply) => {
    if (!await consumeRateLimit(`social-approve:${req.ip}`, { limit: 120, seconds: 900 })) return reply.code(429).send({ error: 'rate_limited' });
    const link = await links.linkByToken(req.params.token);
    if (!link) { reply.code(404); return wantsJson(req) ? { error: 'This link is unavailable' } : reply.type('text/html').send('<h1>Link unavailable</h1><p>This approval link has expired or was revoked.</p>'); }
    if (!unlocked(req, link)) {
      if (wantsJson(req)) return { locked: true, posts: [] };
      return reply.type('text/html').send(`<!doctype html><html lang="en"><body><h1>Review posts</h1><form method="post" action="/social/approve/${esc(req.params.token)}/unlock"><label>Password <input type="password" name="password" required></label> <button>Unlock</button></form></body></html>`);
    }
    const posts = await links.linkPosts(link);
    if (wantsJson(req)) return { locked: false, posts };
    const rows = posts.map((p) => `<li><strong>${esc(p.channel)}</strong> — ${esc(p.planned_at || 'no time set')} — ${esc(p.approval_status)}<p>${esc(p.body)}</p>${p.media_url ? `<p><a href="${esc(p.media_url)}">Media</a></p>` : ''}
      <form method="post" action="/social/approve/${esc(req.params.token)}/decide"><input type="hidden" name="post_id" value="${p.id}">
      <button name="action" value="approve">Approve</button> <button name="action" value="reject">Reject</button>
      <input type="datetime-local" name="when"> <button name="action" value="propose">Propose new time</button></form></li>`).join('');
    return reply.type('text/html').send(`<!doctype html><html lang="en"><body><h1>Review posts</h1><ul>${rows || '<li>Nothing waiting.</li>'}</ul></body></html>`);
  });
  app.post('/social/approve/:token/unlock', async (req, reply) => {
    if (!await consumeRateLimit(`social-approve-unlock:${req.ip}`, { limit: 20, seconds: 900 })) return reply.code(429).send({ error: 'rate_limited' });
    const link = await links.linkByToken(req.params.token);
    if (!link) { reply.code(404); return { error: 'This link is unavailable' }; }
    if (link.password_hash && !verifyPassword(String(req.body?.password || ''), link.password_hash)) { reply.code(401); return reply.type('text/html').send('<h1>Wrong password</h1><p><a href="javascript:history.back()">Try again</a></p>'); }
    const cookie = signSession({ link: Number(link.id), exp: Date.now() + 24 * 3600000 });
    return reply.header('Set-Cookie', `${COOKIE}=${encodeURIComponent(cookie)}; Path=/social/approve; HttpOnly; SameSite=Lax; Max-Age=86400`).redirect(`/social/approve/${encodeURIComponent(req.params.token)}`);
  });
  app.post('/social/approve/:token/decide', async (req, reply) => {
    if (!await consumeRateLimit(`social-approve-decide:${req.ip}`, { limit: 60, seconds: 900 })) return reply.code(429).send({ error: 'rate_limited' });
    const link = await links.linkByToken(req.params.token);
    if (!link) { reply.code(404); return { error: 'This link is unavailable' }; }
    if (!unlocked(req, link)) { reply.code(401); return { error: 'Unlock this link first' }; }
    const b = req.body || {};
    try {
      const r = await links.decide(link, { post_id: Number(b.post_id), action: String(b.action || ''), reason: b.reason, when: b.when }, { passwordOk: true }); // the cookie above already proved the password
      return wantsJson(req) ? r : reply.redirect(`/social/approve/${encodeURIComponent(req.params.token)}`);
    } catch (e) { reply.code(e.statusCode || 400); return { error: e.message }; }
  });
}
