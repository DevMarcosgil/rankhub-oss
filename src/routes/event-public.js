// Public event page (GHL parity W8.6, D-A5-103 and D-A5-107 embed): GET /ev/<token> shows a published event and its free
// sign-up form; POST /ev/<token>/register takes a sign-up. Registered only when CRM_EVENTS=1 (src/app.js). No session and no CSRF
// cookie: security.js allow-lists exactly these two paths when CRM_EVENTS=1, the 32-hex token is the key (a capability for one event,
// looked up by its hash), and the honeypot field "website" and three rate limits (per address, per event, per email) guard the form.
// The page is plain HTML with no script, so it can also be framed on another site (see embedSnippet in src/crm/event-rules.js).
// The page shows only the fixed messages in SIGNUP_ERRORS, chosen by a code in ?err=; any other value is ignored, never echoed.
import { consumeRateLimit } from '../security.js';
import { publicEvent, register, EVENT_TOKEN_RE } from '../crm/event-pages.js';
import { eventState } from '../crm/event-rules.js';
import { emailOf } from '../crm/store.js';
import { hashToken } from '../util/token-hash.js';

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const lines = (s) => String(s || '').split('\n').map((x) => x.trim()).filter(Boolean);

// The only messages the public page ever shows, keyed by the code a refused sign-up carries.
export const SIGNUP_ERRORS = Object.freeze({
  full: 'This event is full.',
  soldout: 'That ticket is sold out.',
  ended: 'This event has ended.',
  closed: 'This event is not open for sign-up.',
  name: 'Enter your name.',
  email: 'Enter a valid email address.',
  attendees: 'Attendees is a number from 1 to 10.',
  ticket: 'Choose a ticket.',
  other: 'Could not sign you up. Try again.',
});
const codeOf = (v) => (typeof v === 'string' && Object.prototype.hasOwnProperty.call(SIGNUP_ERRORS, v) ? v : '');

function when(ev) {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: ev.time_zone || 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(ev.starts_at));
  } catch { return new Date(ev.starts_at).toISOString(); }
}

// token: the address's token as the visitor used it (the stored value is only its hash). err: a code from SIGNUP_ERRORS or ''.
export function eventPage(ev, { token = '', done = '', err = '' } = {}) {
  const state = eventState(ev, Date.now());
  const tickets = ev.tickets || [];
  const ticketField = tickets.length > 1
    ? `<label>Ticket<select name="ticket_id" required>${tickets.map((t) => `<option value="${esc(t.id)}">${esc(t.name)}${t.capacity ? ` (${esc(t.capacity)} seats)` : ''}</option>`).join('')}</select></label>`
    : '';
  const form = state === 'ended' ? '<p>This event has ended.</p>'
    : `<form method="post" action="/ev/${esc(token)}/register">
        <label>Name<input name="name" required maxlength="160" autocomplete="name"></label>
        <label>Email<input name="email" type="email" required maxlength="254" autocomplete="email"></label>
        <label>People coming (including you)<input name="attendees" type="number" min="1" max="10" value="1"></label>
        ${ticketField}
        <label class="hp" aria-hidden="true">Leave this empty<input name="website" tabindex="-1" autocomplete="off"></label>
        <button type="submit">Reserve my spot</button>
      </form>`;
  const notice = done ? '<p class="ok" role="status">You are signed up. See you there.</p>' : (codeOf(err) ? `<p class="err" role="alert">${esc(SIGNUP_ERRORS[err])}</p>` : '');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><title>${esc(ev.title)}</title>
<style>body{margin:0;font:16px/1.5 system-ui,-apple-system,Segoe UI,sans-serif;color:#1b1f24;background:#fff}main{max-width:640px;margin:0 auto;padding:16px}
h1{font-size:1.6rem;margin:.2em 0}.meta{color:#4a5560;margin:.2em 0 1em}.ok{background:#e8f6ec;padding:8px 12px;border-radius:6px}.err{background:#fde8e8;padding:8px 12px;border-radius:6px}
form{display:grid;gap:10px;margin-top:16px}label{display:grid;gap:4px;font-weight:600}input,select{font:inherit;padding:8px;border:1px solid #b9c1c8;border-radius:6px;min-height:40px}
button{font:inherit;font-weight:600;padding:10px 14px;border:0;border-radius:6px;background:#1f5fbf;color:#fff;min-height:44px;cursor:pointer}
.hp{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}.block{white-space:pre-line;margin:.6em 0}</style></head>
<body><main>
<h1>${esc(ev.title)}</h1>
<p class="meta">${esc(when(ev))}${ev.location ? ` · ${esc(ev.location)}` : ''}</p>
${state === 'ended' ? '<p class="meta">This event has ended.</p>' : ''}
${ev.description ? `<p class="block">${esc(ev.description)}</p>` : ''}
${lines(ev.speakers).length ? `<h2>Speakers</h2><ul>${lines(ev.speakers).map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : ''}
${lines(ev.notices).length ? `<h2>Good to know</h2><ul>${lines(ev.notices).map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : ''}
${notice}
${form}
</main></body></html>`;
}

export default async function eventPublicRoutes(app) {
  app.get('/ev/:token', async (req, reply) => {
    if (!EVENT_TOKEN_RE.test(String(req.params.token || ''))) return reply.code(404).type('text/plain').send('Not found');
    const ev = await publicEvent(req.params.token);
    if (!ev) return reply.code(404).type('text/plain').send('Not found');
    reply.header('Referrer-Policy', 'no-referrer').header('X-Robots-Tag', 'noindex');
    return reply.type('text/html; charset=utf-8').send(eventPage(ev, { token: req.params.token, done: req.query?.done ? '1' : '', err: codeOf(req.query?.err) }));
  });
  app.post('/ev/:token/register', async (req, reply) => {
    const token = String(req.params.token || '');
    if (!EVENT_TOKEN_RE.test(token)) return reply.code(404).type('text/plain').send('Not found');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const mail = emailOf(body.email);
    // Three limits: per address, per event, and per email address (keyed by its hash, so no address is kept in the limiter).
    if (!(await consumeRateLimit(`event-reg:${req.ip}`, { limit: 20, seconds: 3600 }))
      || !(await consumeRateLimit(`event-reg-ev:${hashToken(token)}`, { limit: 300, seconds: 3600 }))
      || (mail && !(await consumeRateLimit(`event-reg-mail:${hashToken(mail)}`, { limit: 5, seconds: 3600 })))) {
      return reply.code(429).type('text/plain').send('Too many sign-ups. Try again later.');
    }
    try {
      await register(token, body);
      // The same answer for every accepted sign-up: a new address, a known one, or one a deleted or merged contact holds.
      return reply.code(303).header('Location', `/ev/${token}?done=1`).send();
    } catch (e) {
      if (!e.crm) throw e;
      return reply.code(303).header('Location', `/ev/${token}?err=${e.signupCode && codeOf(e.signupCode) ? e.signupCode : 'other'}`).send();
    }
  });
}
