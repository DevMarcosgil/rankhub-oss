// GHL parity lane 12 (2026-10-19), Email marketing and LC Email: the pure rules. No database, no network, no clock
// unless a function takes `now`. Unit-tested in test/ghl-email.pure.test.js; the modules that do I/O
// (campaign-run.js, email-health.js) call these.
//
//   spin / addUtm / parseUtm        text variations per recipient and link tagging
//   bestSendHour / nextAtHour       Smart Send (the busiest hour of the last 60 days of opens)
//   parseAb / assignAb / pickWinner A/B subject tests
//   classifySmtpFailure / parseDsn  hard and soft bounces from our own SMTP send and from bounce mail in the mailbox
//   bounceHealth / penaltyHours     warn and suspend rules
//   warmupLimit                     the daily ramp for a new sending domain
//   validateSyntax / validateAddress  address checks before sending
//   domainRecords / evaluateDomainDns / reputationAdvice
import { localParts, zonedAt, minutesOf, inQuietWindow, validZone, DEFAULTS } from './comm-rules.js';

export const fail = (status, message) => { const e = new Error(message); e.crm = true; e.statusCode = status; throw e; };
// store.js owns CrmError; this file avoids importing it so the pure tests need no database. Callers that need the
// shared class re-throw through store.fail with the same message.

