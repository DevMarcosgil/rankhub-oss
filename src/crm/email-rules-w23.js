// Pure rules for W2.3 (GHL parity): provider event webhooks, blocked recipient domains, sender verification and priority, per-type sending
// domains, topic preferences, system email wording, header and loop checks, blocklist lookups, send-throttle guidance, builder blocks,
// brand kit from a web page, Google Postmaster Tools mapping. No database, no network: callers pass in what they looked up.
import crypto from 'node:crypto';

export const fail = (status, message) => { const e = new Error(message); e.crm = true; e.statusCode = status; throw e; };
const txt = (v, max) => String(v ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
const EMAIL = /^[^\s<>@,;"']+@[^\s<>@,;"']+\.[^\s<>@,;"']{2,}$/;
const HOST = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
export const emailOk = (v) => EMAIL.test(String(v || '')) && String(v).length <= 254;

// ---------------------------------------------------------------- provider webhooks (D-A1-115)
export const MAILGUN_REPLAY_SECONDS = 300;
const safeEq = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
// Mailgun signs timestamp + token with the account's HTTP webhook signing key (HMAC SHA-256, hex). A call older or newer than the replay window
// is refused, so a captured request cannot be played back later.
export function mailgunSignature(signingKey, timestamp, token) { return crypto.createHmac('sha256', String(signingKey)).update(`${timestamp}${token}`).digest('hex'); }
export function verifyMailgun(signingKey, sig, { nowMs = Date.now(), windowSeconds = MAILGUN_REPLAY_SECONDS } = {}) {
  if (!signingKey) return { ok: false, reason: 'no signing key saved' };
  const ts = String(sig?.timestamp ?? ''); const token = String(sig?.token ?? ''); const given = String(sig?.signature ?? '');
  if (!/^\d{9,12}$/.test(ts) || !token || token.length > 128 || !/^[a-f0-9]{64}$/i.test(given)) return { ok: false, reason: 'bad signature block' };
  if (Math.abs(nowMs / 1000 - Number(ts)) > windowSeconds) return { ok: false, reason: 'timestamp outside the replay window' };
  return safeEq(mailgunSignature(signingKey, ts, token), given.toLowerCase()) ? { ok: true } : { ok: false, reason: 'signature does not match' };
}
const bareId = (v) => String(v ?? '').trim().replace(/^<|>$/g, '').toLowerCase();
// One Mailgun webhook body to { id, kind, address, messageKey, url, reason }; null for an event RankHub does not act on.
export function mailgunEvent(body) {
  const e = body && typeof body === 'object' ? body['event-data'] : null;
  if (!e || typeof e !== 'object') return null;
  const ev = String(e.event || '').toLowerCase();
  const severity = String(e.severity || '').toLowerCase();
  const kind = ev === 'delivered' ? 'delivered' : ev === 'opened' ? 'opened' : ev === 'clicked' ? 'clicked' : ev === 'complained' ? 'complaint' : ev === 'unsubscribed' ? 'unsubscribed'
    : ev === 'failed' ? (severity === 'temporary' ? 'soft_bounce' : 'hard_bounce') : '';
  if (!kind) return null;
  const ds = e['delivery-status'] && typeof e['delivery-status'] === 'object' ? e['delivery-status'] : {};
  const id = txt(e.id, 100) || '';
  if (!id) return null;
  return { id, kind, address: txt(e.recipient, 254).toLowerCase(), messageKey: bareId(e.message?.headers?.['message-id']), url: typeof e.url === 'string' ? e.url.slice(0, 1000) : '',
    code: Number(ds.code) || 0, reason: txt(ds.description || ds.message || e.reason, 200), userAgent: txt(e['client-info']?.['user-agent'], 200) };
}

// ---------------------------------------------------------------- blocked recipient domains (D-A1-118)
export function cleanDomain(raw) {
  let d = String(raw ?? '').trim().toLowerCase();
  if (d.includes('@')) d = d.slice(d.lastIndexOf('@') + 1);
  d = d.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
  if (!HOST.test(d)) fail(400, 'Enter a domain like spam-example.com');
  return d;
}
// A block on example.com also covers mail.example.com.
export function blockedBy(address, blocked) {
  const at = String(address || '').toLowerCase().lastIndexOf('@');
  if (at < 0) return null;
  const domain = String(address).toLowerCase().slice(at + 1);
  for (const b of blocked) if (domain === b || domain.endsWith(`.${b}`)) return b;
  return null;
}
export const blockedMessage = (domain) => `Mail to ${domain} is blocked in Email settings (blocked domains)`;

// ---------------------------------------------------------------- sender verification and priority (D-A1-119, D-A1-122)
export const VERIFY_HOURS = 48;
export const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');
export function newVerifyToken() { const token = crypto.randomBytes(24).toString('base64url'); return { token, hash: hashToken(token) }; }
export const SENDER_PRECEDENCE = [
  ['campaign', 'The campaign\'s own From name and address, when one is set on the campaign.'],
  ['user', 'The From name and address saved by the person who writes or sends the email (Email settings, My sender).'],
  ['workspace', 'The workspace From name and address on Email settings.'],
  ['provider', 'The From address of the first sending provider, when the workspace address is empty.'],
  ['server', 'The server mailbox, last.'],
];
// candidates: { campaign, user, workspace, provider, server } each { name, email } (or null). verified: a Set of lower-case addresses, or null when
// verification is not required. With verification required, the first candidate whose address is verified wins; none verified is a block.
export function pickSender(candidates, { verified = null } = {}) {
  let name = '';
  for (const [k] of SENDER_PRECEDENCE) { const n = txt(candidates?.[k]?.name, 120); if (n) { name = n; break; } }
  let firstUnverified = '';
  for (const [k] of SENDER_PRECEDENCE) {
    const email = String(candidates?.[k]?.email || '').trim().toLowerCase();
    if (!email) continue;
    if (!verified || verified.has(email)) return { email, name, source: k };
    firstUnverified = firstUnverified || email;
  }
  if (verified && firstUnverified) return { email: '', name, source: '', blocked: `The From address ${firstUnverified} is not verified. Confirm it under Email settings (sender verification).` };
  return { email: '', name, source: '' };
}

// ---------------------------------------------------------------- per-type sending domains (D-A2-110)
export const EMAIL_TYPES = { marketing: 'Marketing (campaigns, sequences)', transactional: 'Transactional (one-to-one replies, invoices, notices)', calendar: 'Calendar (booking confirmations and reminders)' };
export const typeOfMessage = ({ campaign, sequence, calendar } = {}) => (calendar ? 'calendar' : campaign || sequence ? 'marketing' : 'transactional');
// The address with its domain swapped for the one assigned to this type; the person part is kept.
export function withTypeDomain(email, domain) {
  const e = String(email || '').trim(); const d = String(domain || '').trim().toLowerCase();
  if (!d || !emailOk(e)) return e;
  return `${e.slice(0, e.lastIndexOf('@'))}@${d}`;
}

// ---------------------------------------------------------------- topics (D-A2-043)
export function cleanTopic(input) {
  const name = txt(input?.name, 80);
  if (name.length < 2) fail(400, 'Give the topic a name of at least 2 characters');
  return { name, description: txt(input?.description, 240) };
}
export const MAX_TOPICS = 20;

// ---------------------------------------------------------------- statistics (D-A1-120, D-A5-066, D-A5-068, GHL-301)
export const DRILL_METRICS = {
  sent: 'Sent', delivered: 'Delivered', opened: 'Opened', clicked: 'Clicked', replied: 'Replied', bounced: 'Bounced', complained: 'Complained', failed: 'Failed', unsubscribed: 'Unsubscribed', not_opened: 'Sent and not opened',
};
// The WHERE parts (on crm_messages m, joined to crm_conversations v) for one metric; the campaign id is bound by the caller.
export function drillWhere(metric) {
  switch (metric) {
    case 'sent': return "m.status='sent'";
    case 'delivered': return "m.status='sent' AND (m.bounce_type IS NULL OR m.bounce_type NOT IN ('hard','soft','complaint'))";
    case 'opened': return 'm.open_count>0';
    case 'clicked': return 'm.click_count>0';
    case 'bounced': return "m.bounce_type IN ('hard','soft')";
    case 'complained': return "m.bounce_type='complaint'";
    case 'failed': return "m.status='failed'";
    case 'not_opened': return "m.status='sent' AND m.open_count=0";
    case 'replied': return "m.sent_at IS NOT NULL AND EXISTS (SELECT 1 FROM crm_messages rp WHERE rp.conversation_id=m.conversation_id AND rp.workspace_id=m.workspace_id AND rp.direction='inbound' AND rp.created_at>m.sent_at)";
    case 'unsubscribed': return "EXISTS (SELECT 1 FROM crm_consent s WHERE s.contact_id=v.contact_id AND s.workspace_id=m.workspace_id AND s.channel='email' AND s.source='Unsubscribe link' AND s.updated_at>=m.sent_at)";
    default: return null;
  }
}
// rows: [{ link_index, unique_clicks, total_clicks }]; urls: the message's stored link list (the same for every recipient of a campaign, so index n means one link).
export function linkTable(rows, urls, delivered = 0) {
  const by = new Map(rows.map((r) => [Number(r.link_index), r]));
  const list = [];
  const n = Math.max(urls.length, ...rows.map((r) => Number(r.link_index) + 1), 0);
  for (let i = 0; i < n; i++) {
    const r = by.get(i);
    const unique = Number(r?.unique_clicks || 0); const total = Number(r?.total_clicks || 0);
    list.push({ index: i, url: typeof urls[i] === 'string' ? urls[i] : '', unique, total, rate: delivered > 0 ? Math.round((unique / delivered) * 1000) / 10 : null });
  }
  return list.sort((a, b) => b.unique - a.unique || b.total - a.total || a.index - b.index);
}
const dayKey = (d) => new Date(d).toISOString().slice(0, 10);
// rows: [{ day: 'YYYY-MM-DD', sent, opened, clicked }]; every day from the first row to the last, zero filled, so the trend has no holes.
export function fillTrend(rows) {
  if (!rows.length) return [];
  const by = new Map(rows.map((r) => [dayKey(r.day), r]));
  const days = [...by.keys()].sort();
  const out = [];
  for (let t = Date.parse(`${days[0]}T00:00:00Z`); t <= Date.parse(`${days[days.length - 1]}T00:00:00Z`); t += 86400000) {
    const k = dayKey(t); const r = by.get(k);
    out.push({ day: k, sent: Number(r?.sent || 0), opened: Number(r?.opened || 0), clicked: Number(r?.clicked || 0) });
  }
  return out;
}
export const ATTRIBUTION_DAYS = 30;
export const tagOk = (t) => { const v = String(t ?? '').trim().toLowerCase(); return v.length >= 1 && v.length <= 50 ? v : null; };

// ---------------------------------------------------------------- header compliance (RFC 5322) and mail loops (D-A1-117)
// headers: [[name, value], ...] exactly as they would go out.
export function checkHeaders(headers, { marketing = false } = {}) {
  const issues = [];
  const add = (id, severity, message, fix) => issues.push({ id, severity, message, fix });
  const list = (headers || []).map(([k, v]) => [String(k), String(v ?? '')]);
  const get = (name) => list.filter(([k]) => k.toLowerCase() === name);
  for (const [k] of list) if (!/^[!-9;-~]+$/.test(k)) add('bad_name', 'high', `The header name "${k.slice(0, 30)}" has characters that are not allowed.`, 'Use letters, numbers and hyphens in header names.');
  for (const name of ['from', 'to', 'subject', 'date', 'message-id', 'reply-to']) if (get(name).length > 1) add(`dup_${name}`, 'high', `${name} appears more than once; the standard allows it once.`, 'Remove the repeated header.');
  for (const [k, v] of list) {
    if (/[\r\n]/.test(v)) add('newline', 'high', `The ${k} header contains a line break inside its value.`, 'Header values must be one line.');
    if (k.length + v.length + 2 > 998) add('too_long', 'high', `The ${k} header is longer than the 998 characters the standard allows.`, 'Shorten it.');
  }
  const from = get('from')[0]?.[1] || '';
  const fromAddr = /<([^<>]+)>/.exec(from)?.[1] || from;
  if (!from) add('no_from', 'high', 'There is no From header.', 'Set a From address in Email settings.');
  else if (!emailOk(fromAddr.trim())) add('bad_from', 'high', 'The From address is not a valid mailbox.', 'Use an address like office@yourdomain.com.');
  const to = get('to')[0]?.[1] || '';
  if (!to) add('no_to', 'medium', 'There is no To header.', 'Every message needs a recipient.');
  const subject = get('subject')[0]?.[1];
  if (subject === undefined || !String(subject).trim()) add('no_subject', 'medium', 'The Subject is empty.', 'Write a subject.');
  const date = get('date')[0]?.[1];
  if (!date) add('no_date', 'medium', 'There is no Date header.', 'The sender adds one automatically.');
  else if (Number.isNaN(Date.parse(date))) add('bad_date', 'medium', 'The Date header cannot be read.', 'Use an RFC 5322 date, for example "Sat, 07 Nov 2026 10:00:00 GMT".');
  const mid = get('message-id')[0]?.[1];
  if (!mid) add('no_message_id', 'medium', 'There is no Message-ID, so bounces and replies cannot be matched to this message.', 'RankHub adds one when it sends.');
  else if (!/^<[^<>\s@]+@[^<>\s@]+>$/.test(mid.trim())) add('bad_message_id', 'medium', 'The Message-ID is not in the form <id@domain>.', 'Use <unique-part@yourdomain.com>.');
  if (!get('mime-version').length) add('no_mime', 'low', 'There is no MIME-Version header.', 'RankHub adds it when it sends.');
  if (marketing) {
    const lu = get('list-unsubscribe')[0]?.[1] || '';
    if (!/<https:\/\/[^<>\s]+>/.test(lu) && !/<mailto:[^<>\s]+>/.test(lu)) add('no_list_unsubscribe', 'high', 'A marketing email needs a List-Unsubscribe header with an https:// or mailto: address.', 'Campaign and sequence emails get one automatically.');
  }
  return { ok: !issues.some((i) => i.severity === 'high'), issues };
}
export const MAX_HOPS = 25;
// h: a lower-case header map { name: value } plus counts. Returns why this message must not be answered or logged as a conversation.
export function detectLoop(h = {}) {
  const reasons = [];
  if (Number(h.received || 0) > MAX_HOPS) reasons.push(`It passed through ${h.received} mail servers (more than ${MAX_HOPS}), which means it is bouncing around.`);
  if (/^rh\./i.test(String(h.messageId || ''))) reasons.push('It carries a RankHub message id: it is one of our own messages coming back.');
  if (String(h.xloop || '').trim()) reasons.push('It carries an X-Loop marker from another mail system.');
  if (String(h.returnPath || '').trim() === '<>' && !/delivery|undeliver|returned|failure/i.test(String(h.subject || ''))) reasons.push('It has an empty return path but is not a delivery notice.');
  return { loop: reasons.length > 0, reasons };
}

// ---------------------------------------------------------------- blocklist lookups (D-A1-117)
export const IP_ZONES = [{ zone: 'zen.spamhaus.org', name: 'Spamhaus ZEN' }, { zone: 'b.barracudacentral.org', name: 'Barracuda' }, { zone: 'bl.spamcop.net', name: 'SpamCop' }];
export const DOMAIN_ZONES = [{ zone: 'dbl.spamhaus.org', name: 'Spamhaus DBL' }, { zone: 'multi.surbl.org', name: 'SURBL' }];
export const reverseIp = (ip) => String(ip).split('.').reverse().join('.');
// A private or reserved address cannot be on a public list, so it is never looked up.
export const publicIpv4 = (v) => ipv4(v) && !/^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|(22[4-9]|2[3-5]\d)\.)/.test(String(v));
export const ipv4 = (v) => /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/.test(String(v));
// An answer in 127.0.0.x is a listing. 127.255.255.x from Spamhaus means "your DNS resolver is not allowed to ask", which is not a verdict.
export function readAnswer(addrs) {
  const a = (addrs || []).filter((x) => /^127\./.test(x));
  if (!a.length) return 'clean';
  if (a.some((x) => x.startsWith('127.255.255.'))) return 'unusable';
  return 'listed';
}
// resolve4(name) -> addresses, rejects with { code: 'ENOTFOUND' | 'ENODATA' } for "not listed". Calls are limited and each one has a timeout.
export async function runBlocklists({ ips = [], domains = [], resolve4, timeoutMs = 4000, ipZones = IP_ZONES, domainZones = DOMAIN_ZONES } = {}) {
  const ask = async (name) => {
    let timer;
    try { return readAnswer(await Promise.race([resolve4(name), new Promise((_, rej) => { timer = setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), timeoutMs); })])); }
    catch (e) { return e.code === 'ENOTFOUND' || e.code === 'ENODATA' ? 'clean' : 'error'; }
    finally { clearTimeout(timer); }
  };
  const results = [];
  for (const ip of ips.filter(publicIpv4).slice(0, 4)) for (const z of ipZones) results.push({ target: ip, kind: 'ip', list: z.name, state: await ask(`${reverseIp(ip)}.${z.zone}`) });
  for (const d of domains.slice(0, 4)) for (const z of domainZones) results.push({ target: d, kind: 'domain', list: z.name, state: await ask(`${d}.${z.zone}`) });
  return { results, listed: results.filter((r) => r.state === 'listed').length, errors: results.filter((r) => r.state === 'error' || r.state === 'unusable').length, checked: results.length };
}

