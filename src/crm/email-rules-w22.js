// Email, W2.2 (GHL parity): the rules that need no database. Provider forms, unsubscribe settings, the pre-send risk check, the
// campaign CSV, template-import checks, folder paths, and the chat widget's file rules. Every function takes plain values and
// returns { value } or { error } (or a plain result), so test/crm.email-w22.pure.test.js runs without MariaDB.
import { csvCell } from '../util/csv.js';
import { safeUrl, decodeEntities } from './email-builder.js';

// ---------- sending providers (GHL-783 / 784 / 785) ----------
export const SMTP_PORTS = [25, 465, 587, 2525]; // the standard mail submission ports; nothing else, so the form cannot probe the network
export const PROVIDER_KINDS = ['smtp', 'mailgun'];
export const MAX_PROVIDERS = 5;
export const MAILGUN_HOSTS = { us: 'api.mailgun.net', eu: 'api.eu.mailgun.net' }; // fixed: a workspace never chooses the API host
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const LOCAL_NAMES = /^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.lan|.*\.home\.arpa)$/i; // the same private-name list the network guard refuses
const EMAIL = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;
const KEY_RE = /^[A-Za-z0-9._-]{8,120}$/;
const plain = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

// input: the form. existing: the saved row when editing (a blank secret keeps the saved one). mailgunOn: the server flag.
export function cleanProvider(input, { mailgunOn = false, editing = false } = {}) {
  const kind = String(input?.kind ?? 'smtp').toLowerCase();
  if (!PROVIDER_KINDS.includes(kind)) return { error: 'The provider is smtp or mailgun' };
  if (kind === 'mailgun' && !mailgunOn) return { error: 'Mailgun is switched off on this server (CRM_MAILGUN)' };
  const label = plain(input?.label, 60);
  if (!label) return { error: 'Give the provider a name' };
  const from = String(input?.from_email ?? '').trim().toLowerCase();
  if (from && (!EMAIL.test(from) || from.length > 254)) return { error: 'The From address is not a valid email address' };
  const enabled = input?.enabled === undefined ? 1 : (['1', 'true', 'on', 'yes', true, 1].includes(input.enabled) ? 1 : 0);
  if (kind === 'smtp') {
    const host = String(input?.host ?? '').trim().toLowerCase();
    if (!HOST_RE.test(host)) return { error: 'Enter the mail server name, like smtp.example.com' };
    const port = input?.port === undefined || input.port === '' ? 587 : Number(input.port);
    if (!SMTP_PORTS.includes(port)) return { error: `The port is one of ${SMTP_PORTS.join(', ')}` };
    const username = String(input?.username ?? '').trim().slice(0, 254);
    if (!username) return { error: 'Enter the login name for the mail server' };
    const password = String(input?.password ?? '');
    if (!password && !editing) return { error: 'Enter the password for the mail server' };
    if (password.length > 200) return { error: 'The password is too long' };
    return { value: { kind, label, host, port, username, domain: '', region: 'us', from_email: from, enabled, secret: password ? { password } : null } };
  }
  const domain = String(input?.domain ?? '').trim().toLowerCase();
  if (!HOST_RE.test(domain)) return { error: 'Enter the sending domain you added in Mailgun, like mg.example.com' };
  const region = String(input?.region ?? 'us').toLowerCase();
  if (!MAILGUN_HOSTS[region]) return { error: 'The Mailgun region is us or eu' };
  const key = String(input?.api_key ?? '').trim();
  if (!key && !editing) return { error: 'Enter the Mailgun API key' };
  if (key && !KEY_RE.test(key)) return { error: 'That does not look like a Mailgun API key' };
  return { value: { kind, label, host: '', port: 0, username: '', domain, region, from_email: from, enabled, secret: key ? { api_key: key } : null } };
}
// The providers a send walks through: the workspace's enabled ones by priority (then id), then the server's own mailbox if it has one.
export function sendChain(providers, { serverSmtp = false, mailgunOn = false } = {}) {
  const own = (providers || []).filter((p) => Number(p.enabled) === 1 && (p.kind !== 'mailgun' || mailgunOn))
    .sort((a, b) => Number(a.priority) - Number(b.priority) || Number(a.id) - Number(b.id)).map((p) => ({ type: 'provider', provider: p }));
  return serverSmtp ? [...own, { type: 'server' }] : own;
}
// A failed attempt moves to the next provider unless the address itself was refused (a bounce): another provider will not change that.
export function shouldFailover(reason, { bounce = false } = {}) { return !bounce && !!String(reason || '').trim(); }
// Mailgun's API errors, shortened and with the key never echoed.
export function safeReason(text, secrets = []) {
  let s = String(text ?? '').replace(/\s+/g, ' ').trim();
  for (const x of secrets) if (x && x.length >= 4) s = s.split(x).join('***');
  return s.replace(/key-[A-Za-z0-9]{8,}/g, '***').slice(0, 200);
}
export function reorderPlan(ids, existingIds) {
  const want = (Array.isArray(ids) ? ids : String(ids ?? '').split(/[\s,]+/)).filter((x) => String(x).trim() !== '').map(Number);
  const have = new Set(existingIds.map(Number));
  if (!want.length || want.length !== have.size || new Set(want).size !== want.length || want.some((n) => !have.has(n))) return { error: 'List every provider once, in the order to try them' };
  return { value: want };
}