// ---------------------------------------------------------------- spintax
// {Hi|Hello|Hey} picks one option per group, the same option for the same seed. {{merge.fields}} are left alone and
// groups may nest ({Good {morning|day}|Hello}).
function fnv(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h >>> 0;
}
export function spin(text, seed = '') {
  const kept = [];
  let s = String(text ?? '').replace(/\{\{[\s\S]*?\}\}/g, (t) => { kept.push(t); return `\u0000${kept.length - 1}\u0000`; });
  const inner = /\{([^{}]*\|[^{}]*)\}/;
  let n = 0;
  for (let guard = 0; guard < 500; guard++) {
    const m = inner.exec(s);
    if (!m) break;
    const options = m[1].split('|');
    const pick = options[fnv(`${seed}|${n++}|${m.index}`) % options.length];
    s = s.slice(0, m.index) + pick + s.slice(m.index + m[0].length);
  }
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => kept[Number(i)]);
}
export const hasSpintax = (text) => /(^|[^{])\{[^{}]*\|[^{}]*\}/.test(String(text ?? '').replace(/\{\{[\s\S]*?\}\}/g, ''));

// ---------------------------------------------------------------- UTM
const UTM_KEYS = ['source', 'medium', 'campaign', 'term', 'content'];
const UTM_VALUE = /^[A-Za-z0-9 _.\-+]{1,100}$/;
// Form input to the stored object. Empty values are dropped; a bad value is refused with a plain message.
export function parseUtm(input) {
  let v = input;
  if (typeof v === 'string') { if (!v.trim()) return {}; try { v = JSON.parse(v); } catch { fail(400, 'UTM settings must be valid JSON'); } }
  if (!v || typeof v !== 'object') return {};
  const out = {};
  for (const k of UTM_KEYS) {
    const raw = v[k] ?? v[`utm_${k}`];
    if (raw == null || String(raw).trim() === '') continue;
    const s = String(raw).trim();
    if (!UTM_VALUE.test(s)) fail(400, `UTM ${k} can use letters, numbers, spaces and . _ - + only (up to 100 characters)`);
    out[k] = s;
  }
  return out;
}
// Adds utm_* to an http(s) link. A link that already carries a utm_ value keeps it. mailto:, tel: and anything else
// comes back unchanged.
export function addUtm(href, utm) {
  const keys = UTM_KEYS.filter((k) => utm && utm[k]);
  if (!keys.length) return href;
  let u;
  try { u = new URL(String(href)); } catch { return href; }
  if (!['http:', 'https:'].includes(u.protocol)) return href;
  for (const k of keys) if (!u.searchParams.has(`utm_${k}`)) u.searchParams.set(`utm_${k}`, utm[k]);
  return u.href;
}

// ---------------------------------------------------------------- Smart Send
// stamps: the opened_at times (Date or ISO) of the audience's emails over the last 60 days. The best hour is the hour of
// the day (in tz) with the most opens, ignoring hours that start inside quiet hours. Fewer than minSamples opens means
// there is no pattern to follow: the fallback hour is used and the result says so.
export function bestSendHour(stamps, { tz = DEFAULTS.quiet_tz, quiet_start = DEFAULTS.quiet_start, quiet_end = DEFAULTS.quiet_end, minSamples = 5, fallbackHour = 10 } = {}) {
  const zone = validZone(tz) ? tz : DEFAULTS.quiet_tz;
  const qs = minutesOf(quiet_start); const qe = minutesOf(quiet_end);
  const counts = Array(24).fill(0);
  let samples = 0;
  for (const s of stamps || []) {
    const d = s instanceof Date ? s : new Date(s);
    if (Number.isNaN(d.getTime())) continue;
    counts[localParts(d, zone).h]++; samples++;
  }
  const allowed = (h) => !inQuietWindow(h * 60, qs, qe);
  let best = -1;
  for (let h = 0; h < 24; h++) if (allowed(h) && counts[h] > 0 && (best < 0 || counts[h] > counts[best])) best = h;
  if (samples < minSamples || best < 0) return { hour: fallbackHour, samples, basis: 'default', counts };
  return { hour: best, samples, basis: 'engagement', counts };
}
// The next instant the wall clock in tz reads `hour`:00 (today if still ahead, else tomorrow).
export function nextAtHour(now, hour, tz = DEFAULTS.quiet_tz) {
  const zone = validZone(tz) ? tz : DEFAULTS.quiet_tz;
  const today = zonedAt(now, zone, 0, hour * 60);
  return today.getTime() > now.getTime() ? today : zonedAt(now, zone, 1, hour * 60);
}

// ---------------------------------------------------------------- A/B subject tests
export const AB_LIMITS = { minVariants: 2, maxVariants: 3, minPct: 5, maxPct: 50, minHours: 1, maxHours: 168 };
// input: { variants: [subject, ...] | newline text, test_pct, wait_hours, winner_by }
export function parseAb(input) {
  if (input == null || input === '' || input === false) return null;
  let v = input;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { fail(400, 'A/B settings must be valid JSON'); } }
  let list = v.variants;
  if (typeof list === 'string') list = list.split(/\r?\n/);
  list = (Array.isArray(list) ? list : []).map((s) => String(s ?? '').trim()).filter(Boolean);
  if (list.length === 0) return null; // nothing typed: no test
  if (list.length < AB_LIMITS.minVariants || list.length > AB_LIMITS.maxVariants) fail(400, `An A/B test needs ${AB_LIMITS.minVariants} or ${AB_LIMITS.maxVariants} subject lines`);
  if (list.some((s) => s.length > 200)) fail(400, 'A subject line is too long (200 characters)');
  if (new Set(list.map((s) => s.toLowerCase())).size !== list.length) fail(400, 'The subject lines must differ');
  const pct = Number(v.test_pct ?? 20); const hours = Number(v.wait_hours ?? 24);
  if (!Number.isInteger(pct) || pct < AB_LIMITS.minPct || pct > AB_LIMITS.maxPct) fail(400, `Test group is ${AB_LIMITS.minPct}-${AB_LIMITS.maxPct} percent of the audience`);
  if (!Number.isInteger(hours) || hours < AB_LIMITS.minHours || hours > AB_LIMITS.maxHours) fail(400, `Wait ${AB_LIMITS.minHours}-${AB_LIMITS.maxHours} hours before picking the winner`);
  const by = v.winner_by === 'clicks' ? 'clicks' : 'opens';
  return { variants: list, test_pct: pct, wait_hours: hours, winner_by: by };
}
// Which messages go to which variant. ids are message ids; the test group is chosen by a stable shuffle of the ids so the
// same send always splits the same way. Every variant gets at least one message when the audience is big enough.
export function assignAb(ids, ab) {
  const n = ids.length; const v = ab.variants.length;
  const want = Math.max(v, Math.round(n * ab.test_pct / 100));
  if (n < v * 2) return { test: new Map(), rest: [...ids] }; // too small to test: send the whole thing with the first subject
  const order = [...ids].sort((a, b) => fnv(`ab|${a}`) - fnv(`ab|${b}`) || a - b);
  const test = new Map();
  order.slice(0, Math.min(want, n - v)).forEach((id, i) => test.set(id, i % v));
  return { test, rest: order.slice(test.size).sort((a, b) => a - b) };
}
// stats: [{ variant, sent, opens, clicks }]. The highest rate wins; a tie goes to the earlier subject; no sends at all
// means the first subject and a note saying so.
export function pickWinner(stats, by = 'opens') {
  const key = by === 'clicks' ? 'clicks' : 'opens';
  const rates = stats.map((s) => ({ variant: s.variant, sent: Number(s.sent) || 0, count: Number(s[key]) || 0, rate: Number(s.sent) > 0 ? (Number(s[key]) || 0) / Number(s.sent) : 0 }));
  if (!rates.some((r) => r.sent > 0)) return { winner: rates.length ? rates[0].variant : 0, rates, note: 'No test email was sent, so the first subject was used.' };
  let best = rates[0];
  for (const r of rates) if (r.rate > best.rate || (r.rate === best.rate && r.variant < best.variant && r.sent > 0)) best = r;
  return { winner: best.variant, rates, note: best.rate === 0 ? 'Nobody opened or clicked yet, so the first subject was used.' : '' };
}