// ---------------------------------------------------------------- sending reputation and throttling (D-A5-065)
export const THROTTLE_RE = /\b(421|450|451|452)\b|\b4\.[27]\.\d\b|rate.?limit|too many|throttl|temporar(y|ily) (deferred|rejected)|try again later|greylist/i;
export const isThrottleReason = (r) => THROTTLE_RE.test(String(r || ''));
export function throttleStatus({ bounceRate = null, attempts = 0, throttled = 0, capped = 0, cap = null, sentToday = 0, paused = false, listed = 0, auth = {}, postmaster = null } = {}) {
  const steps = [];
  let level = 'ok';
  const raise = (l) => { if (['ok', 'watch', 'act'].indexOf(l) > ['ok', 'watch', 'act'].indexOf(level)) level = l; };
  if (paused) { raise('act'); steps.push('Sending is paused because too many addresses bounced. Clean the list (Check addresses), then clear the pause on the deliverability page.'); }
  if (listed > 0) { raise('act'); steps.push(`${listed} blocklist listing${listed === 1 ? '' : 's'} found for your sending address or domain. Ask the list operator for removal and stop mailing cold or old contacts until it clears.`); }
  if (throttled > 0) { raise(throttled >= 5 ? 'act' : 'watch'); steps.push(`${throttled} message${throttled === 1 ? ' was' : 's were'} slowed or deferred by the receiving mail server in the last 7 days. Send in smaller batches (Campaign options, batches), spread them over more hours, and mail your most engaged contacts first.`); }
  if (capped > 0) { raise('watch'); steps.push(`${capped} message${capped === 1 ? ' is' : 's are'} waiting for the daily limit${cap ? ` of ${cap}` : ''}. They go out when the next day starts. Raise the daily limit only as your warmup allows.`); }
  if (bounceRate != null && attempts >= 30) { if (bounceRate >= 3) raise(bounceRate >= 5 ? 'act' : 'watch'); }
  for (const [k, label] of [['spf', 'SPF'], ['dkim', 'DKIM'], ['dmarc', 'DMARC']]) if (auth[k] === false) { raise('act'); steps.push(`${label} fails for your sending domain. Mail without it is throttled or filed as spam by the big inbox providers; fix the record on the sending domains page.`); }
  if (postmaster?.spamRate != null && postmaster.spamRate >= 0.3) { raise('act'); steps.push(`Google reports a spam rate of ${postmaster.spamRate}%. Above 0.3% Gmail starts filing your mail as spam. Mail only people who asked for it and make the unsubscribe link easy to find.`); }
  else if (postmaster?.spamRate != null && postmaster.spamRate >= 0.1) { raise('watch'); steps.push(`Google reports a spam rate of ${postmaster.spamRate}%. Keep it under 0.1%.`); }
  if (postmaster?.reputation && /low|bad/i.test(postmaster.reputation)) { raise('act'); steps.push(`Google rates your domain reputation ${postmaster.reputation}. Send less, to engaged people only, until it recovers.`); }
  const headline = level === 'ok' ? 'Nothing is limiting your email right now.' : level === 'watch' ? 'Some of your email is being slowed. Nothing is blocked yet.' : 'Your email needs attention before you send more.';
  if (!steps.length) steps.push('Keep the bounce rate under 3%, unsubscribes under 0.5% and send only to people who agreed to hear from you.');
  return { level, headline, steps };
}