// ---------- unsubscribe flow (GHL-794) ----------
export const UNSUB_MODES = { one_step: 'One step (the link unsubscribes)', two_step: 'Two steps (the link asks to confirm)', preference: 'Preference page (confirm, with a reason)' };
export const UNSUB_REASONS = ['I get too many emails', 'The emails are not relevant to me', 'I never signed up', 'Other'];
export function cleanUnsub(input, before = {}) {
  const mode = String(input?.unsub_mode ?? before.unsub_mode ?? 'two_step');
  if (!UNSUB_MODES[mode]) return { error: 'The unsubscribe style is one_step, two_step or preference' };
  const text = plain(input?.unsub_text ?? before.unsub_text ?? '', 500);
  const raw = String(input?.unsub_redirect ?? before.unsub_redirect ?? '').trim();
  let redirect = '';
  if (raw) {
    redirect = safeUrl(raw);
    if (redirect) { const u = new URL(redirect); u.hash = ''; redirect = u.href; }
    if (!redirect || !/^https:\/\//i.test(redirect) || redirect.length > 500) return { error: 'The landing page address must start with https://' };
  }
  return { value: { unsub_mode: mode, unsub_text: text, unsub_redirect: redirect } };
}
export const cleanReason = (v) => { const s = plain(v, 80); return UNSUB_REASONS.includes(s) ? s : ''; };
// Resubscribe is only for an address the contact unsubscribed by their own link. A bounce, a spam complaint or a person's DND stays.
export const RESUBSCRIBE_SOURCES = ['Unsubscribe link', 'Unsubscribe link (preference page)'];
export const canResubscribe = (consent) => !!consent && Number(consent.suppressed) === 1 && RESUBSCRIBE_SOURCES.includes(String(consent.source || ''));

// ---------- risk check before sending (D-A2-109) ----------
const SPAM_PHRASES = ['100% free', 'act now', 'buy now', 'cash bonus', 'click here', 'congratulations', 'double your', 'earn money', 'free gift', 'guarantee', 'limited time', 'make money', 'no obligation', 'order now', 'risk free', 'urgent', 'winner', 'you have been selected', '$$$'];
const SHORTENERS = /\b(bit\.ly|tinyurl\.com|t\.co|goo\.gl|ow\.ly|is\.gd|buff\.ly|rb\.gy|cutt\.ly)\//i;
const FREE_MAIL = /@(gmail|yahoo|outlook|hotmail|aol|icloud|proton|protonmail)\.(com|me)$/i;
export const textOf = (html) => decodeEntities(String(html || '').replace(/<(style|script)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
// input: { subject, text, html, from, dns: {spf, dkim, dmarc} | null, marketing }. Higher score = riskier. level low < 25 <= medium < 55 <= high.
export function riskAssess(input) {
  const subject = String(input?.subject ?? '');
  const html = String(input?.html ?? '');
  const text = String(input?.text || textOf(html));
  const all = `${subject}\n${text}`.toLowerCase();
  const issues = [];
  const add = (id, severity, message, fix, points) => issues.push({ id, severity, message, fix, points });
  if (!subject.trim()) add('subject_missing', 'high', 'The subject line is empty.', 'Write a short subject that says what the email is about.', 25);
  else {
    if (subject.length > 70) add('subject_long', 'low', `The subject is ${subject.length} characters; many inboxes cut it off.`, 'Keep it under about 60 characters.', 5);
    const letters = subject.replace(/[^A-Za-z]/g, '');
    if (letters.length >= 8 && subject === subject.toUpperCase()) add('subject_caps', 'high', 'The subject is all capital letters.', 'Use normal sentence case.', 20);
    if ((subject.match(/!/g) || []).length > 1) add('subject_bang', 'medium', 'The subject has more than one exclamation mark.', 'Use one at most, or none.', 10);
  }
  const hits = SPAM_PHRASES.filter((p) => all.includes(p));
  if (hits.length) add('spam_words', hits.length > 2 ? 'high' : 'medium', `Phrases that spam filters watch for: ${hits.slice(0, 5).join(', ')}.`, 'Say it plainly and drop the sales-pitch phrases.', Math.min(30, 8 * hits.length));
  const caps = (text.match(/\b[A-Z]{4,}\b/g) || []).length;
  if (caps >= 4) add('body_caps', 'medium', 'The body has several words in all capitals.', 'Use normal capitalization.', 8);
  if ((text.match(/!/g) || []).length > 4) add('body_bang', 'low', 'The body has many exclamation marks.', 'Keep them to one or two.', 5);
  const links = [...html.matchAll(/href\s*=\s*["']?(https?:\/\/[^"'\s>]+)/gi)].map((m) => m[1]).concat([...text.matchAll(/https?:\/\/[^\s<>"']+/gi)].map((m) => m[0]));
  const uniq = [...new Set(links)];
  if (uniq.some((u) => SHORTENERS.test(u))) add('short_links', 'high', 'A shortened link (bit.ly and similar) is used.', 'Link to your own website address instead.', 20);
  if (uniq.some((u) => /^https?:\/\/\d{1,3}(\.\d{1,3}){3}/i.test(u))) add('ip_link', 'high', 'A link points to a bare IP address.', 'Link to a named website.', 20);
  if (uniq.length > 8) add('many_links', 'medium', `${uniq.length} different links in one email.`, 'Keep to a few links that matter.', 10);
  if (/<img\b/i.test(html)) {
    const imgs = (html.match(/<img\b/gi) || []).length;
    if (text.length < 60 && imgs >= 1) add('image_only', 'high', 'Mostly images with very little text.', 'Add real text; filters distrust image-only emails.', 20);
    if ((html.match(/<img\b(?![^>]*\balt\s*=)/gi) || []).length) add('no_alt', 'low', 'Some images have no alt text.', 'Add a short alt description to each image.', 4);
  }
  if (text.length < 20) add('too_short', 'medium', 'There is almost no text in the email.', 'Write at least a couple of sentences.', 10);
  if (html.length > 100000) add('big', 'medium', 'The email is larger than 100 KB; some inboxes clip it.', 'Remove unused markup and large pictures.', 10);
  const from = String(input?.from ?? '').trim();
  if (!from) add('no_from', 'medium', 'No From address is set.', 'Set a From address in Email settings.', 10);
  else if (FREE_MAIL.test(from)) add('free_from', 'high', 'The From address is on a free mailbox provider (gmail.com and similar).', 'Send from an address on your own domain; free providers reject mail that claims their domain.', 25);
  const d = input?.dns;
  if (!d) add('dns_unchecked', 'low', 'Sender authentication has not been checked.', 'Press Check DNS in Email settings.', 5);
  else {
    if (d.spf && d.spf !== 'pass') add('spf', 'high', 'SPF is missing or failing for the sender domain.', 'Add the SPF record shown in Email settings.', 20);
    if (d.dkim && d.dkim !== 'pass') add('dkim', 'high', 'DKIM signing was not found for the sender domain.', 'Turn on DKIM in your email provider and add its record.', 20);
    if (d.dmarc && d.dmarc !== 'pass') add('dmarc', 'medium', 'There is no DMARC record for the sender domain.', 'Add the DMARC record shown in Email settings.', 10);
  }
  const score = Math.min(100, issues.reduce((a, i) => a + i.points, 0));
  const order = { high: 0, medium: 1, low: 2 };
  issues.sort((a, b) => order[a.severity] - order[b.severity]);
  return { score, level: score < 25 ? 'low' : score < 55 ? 'medium' : 'high', issues: issues.map(({ points: _p, ...rest }) => rest) };
}

// ---------- campaign data export (D-A2-113) ----------
export const EXPORT_COLUMNS = ['name', 'email', 'status', 'sent_at', 'opened', 'open_count', 'clicked', 'click_count', 'replied', 'bounce', 'complained', 'unsubscribed'];
export function campaignCsv(rows) {
  const iso = (v) => (v ? new Date(v).toISOString() : '');
  const yes = (v) => (Number(v) ? 'yes' : 'no');
  const lines = [EXPORT_COLUMNS.join(',')];
  for (const r of rows) {
    lines.push([r.name, r.email, r.status, iso(r.sent_at), yes(r.open_count > 0), Number(r.open_count || 0), yes(r.click_count > 0), Number(r.click_count || 0), yes(r.replied),
      ['hard', 'soft'].includes(r.bounce_type) ? r.bounce_type : '', yes(r.bounce_type === 'complaint'), yes(r.unsubscribed)].map(csvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

// ---------- HTML import (D-A2-116) ----------
export const IMPORT_MAX_BYTES = 300 * 1024;
export const IMPORT_SOURCES = { html: 'Pasted HTML', url: 'A web address', mailchimp: 'Mailchimp export (HTML)', activecampaign: 'ActiveCampaign export (HTML)', kajabi: 'Kajabi export (HTML)', canva: 'Canva export (HTML)' };
// The title of an HTML page, for the template name. Plain text only.
export function titleOf(html) {
  const m = /<title[^>]*>([\s\S]{0,300}?)<\/title>/i.exec(String(html || ''));
  return m ? plain(decodeEntities(m[1]), 120) : '';
}
// Only the <body> (or the whole thing if there is none); styles and scripts are dropped later by the sanitizer.
export function bodyOf(html) {
  const s = String(html || '');
  const m = /<body\b[^>]*>([\s\S]*?)(<\/body>|$)/i.exec(s);
  return (m ? m[1] : s).trim();
}
// An import address: https only, no credentials, no port other than 443, a named host. The network guard runs again at fetch time.
export function cleanImportUrl(raw) {
  let u; try { u = new URL(String(raw ?? '').trim()); } catch { return { error: 'Enter a full web address that starts with https://' }; }
  if (u.protocol !== 'https:') return { error: 'The address must start with https://' };
  if (u.username || u.password) return { error: 'Remove the user name and password from the address' };
  if (u.port && u.port !== '443') return { error: 'Only the standard https port is allowed' };
  if (!HOST_RE.test(u.hostname) || LOCAL_NAMES.test(u.hostname)) return { error: 'Use a website name, not an IP address or a local name' };
  u.hash = '';
  return { value: u.href.slice(0, 500) };
}

// ---------- folders (D-A2-117) ----------
export const FOLDER_KINDS = ['template', 'campaign', 'sequence'];
export const MAX_FOLDER_DEPTH = 4;
export const MAX_FOLDERS_PER_KIND = 100;
export const cleanFolderName = (v) => { const s = plain(v, 80); return s ? { value: s } : { error: 'Give the folder a name' }; };
// rows: [{ id, parent_id, name }]. Returns the chain from the root to the folder, or null when it is missing / loops.
export function folderPath(rows, id) {
  const by = new Map(rows.map((r) => [Number(r.id), r]));
  const out = []; const seen = new Set();
  let cur = by.get(Number(id));
  while (cur) {
    if (seen.has(Number(cur.id))) return null;
    seen.add(Number(cur.id)); out.unshift({ id: Number(cur.id), name: cur.name });
    cur = cur.parent_id == null ? null : by.get(Number(cur.parent_id));
    if (out.length > 20) return null;
  }
  return out.length ? out : null;
}
// Moving a folder under itself or one of its own children would cut it off from the tree.
export function canMoveFolder(rows, id, newParent) {
  if (newParent == null) return true;
  if (Number(newParent) === Number(id)) return false;
  const path = folderPath(rows, newParent);
  return !!path && !path.some((p) => p.id === Number(id)) && path.length < MAX_FOLDER_DEPTH;
}
export function folderTree(rows) {
  const kids = new Map();
  for (const r of rows) { const k = r.parent_id == null ? 0 : Number(r.parent_id); if (!kids.has(k)) kids.set(k, []); kids.get(k).push(r); }
  const walk = (parent, depth) => (kids.get(parent) || []).sort((a, b) => a.name.localeCompare(b.name)).flatMap((r) => [{ ...r, depth }, ...(depth < 8 ? walk(Number(r.id), depth + 1) : [])]);
  return walk(0, 0);
}

// ---------- sequences (D-A2-047) ----------
export const MAX_SEQUENCE_STEPS = 12;
export const MAX_DELAY_DAYS = 90;
export function cleanSteps(input) {
  let v = input;
  if (typeof v === 'string') { try { v = JSON.parse(v || '[]'); } catch { return { error: 'The steps must be a list' }; } }
  if (!Array.isArray(v) || !v.length) return { error: 'Add at least one email step' };
  if (v.length > MAX_SEQUENCE_STEPS) return { error: `Use up to ${MAX_SEQUENCE_STEPS} steps` };
  const out = [];
  for (let i = 0; i < v.length; i++) {
    const s = v[i] || {};
    const subject = plain(s.subject, 200);
    const body = String(s.body ?? '').replace(/\r\n/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
    if (!subject) return { error: `Step ${i + 1} needs a subject` };
    if (!body) return { error: `Step ${i + 1} needs some text` };
    if (body.length > 5000) return { error: `Step ${i + 1} is too long (5000 characters)` };
    const d = s.delay_days === undefined || s.delay_days === '' ? (i === 0 ? 0 : 2) : Number(s.delay_days);
    if (!Number.isInteger(d) || d < 0 || d > MAX_DELAY_DAYS) return { error: `Step ${i + 1}: wait 0 to ${MAX_DELAY_DAYS} days` };
    out.push({ delay_days: d, subject, body });
  }
  return { value: out };
}
export function parseSteps(json) { try { const v = JSON.parse(json || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } }
export const STEP_MS = 86400000;
export function nextStepAt(steps, index, from = new Date()) {
  const s = steps[index];
  return s ? new Date(from.getTime() + Number(s.delay_days || 0) * STEP_MS) : null;
}

// ---------- template sharing (D-A2-118) ----------
export const SHARE_DAYS = 14;
export const SHARE_TOKEN_RE = /^[a-f0-9]{32}$/;

// ---------- chat widget: files and voice notes (D-A2-078) and page rules (D-A2-081) ----------
export const CHAT_FILE_MAX_BYTES = 5 * 1024 * 1024;
export const MAX_FILES_PER_VISITOR = 20;
export const WIDGET_DAILY_FILES = 200; // per widget, per rolling day: stops one site from filling the disk
export const WIDGET_DAILY_BYTES = 250 * 1024 * 1024;
// kind: image | voice | document. The browser's content type must be listed AND the first bytes must match it, so a renamed program
// or a web page is refused. Documents are PDF and Office files only; nothing a browser would run is ever accepted.
const SIGS = {
  'image/png': (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': (b) => b.length > 6 && b.slice(0, 3).toString('latin1') === 'GIF',
  'image/webp': (b) => b.length > 12 && b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WEBP',
  'application/pdf': (b) => b.length > 5 && b.slice(0, 5).toString('latin1') === '%PDF-',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': (b) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b,
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': (b) => b.length > 4 && b[0] === 0x50 && b[1] === 0x4b,
  'application/msword': (b) => b.length > 8 && b[0] === 0xd0 && b[1] === 0xcf,
  'audio/webm': (b) => b.length > 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3,
  'audio/ogg': (b) => b.length > 4 && b.slice(0, 4).toString('latin1') === 'OggS',
  'audio/mp4': (b) => b.length > 12 && b.slice(4, 8).toString('latin1') === 'ftyp',
  'audio/mpeg': (b) => b.length > 3 && ((b[0] === 0xff && (b[1] & 0xe0) === 0xe0) || b.slice(0, 3).toString('latin1') === 'ID3'),
  'audio/wav': (b) => b.length > 12 && b.slice(0, 4).toString('latin1') === 'RIFF' && b.slice(8, 12).toString('latin1') === 'WAVE',
};
const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'application/pdf': 'pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx', 'application/msword': 'doc', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/wav': 'wav' };
export const kindOfMime = (mime) => (mime.startsWith('image/') ? 'image' : mime.startsWith('audio/') ? 'voice' : 'document');
export function chatFileError(contentType, buffer, { voiceOn = true } = {}) {
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (!SIGS[mime]) return { error: 'This kind of file cannot be sent in chat. Send a picture, a PDF, a Word or Excel file, or a voice note.' };
  if (mime.startsWith('audio/') && !voiceOn) return { error: 'Voice notes are switched off' };
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { error: 'The file is empty' };
  if (buffer.length > CHAT_FILE_MAX_BYTES) return { error: 'Files can be up to 5 MB' };
  if (!SIGS[mime](buffer)) return { error: 'The file does not match its type' };
  return { value: { mime, kind: kindOfMime(mime), ext: EXT[mime] } };
}
// The name shown to staff: no path, no markup, the right extension for the real type.
export function chatFileName(raw, ext, kind) {
  let n = String(raw ?? '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').replace(/\s+/g, ' ').trim();
  n = n.replace(/\.[A-Za-z0-9]{1,5}$/, '').slice(0, 60).trim();
  if (!n) n = kind === 'voice' ? 'Voice note' : kind === 'image' ? 'Picture' : 'Attachment';
  return `${n}.${ext}`;
}
// Page rules: one pattern per line, * matches anything. Matching is on origin+path only (a query string or fragment is ignored).
export const MAX_PAGE_RULES = 20;
export function cleanPageRules(raw) {
  const list = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[\r\n]+/)).map((x) => String(x).trim()).filter(Boolean);
  if (list.length > MAX_PAGE_RULES) return { error: `Use up to ${MAX_PAGE_RULES} page addresses` };
  const out = [];
  for (const p of list) {
    if (p.length > 200 || /[\u0000-\u001f\u007f<>"'\s]/.test(p)) return { error: 'A page address has a character that is not allowed' };
    if (!/^(https?:\/\/[A-Za-z0-9*._-]+(:\d{1,5})?)?(\/[A-Za-z0-9*._~%!$&()+,;=:@/-]*)?$/.test(p) && !/^[A-Za-z0-9*._-]+(\/[A-Za-z0-9*._~%!$&()+,;=:@/-]*)?$/.test(p)) return { error: `"${p.slice(0, 40)}" is not a page address. Use /pricing, /services/*, or https://example.com/page` };
    out.push(p);
  }
  return { value: out };
}
export function pageMatches(pattern, href) {
  let u; try { u = new URL(href); } catch { return false; }
  const rx = (s) => new RegExp('^' + s.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');
  const path = u.pathname || '/';
  if (pattern.startsWith('/')) return rx(pattern).test(path) || rx(pattern.replace(/\/+$/, '') || '/').test(path.replace(/\/+$/, '') || '/');
  if (/^https?:\/\//i.test(pattern)) return rx(pattern.replace(/\/+$/, '')).test((u.origin + path).replace(/\/+$/, ''));
  return rx(pattern.replace(/\/+$/, '')).test((u.host + path).replace(/\/+$/, ''));
}
// self: { token, pages }; widgets: every widget of the project, [{ token, pages }] in creation order. The first widget whose page rule matches
// this page wins. The winner shows; any other widget yields to it. With no match, a widget that has page rules stays hidden and a widget
// without rules (the site-wide one) shows. Returns { show, load } where load is the token to fetch instead.
export function routeFor(self, widgets, href) {
  const specific = widgets.find((w) => (w.pages || []).some((p) => pageMatches(p, href)));
  if (specific) return specific.token === self.token ? { show: true, load: null } : { show: false, load: specific.token };
  return (self.pages || []).length ? { show: false, load: null } : { show: true, load: null };
}