// ---------------------------------------------------------------- batches
export function batchSettings(input, { max = 5000 } = {}) {
  const size = input.batch_size === '' || input.batch_size == null ? 0 : Number(input.batch_size);
  const gap = input.batch_gap_min === '' || input.batch_gap_min == null ? 0 : Number(input.batch_gap_min);
  if (!Number.isInteger(size) || size < 0 || size > max) fail(400, `Batch size is 0 (all at once) to ${max}`);
  if (!Number.isInteger(gap) || gap < 0 || gap > 10080) fail(400, 'Minutes between batches is 0 to 10080 (one week)');
  if (size > 0 && gap < 1) fail(400, 'Set the minutes between batches');
  return { size, gap };
}

// ---------------------------------------------------------------- bounces
// mail.js reports a refused recipient as "SMTP <code> after <step>" (the step is 'recipient' for RCPT TO; older callers
// say 'RCPT'). Only a refusal at the recipient step says anything about the ADDRESS; a connection, login or content
// failure is our side and never suppresses a contact.
export function classifySmtpFailure(reason) {
  const m = /SMTP (\d{3})(?: ([245]\.\d{1,3}\.\d{1,3}))? after (recipient|RCPT)/i.exec(String(reason || ''));
  if (!m) return { bounce: false };
  const code = Number(m[1]);
  const status = m[2] || '';
  if (code >= 400 && code < 500) return { bounce: true, kind: 'soft', code: String(code), status };
  if (code === 552) return { bounce: true, kind: 'soft', code: String(code), status: status || '5.2.2' }; // mailbox full
  if (code >= 500 && code < 600) return { bounce: true, kind: 'hard', code: String(code), status };
  return { bounce: false };
}
const EMAIL_IN_TEXT = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/;
// A bounce notice (DSN) read from the mailbox. Returns null for anything that is not one.
export function parseDsn({ from = '', subject = '', text = '' } = {}) {
  const sender = /mailer-daemon|postmaster|mail delivery (sub)?system|mail-daemon/i.test(String(from));
  const subj = /undeliver|delivery status notification|failure notice|returned mail|mail delivery failed|delivery has failed|could not be delivered|delivery failure|message not delivered/i.test(String(subject));
  if (!sender && !subj) return null;
  const body = String(text || '').slice(0, 20000);
  const fromAddr = String(from).toLowerCase();
  const rcpt = /Final-Recipient:\s*rfc822;\s*<?([^\s>;]+)/i.exec(body) || /Original-Recipient:\s*rfc822;\s*<?([^\s>;]+)/i.exec(body)
    || /(?:to|for|recipient|address)[^<\n]{0,60}<([^<>\s]+@[^<>\s]+)>/i.exec(body);
  let recipient = rcpt ? rcpt[1] : '';
  if (!recipient) { for (const m of body.matchAll(new RegExp(EMAIL_IN_TEXT, 'g'))) { if (m[0].toLowerCase() !== fromAddr && !/mailer-daemon|postmaster/i.test(m[0])) { recipient = m[0]; break; } } }
  recipient = recipient.replace(/[>.,;]+$/, '').toLowerCase();
  if (!recipient || !EMAIL_IN_TEXT.test(recipient)) return null;
  const st = /Status:\s*([245]\.\d{1,3}\.\d{1,3})/i.exec(body) || /\b([245]\.\d{1,3}\.\d{1,3})\b/.exec(body);
  const status = st ? st[1] : '';
  let kind = 'hard';
  if (status) {
    if (status.startsWith('4')) kind = 'soft';
    else if (status.startsWith('5.2.2') || status.startsWith('5.7')) kind = 'soft'; // mailbox full, policy block
  } else if (/mailbox (is )?full|over quota|temporar|try again later/i.test(body)) kind = 'soft';
  const idm = /(rh\.(\d{1,15})\.[a-f0-9]{12}@[A-Za-z0-9.-]+)/i.exec(body);
  const reasonLine = (/(?:Diagnostic-Code:|Reason:)\s*([^\r\n]{5,200})/i.exec(body) || [])[1] || (body.split(/\r?\n/).find((l) => /(550|551|553|554|5\.1\.1|does not exist|user unknown|unknown user|no such user)/i.test(l)) || '');
  return { recipient, status, kind, messageId: idm ? Number(idm[2]) : null, providerMessageId: idm ? idm[1].toLowerCase() : '', reason: reasonLine.trim().slice(0, 240) };
}
// Soft bounces that repeat turn hard: this many in this many days.
export const SOFT_TO_HARD = { count: 3, days: 30 };