// ---------------------------------------------------------------- system email wording (D-A1-123)
export const SECURITY_LINE = { password_reset: 'If you did not request it, ignore this email.', email_verify: 'If you did not request it, ignore this email.', invitation: 'If you did not expect it, ignore this email.', email_change_code: 'If you did not ask for this, ignore this message.' };
export const SYSTEM_EMAILS = {
  password_reset: { label: 'Password reset', when: 'Someone asks to reset a password.', vars: ['link', 'expires'], required: ['link'], subject: 'Reset your RankHub password', body: 'Reset your password: {{link}}\n\nThis link expires in {{expires}} and can be used once.' },
  email_verify: { label: 'Email verification', when: 'A new sign-in email address needs confirming.', vars: ['link', 'expires'], required: ['link'], subject: 'Verify your RankHub email', body: 'Confirm your email address: {{link}}\n\nThis link expires in {{expires}} and can be used once.' },
  invitation: { label: 'Team invitation', when: 'An owner or admin invites a person.', vars: ['link'], required: ['link'], subject: 'You are invited to RankHub', body: 'Join your team\'s RankHub workspace: {{link}}\n\nThis invitation expires in seven days.' },
  email_change_code: { label: 'Email change code', when: 'A person changes their sign-in email.', vars: ['code'], required: ['code'], subject: 'Your RankHub email change code', body: 'Your code is {{code}}. It works for 15 minutes.' },
};
// Sent by the system and not editable: shown so the list is complete. Their legal parts are added by the sender, always.
export const FIXED_EMAILS = [
  { label: 'Campaign and sequence emails', when: 'You send a campaign or a sequence step.', fixed: 'The unsubscribe link, the List-Unsubscribe header and your sender identity are added to every one and cannot be removed.' },
  { label: 'Staff notifications', when: 'A mention, a task or a message arrives.', fixed: 'Each person controls which ones they get under Notifications.' },
  { label: 'Report and export emails', when: 'A scheduled report or a data export is ready.', fixed: 'They carry a sign-in link or an attachment only your own team can open.' },
];
const URLISH = /(?:https?:\/\/|www\.|\b[a-z0-9-]+\.(?:com|net|org|io|co|info|biz|xyz|ru|cn|top|click|link)\b)/i;
const TOKEN = /\{\{\s*([a-z_.]+)\s*\}\}/g;
export function cleanSystemTemplate(key, input) {
  const def = SYSTEM_EMAILS[key];
  if (!def) fail(404, 'That system email cannot be edited');
  const subject = txt(input?.subject, 200);
  const body = String(input?.body ?? '').replace(/\r\n/g, '\n').trim();
  if (!subject) fail(400, 'The subject cannot be empty');
  if (body.length < 10 || body.length > 2000) fail(400, 'The message must be 10 to 2000 characters');
  if (/<[a-z!/][^>]*>/i.test(body)) fail(400, 'Write the message as plain text; HTML is not allowed here');
  const used = new Set();
  for (const m of `${subject}\n${body}`.matchAll(TOKEN)) { if (!def.vars.includes(m[1])) fail(400, `{{${m[1]}}} is not available in this email. You can use: ${def.vars.map((v) => `{{${v}}}`).join(', ')}`); used.add(m[1]); }
  for (const r of def.required) if (!new Set([...body.matchAll(TOKEN)].map((m) => m[1])).has(r)) fail(400, `The message must keep {{${r}}}: it is how the person gets the ${r === 'link' ? 'link' : 'code'} they need.`);
  if (URLISH.test(body.replace(TOKEN, ''))) fail(400, 'Do not type web addresses here. The sign-in link is added through {{link}}.');
  if (URLISH.test(subject.replace(TOKEN, ''))) fail(400, 'Do not put a web address in the subject.');
  return { subject, body };
}
// The text that goes out. The security sentence is always the last thing in the message, whatever the workspace wrote.
export function renderSystemEmail(key, saved, vars = {}) {
  const def = SYSTEM_EMAILS[key];
  const t = saved && saved.subject && saved.body ? saved : { subject: def.subject, body: def.body };
  const fill = (s) => String(s).replace(TOKEN, (_, v) => (def.vars.includes(v) ? String(vars[v] ?? '') : ''));
  let body = fill(t.body).trim();
  const line = SECURITY_LINE[key];
  body = body.replace(line, '').trim();
  return { subject: fill(t.subject).replace(/[\r\n]+/g, ' ').trim().slice(0, 200), text: `${body} ${line}`.replace(/ +\n/g, '\n') };
}