// ---------------------------------------------------------------- bounce health (warn, then suspend)
export const HEALTH = { windowDays: 7, warnPct: 3, suspendPct: 5, warnMin: 30, suspendMin: 50, penaltyHours: [24, 72, 168], strikeResetDays: 30 };
export function bounceHealth({ attempts, hard }, cfg = HEALTH) {
  const a = Number(attempts) || 0; const h = Number(hard) || 0;
  const rate = a > 0 ? (h / a) * 100 : 0;
  let level = 'ok';
  if (a >= cfg.suspendMin && rate >= cfg.suspendPct) level = 'suspend';
  else if (a >= cfg.warnMin && rate >= cfg.warnPct) level = 'warn';
  else if (a < cfg.warnMin) level = 'low_volume';
  return { attempts: a, hard: h, rate: Math.round(rate * 100) / 100, level };
}
// Strike 1 pauses sending for a day, strike 2 for three days, strike 3 and later for a week. Strikes older than
// strikeResetDays no longer count.
export function penaltyHours(strike, cfg = HEALTH) { return cfg.penaltyHours[Math.min(Math.max(1, strike), cfg.penaltyHours.length) - 1]; }

// ---------------------------------------------------------------- warmup
// The daily ceiling for a new sending domain, by days since the warmup began (day 0 = the first day). After the ramp ends
// there is no ceiling from warmup. These stages are RankHub's own conservative ramp, not a provider promise.
export const WARMUP_PLANS = {
  standard: [50, 100, 200, 400, 800, 1500, 2500, 4000, 6000, 10000],
  gentle: [20, 40, 80, 150, 300, 500, 800, 1200, 1800, 2500, 3500, 5000, 7500, 10000],
};
export function warmupLimit(plan, startedOn, today) {
  const stages = WARMUP_PLANS[plan] || WARMUP_PLANS.standard;
  const a = Date.parse(`${String(startedOn).slice(0, 10)}T00:00:00Z`); const b = Date.parse(`${String(today).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const day = Math.round((b - a) / 86400000);
  if (day < 0) return { day, limit: stages[0], done: false };
  if (day >= stages.length) return { day, limit: null, done: true };
  return { day, limit: stages[day], done: false };
}

// ---------------------------------------------------------------- address checks
const DISPOSABLE = new Set(['mailinator.com', 'guerrillamail.com', 'guerrillamail.net', '10minutemail.com', 'tempmail.com', 'temp-mail.org', 'throwawaymail.com', 'yopmail.com', 'trashmail.com', 'getnada.com', 'sharklasers.com', 'maildrop.cc', 'dispostable.com', 'fakeinbox.com', 'mintemail.com', 'mohmal.com', 'emailondeck.com', 'tempinbox.com', 'spamgourmet.com', 'mytemp.email']);
const ROLE = new Set(['admin', 'administrator', 'postmaster', 'hostmaster', 'webmaster', 'abuse', 'noreply', 'no-reply', 'donotreply', 'do-not-reply', 'info', 'sales', 'support', 'contact', 'office', 'billing', 'help', 'hello', 'team', 'mail', 'marketing', 'jobs', 'careers', 'hr', 'security', 'root']);
const TYPOS = { 'gmial.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gamil.com': 'gmail.com', 'gmail.co': 'gmail.com', 'gmail.con': 'gmail.com', 'gnail.com': 'gmail.com', 'hotmial.com': 'hotmail.com', 'hotmail.con': 'hotmail.com', 'yaho.com': 'yahoo.com', 'yahooo.com': 'yahoo.com', 'yahoo.con': 'yahoo.com', 'outlok.com': 'outlook.com', 'outlook.con': 'outlook.com', 'icloud.con': 'icloud.com', 'iclod.com': 'icloud.com', 'comcast.nt': 'comcast.net', 'aol.con': 'aol.com' };
export function validateSyntax(address) {
  const a = String(address ?? '').trim();
  if (!a) return { ok: false, reason: 'No address' };
  if (a.length > 254) return { ok: false, reason: 'Address is too long' };
  if (/\s/.test(a) || /[<>,;"()\[\]\\]/.test(a)) return { ok: false, reason: 'Address has characters an email address cannot have' };
  const parts = a.split('@');
  if (parts.length !== 2) return { ok: false, reason: 'Address needs exactly one @' };
  const [local, domain] = parts;
  if (!local || local.length > 64) return { ok: false, reason: 'The part before @ is empty or too long' };
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return { ok: false, reason: 'The part before @ has a misplaced dot' };
  const labels = domain.split('.');
  if (labels.length < 2 || labels.some((l) => !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(l))) return { ok: false, reason: 'The domain is not valid' };
  if (!/^[A-Za-z]{2,24}$/.test(labels[labels.length - 1])) return { ok: false, reason: 'The domain ending is not valid' };
  return { ok: true, local: local.toLowerCase(), domain: domain.toLowerCase() };
}
const SOFT_DNS = new Set(['ESERVFAIL', 'ETIMEOUT', 'ETIMEDOUT', 'ECONNREFUSED', 'EREFUSED', 'ECONNRESET', 'EAI_AGAIN']);
// resolveMx(domain) -> [{ exchange, priority }] ; throws with code ENOTFOUND / ENODATA when the domain has none.
export async function validateAddress(address, { resolveMx } = {}) {
  const addr = String(address ?? '').trim().toLowerCase();
  const syn = validateSyntax(addr);
  if (!syn.ok) return { address: addr, result: 'invalid', reason: syn.reason, suggestion: '' };
  const suggestion = TYPOS[syn.domain] ? `${syn.local}@${TYPOS[syn.domain]}` : '';
  let mx = null;
  if (resolveMx) {
    try { mx = await resolveMx(syn.domain); } catch (e) {
      if (SOFT_DNS.has(e?.code)) return { address: addr, result: 'unknown', reason: 'The domain could not be checked right now', suggestion };
      mx = [];
    }
    if (!mx || !mx.length) return { address: addr, result: 'invalid', reason: 'This domain does not accept email (no mail server found)', suggestion };
  }
  if (suggestion) return { address: addr, result: 'risky', reason: `Possible typo: did you mean ${suggestion}?`, suggestion };
  if (DISPOSABLE.has(syn.domain)) return { address: addr, result: 'risky', reason: 'A throwaway-address service', suggestion: '' };
  if (ROLE.has(syn.local)) return { address: addr, result: 'risky', reason: 'A shared role address (nobody in particular reads it)', suggestion: '' };
  return { address: addr, result: 'valid', reason: '', suggestion: '' };
}

// ---------------------------------------------------------------- sending domains
const HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
export const cleanHost = (v, label = 'Domain') => {
  const s = String(v ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
  if (!s || s.length > 190 || !HOST.test(s)) fail(400, `${label} must be a host name such as mail.example.com`);
  return s;
};
// The records to add at the DNS host, in our words. dkimValue is what the email provider shows for the selector; until it
// is saved the DKIM row says where to find it.
export function domainRecords({ domain, trackingHost = '', dkimSelector = '', dkimValue = '', dkimKind = 'txt', spfInclude = '', appHost = '' }) {
  const recs = [
    { key: 'spf', label: 'SPF', type: 'TXT', name: domain, value: `v=spf1 ${spfInclude ? `include:${spfInclude} ` : ''}~all`, required: true, note: spfInclude ? 'If the domain already has an SPF record, add the include: part to it. A domain may have only one SPF record.' : 'Add the include: for your email provider (it publishes one), keep any existing includes, and keep a single SPF record.' },
    { key: 'dkim', label: 'DKIM', type: dkimKind === 'cname' ? 'CNAME' : 'TXT', name: `${dkimSelector || '<selector>'}._domainkey.${domain}`, value: dkimValue || '(your email provider shows this value when you turn on DKIM signing; save it here to verify it)', required: true, note: 'Signs your mail so receivers can tell it is really from you.' },
    { key: 'dmarc', label: 'DMARC', type: 'TXT', name: `_dmarc.${domain}`, value: `v=DMARC1; p=none; rua=mailto:dmarc@${domain}`, required: true, note: 'Start with p=none to watch reports, then tighten to quarantine once SPF and DKIM pass.' },
  ];
  if (trackingHost) recs.push({ key: 'tracking', label: 'Link tracking', type: 'CNAME', name: trackingHost, value: appHost || '(this app\'s host name)', required: true, note: 'Lets links and the open pixel use your own domain. It needs a certificate on that host for https.' });
  recs.push({ key: 'mx', label: 'Receiving mail (MX)', type: 'MX', name: domain, value: '(your mailbox provider\'s mail server)', required: false, note: 'Not needed to send, but replies and bounce notices need the domain to have an MX record.' });
  return recs;
}
const joinTxt = (rows) => (rows || []).map((r) => (Array.isArray(r) ? r.join('') : String(r)));
const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
// lookups: { spf: [[txt]], dkim: [[txt]] (kind txt) | dkimCname: [name], dmarc: [[txt]], tracking: [cname], mx: [{exchange}] }
export function evaluateDomainDns(d, lookups = {}) {
  const spfRec = joinTxt(lookups.spf).find((r) => /^v=spf1(\s|$)/i.test(r.trim())) || '';
  const spf = spfRec ? { ok: !d.spfInclude || norm(spfRec).includes(`include:${norm(d.spfInclude)}`), found: spfRec.slice(0, 300), detail: spfRec && d.spfInclude && !norm(spfRec).includes(`include:${norm(d.spfInclude)}`) ? `The SPF record does not include ${d.spfInclude}` : '' } : { ok: false, found: '', detail: 'No SPF record found' };
  let dkim;
  if (d.dkimKind === 'cname') {
    const got = (lookups.dkimCname || []).map((x) => String(x).replace(/\.$/, '').toLowerCase());
    dkim = got.length ? { ok: !d.dkimValue || got.includes(String(d.dkimValue).replace(/\.$/, '').toLowerCase()), found: got[0], detail: '' } : { ok: false, found: '', detail: 'No DKIM record found at that name' };
  } else {
    const rec = joinTxt(lookups.dkim).find((r) => /(^|;)\s*(v=DKIM1|p=)/i.test(r)) || '';
    dkim = rec ? { ok: !d.dkimValue || norm(rec) === norm(d.dkimValue) || norm(d.dkimValue).includes(norm((/p=([A-Za-z0-9+/=]+)/.exec(rec) || [])[1] || '#')), found: rec.slice(0, 120), detail: '' } : { ok: false, found: '', detail: 'No DKIM record found at that name' };
  }
  if (dkim.found && !dkim.ok) dkim.detail = 'A DKIM record exists but is not the value you saved';
  const dm = joinTxt(lookups.dmarc).find((r) => /^v=DMARC1\s*(;|$)/i.test(r.trim())) || '';
  const dmarc = dm ? { ok: true, found: dm.slice(0, 200), detail: '' } : { ok: false, found: '', detail: 'No DMARC record found' };
  const tracking = d.trackingHost ? (() => {
    const got = (lookups.tracking || []).map((x) => String(x).replace(/\.$/, '').toLowerCase());
    if (!got.length) return { ok: false, found: '', detail: 'No CNAME found for the tracking host' };
    const want = String(d.appHost || '').toLowerCase();
    return { ok: !want || got.includes(want), found: got[0], detail: want && !got.includes(want) ? `It points at ${got[0]}, not ${want}` : '' };
  })() : null;
  const mx = { ok: (lookups.mx || []).length > 0, found: (lookups.mx || []).map((m) => m.exchange).slice(0, 3).join(', '), detail: (lookups.mx || []).length ? '' : 'No MX record (replies and bounce notices need one)' };
  const required = [spf, dkim, dmarc, ...(tracking ? [tracking] : [])];
  const status = required.every((c) => c.ok) ? 'verified' : 'failed';
  return { status, spf, dkim, dmarc, tracking, mx };
}

// ---------------------------------------------------------------- deliverability advice
// health: bounceHealth() output; auth: { spf, dkim, dmarc } booleans or null (not checked); suspended: bool
export function reputationAdvice({ health, auth = {}, suspended = false, unsubscribeRate = null, warmup = null } = {}) {
  const out = [];
  if (suspended) out.push({ level: 'bad', text: 'Sending is paused because too many addresses bounced. Clean the list (run Check addresses on your contacts), remove old contacts that have not opened in a year, and wait for the pause to end before sending again.' });
  if (health?.level === 'warn') out.push({ level: 'warn', text: `Bounces are ${health.rate}% of the last ${HEALTH.windowDays} days of sends. Keep it under ${HEALTH.warnPct}%: check addresses before the next campaign and stop mailing contacts who bounced.` });
  if (health?.level === 'suspend') out.push({ level: 'bad', text: `Bounces are ${health.rate}% of the last ${HEALTH.windowDays} days of sends, over the ${HEALTH.suspendPct}% limit.` });
  for (const [k, label] of [['spf', 'SPF'], ['dkim', 'DKIM'], ['dmarc', 'DMARC']]) {
    if (auth[k] === false) out.push({ level: 'warn', text: `${label} is not set up on the sending domain. Receivers trust mail more, and place it in the inbox more often, when SPF, DKIM and DMARC all pass.` });
  }
  if (unsubscribeRate != null && unsubscribeRate > 2) out.push({ level: 'warn', text: `${unsubscribeRate}% unsubscribed from recent campaigns. Send less often, or narrow the audience to people who asked to hear from you.` });
  if (warmup && !warmup.done && warmup.limit != null) out.push({ level: 'info', text: `The sending domain is warming up: today's limit is ${warmup.limit} emails (day ${warmup.day + 1}). Do not try to send more; a sudden jump in volume on a new domain hurts its reputation.` });
  if (!out.length) out.push({ level: 'ok', text: 'Nothing needs fixing right now. Keep sending only to people who agreed to hear from you, and keep the unsubscribe link in every campaign.' });
  out.push({ level: 'info', text: 'To recover a damaged reputation: stop sending to anyone who has not opened in six months, send small, wanted emails for two weeks, and watch that bounces stay under 2%.' });
  return out;
}