// ---------------------------------------------------------------- builder blocks (GHL-291)
export const SOCIAL_NETWORKS = { facebook: 'Facebook', instagram: 'Instagram', x: 'X', linkedin: 'LinkedIn', youtube: 'YouTube', tiktok: 'TikTok', pinterest: 'Pinterest', google: 'Google', nextdoor: 'Nextdoor', yelp: 'Yelp', website: 'Website' };
export const SOCIAL_COLORS = { facebook: '#1d4ed8', instagram: '#be185d', x: '#111827', linkedin: '#0369a1', youtube: '#b91c1c', tiktok: '#0f172a', pinterest: '#be123c', google: '#15803d', nextdoor: '#15803d', yelp: '#b91c1c', website: '#374151' };
// "label | https://..." one per line.
export function parseItems(raw, { max, what = 'link', networks = false, safeUrl }) {
  const lines = (Array.isArray(raw) ? raw : String(raw ?? '').split(/\r?\n/)).map((l) => (typeof l === 'string' ? l : `${l.label || l.network || ''} | ${l.url || ''}`).trim()).filter(Boolean);
  if (!lines.length) fail(400, `Add at least one ${what}`);
  if (lines.length > max) fail(400, `Use up to ${max} ${what}s`);
  return lines.map((l, i) => {
    const cut = l.indexOf('|');
    if (cut < 0) fail(400, `Line ${i + 1}: write "${networks ? 'network' : 'label'} | address"`);
    const label = txt(l.slice(0, cut), 40);
    const url = safeUrl(txt(l.slice(cut + 1), 500), { link: true });
    if (!url || !/^https?:/i.test(url)) fail(400, `Line ${i + 1}: the ${what} needs an https:// address`);
    if (networks) {
      const net = label.toLowerCase();
      if (!SOCIAL_NETWORKS[net]) fail(400, `Line ${i + 1}: network must be one of ${Object.keys(SOCIAL_NETWORKS).join(', ')}`);
      return { network: net, url };
    }
    if (!label) fail(400, `Line ${i + 1}: write "label | address"`);
    return { label, url };
  });
}
export function videoThumb(url) {
  let u; try { u = new URL(String(url)); } catch { return ''; }
  const host = u.hostname.replace(/^www\./, '');
  let id = '';
  if (host === 'youtu.be') id = u.pathname.slice(1).split('/')[0];
  else if (/(^|\.)youtube\.com$/.test(host)) id = u.searchParams.get('v') || (/^\/(shorts|embed)\/([\w-]{6,20})/.exec(u.pathname) || [])[2] || '';
  return /^[\w-]{6,20}$/.test(id) ? `https://img.youtube.com/vi/${id}/hqdefault.jpg` : '';
}

// ---------------------------------------------------------------- brand kit from a web page (GHL-320)
const HEX6 = /#([0-9a-f]{6})\b/gi;
const HEX3 = /#([0-9a-f]{3})\b(?![0-9a-f])/gi;
export function kitFromHtml(html, baseUrl, { max = { colors: 10, fonts: 5 } } = {}) {
  const src = String(html || '').slice(0, 400000);
  const abs = (u) => { if (!String(u || '').trim()) return ''; try { const x = new URL(String(u).trim(), baseUrl); return /^https?:$/.test(x.protocol) ? x.href : ''; } catch { return ''; } };
  const meta = (name) => { const m = new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*>`, 'i').exec(src); const c = m && /content=["']([^"']*)["']/i.exec(m[0]); return c ? c[1] : ''; };
  const title = txt((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(src) || [])[1] || meta('og:site_name'), 120);
  const ogImage = abs(meta('og:image'));
  const imgLogo = (() => { for (const m of src.matchAll(/<img\b[^>]*>/gi)) if (/logo/i.test(m[0])) { const s = /\bsrc=["']([^"']+)["']/i.exec(m[0]); if (s && abs(s[1])) return abs(s[1]); } return ''; })();
  const icons = [...src.matchAll(/<link\b[^>]*rel=["'][^"']*icon[^"']*["'][^>]*>/gi)].map((m) => abs((/href=["']([^"']+)["']/i.exec(m[0]) || [])[1] || '')).filter(Boolean);
  const counts = new Map();
  const bump = (h, w) => { const c = h.toLowerCase(); if (['#ffffff', '#000000'].includes(c)) w = 0.2; counts.set(c, (counts.get(c) || 0) + w); };
  const theme = meta('theme-color'); if (/^#[0-9a-f]{6}$/i.test(theme)) bump(theme, 50);
  const css = `${[...src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n')}\n${[...src.matchAll(/style=["']([^"']*)["']/gi)].map((m) => m[1]).join('\n')}`;
  for (const m of css.matchAll(HEX6)) bump(`#${m[1]}`, 1);
  for (const m of css.matchAll(HEX3)) bump(`#${m[1][0]}${m[1][0]}${m[1][1]}${m[1][1]}${m[1][2]}${m[1][2]}`, 1);
  const colors = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([c]) => c).slice(0, max.colors);
  const fonts = [];
  const addFont = (f) => { const n = String(f).replace(/\+/g, ' ').replace(/["']/g, '').trim(); if (/^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$/.test(n) && !/^(inherit|initial|sans-serif|serif|monospace|system-ui|arial|helvetica|times new roman|georgia|verdana|tahoma|cursive|fantasy)$/i.test(n) && !fonts.includes(n)) fonts.push(n); };
  for (const m of src.matchAll(/fonts\.googleapis\.com\/css2?\?[^"'\s>]*/gi)) for (const f of m[0].matchAll(/family=([^&:;"']+)/gi)) addFont(decodeURIComponent(f[1]));
  for (const m of css.matchAll(/font-family\s*:\s*([^;}{]+)/gi)) for (const f of m[1].split(',').slice(0, 1)) addFont(f);
  return { title, logo_url: imgLogo || ogImage || icons[0] || '', logo2_url: ogImage && ogImage !== (imgLogo || ogImage) ? ogImage : icons[0] && icons[0] !== (imgLogo || ogImage) ? icons[0] : '', colors, fonts: fonts.slice(0, max.fonts) };
}

// ---------------------------------------------------------------- Google Postmaster Tools (D-A2-045)
export const POSTMASTER_HOST = 'gmailpostmastertools.googleapis.com';
export const POSTMASTER_TOKEN_URL = 'https://oauth2.googleapis.com/token';
// The newest trafficStats entry from the v1 API -> what the page shows.
export function mapPostmaster(body) {
  const rows = Array.isArray(body?.trafficStats) ? body.trafficStats : [];
  const t = rows[0];
  if (!t) return { date: '', spamRate: null, reputation: '', spfRate: null, dkimRate: null, dmarcRate: null, tlsRate: null };
  const pct = (v) => (typeof v === 'number' ? Math.round(v * 10000) / 100 : null);
  const date = /\/trafficStats\/(\d{8})$/.exec(String(t.name || ''))?.[1];
  return { date: date ? `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6)}` : '', spamRate: pct(t.userReportedSpamRatio), reputation: txt(t.domainReputation, 20).toLowerCase(),
    spfRate: pct(t.spfSuccessRatio), dkimRate: pct(t.dkimSuccessRatio), dmarcRate: pct(t.dmarcSuccessRatio), tlsRate: pct(t.inboundEncryptionRatio) };
}
