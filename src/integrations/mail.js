// Minimal SMTP sender over node:net / node:tls. AUTH LOGIN, STARTTLS on 587 (or when
// SMTP_STARTTLS=1), implicit TLS on 465. No dependency. Returns { sent: false, reason }
// instead of throwing when SMTP_* are not configured, so callers can show 'needs'.
import net from 'node:net';
import tls from 'node:tls';
import { config } from '../config.js';

export function isConfigured() {
  return !!(config.smtp.host && config.smtp.user && config.smtp.pass);
}

export function needs() {
  return { what: 'an SMTP mailbox for outgoing email', envVar: 'SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM', how: 'Any transactional mailbox (Hostinger email, Google Workspace app password, SES SMTP) works.' };
}

function b64(s) { return Buffer.from(String(s), 'utf8').toString('base64'); }

// Reads full SMTP replies (multi-line "250-..." continuation) off a socket.
function reader(sock) {
  let buf = '';
  let failed = null;
  const waiters = [];
  const pump = () => {
    while (waiters.length) {
      if (failed) { waiters.shift().reject(failed); continue; }
      // A reply is complete when a line starts with "NNN " (space); "NNN-" lines continue it.
      let idx = 0;
      let complete = false;
      while (!complete) {
        const nl = buf.indexOf('\r\n', idx);
        if (nl < 0) return; // partial reply, wait for more data
        const line = buf.slice(idx, nl);
        idx = nl + 2;
        if (!/^\d{3}-/.test(line)) complete = true;
      }
      const reply = buf.slice(0, idx);
      buf = buf.slice(idx);
      waiters.shift().resolve({ code: Number(reply.slice(0, 3)), text: reply });
    }
  };
  sock.on('data', (d) => { buf += d.toString('utf8'); pump(); });
  sock.on('error', (e) => { failed = e; pump(); });
  sock.on('close', () => { failed = failed || new Error('SMTP connection closed'); pump(); });
  return () => new Promise((resolve, reject) => { waiters.push({ resolve, reject }); pump(); });
}

function dotStuff(body) {
  return body.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
}

// A display name or subject that is not plain ASCII goes out as an RFC 2047 encoded word.
export function headerText(v) {
  const s = String(v || '').replace(/[\r\n]+/g, ' ').trim();
  return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`;
}
function fromHeader(name, address) {
  const n = String(name || '').replace(/["\\\r\n<>]/g, '').trim();
  return n ? `${/^[\x20-\x7e]*$/.test(n) ? `"${n}"` : headerText(n)} <${address}>` : address;
}

// Builds the MIME body for one message: text, or text+html alternative, wrapped in multipart/mixed when there are
// attachments ([{ filename, content: Buffer|string, contentType }], migration 108 report schedules). Exported so
// a test can check the layout without a socket.
export function mimeBody({ text = '', html = '', attachments = [] } = {}, boundary = 'rh' + Date.now().toString(36)) {
  const alt = `${boundary}alt`;
  const main = html
    ? { type: `multipart/alternative; boundary="${alt}"`, body: [`--${alt}`, 'Content-Type: text/plain; charset=utf-8', '', text || html.replace(/<[^>]+>/g, ''), `--${alt}`, 'Content-Type: text/html; charset=utf-8', '', html, `--${alt}--`].join('\r\n') }
    : { type: 'text/plain; charset=utf-8', body: text };
  const files = [].concat(attachments || []).filter(a => a && a.filename);
  if (!files.length) return { contentType: main.type, body: main.body };
  const parts = [`--${boundary}`, `Content-Type: ${main.type}`, '', main.body];
  for (const a of files) {
    const name = String(a.filename).replace(/["\r\n]/g, '_');
    const data = Buffer.isBuffer(a.content) ? a.content : Buffer.from(String(a.content ?? ''), 'utf8');
    parts.push(`--${boundary}`, `Content-Type: ${a.contentType || 'application/octet-stream'}; name="${name}"`, 'Content-Transfer-Encoding: base64', `Content-Disposition: attachment; filename="${name}"`, '', data.toString('base64').replace(/(.{76})/g, '$1\r\n'));
  }
  parts.push(`--${boundary}--`);
  return { contentType: `multipart/mixed; boundary="${boundary}"`, body: parts.join('\r\n') };
}

// sendMail({ to, subject, text, html, from, fromName, replyTo, messageId, headers, attachments }) -> { sent, reason?, response? }
// messageId is the bare id (no angle brackets); headers is { Name: value }, added after CR/LF stripping; attachments as mimeBody.
export async function sendMail({ to, subject, text = '', html = '' , from, fromName = '', replyTo = '', messageId = '', headers: extra = {}, attachments = [], cc = [], bcc = [] } = {}, opts = {}) {
  const smtp = { ...config.smtp, ...(opts.smtp || {}) };
  if (!(smtp.host && smtp.user && smtp.pass) && !opts.noAuth) return { sent: false, reason: 'SMTP is not configured (SMTP_HOST, SMTP_USER, SMTP_PASS).' };
  const port = Number(smtp.port || 587);
  // SMTP_FROM may be stored as a display form ("RankHub <addr@host>"): the
  // envelope and the address check need the bare address, the header keeps
  // the display name. (Day 1, Dec 20, 2026: the production SMTP_FROM is in
  // display form, which made every system send fail address validation.)
  const senderRaw = from || smtp.from || smtp.user;
  const bracket = typeof senderRaw === 'string' ? senderRaw.match(/<([^<>]+)>/) : null;
  const sender = bracket ? bracket[1].trim() : senderRaw;
  const senderName = fromName || (bracket ? senderRaw.slice(0, bracket.index).trim() : '');
  const recipients = [].concat(to || []);
  const validAddress = value => typeof value === 'string' && /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(value);
  const copies = [].concat(cc || []).filter(Boolean); const blind = [].concat(bcc || []).filter(Boolean); // W2.1 GHL-027: CC is shown in the header, BCC only reaches the envelope
  if (!validAddress(sender) || !recipients.length || !recipients.every(validAddress) || !copies.every(validAddress) || !blind.every(validAddress)) return { sent: false, reason: 'A valid sender and recipient email address are required.' };
  const implicitTls = port === 465;
  const wantStartTls = opts.starttls ?? (port === 587 || process.env.SMTP_STARTTLS === '1');
  const timeoutMs = opts.timeoutMs ?? 20000;

  // W2.2: opts.lookup (the SSRF guard) is used for a host a workspace typed in, so the address that was checked is the one connected to.
  const look = opts.lookup ? { lookup: opts.lookup } : {};
  let sock = implicitTls ? tls.connect({ host: smtp.host, port, servername: smtp.host, ...look }) : net.connect({ host: smtp.host, port, ...look });
  sock.setTimeout(timeoutMs, () => sock.destroy(new Error('SMTP timeout')));
  let read = reader(sock);
  const send = async (line, okCodes = [250], label = 'SMTP command') => {
    sock.write(line + '\r\n');
    const r = await read();
    if (!okCodes.includes(r.code)) throw new Error(`SMTP ${r.code} after ${label}`);
    return r;
  };
  try {
    await new Promise((resolve, reject) => { sock.once(implicitTls ? 'secureConnect' : 'connect', resolve); sock.once('error', reject); });
    const greet = await read();
    if (greet.code !== 220) throw new Error(`SMTP greeting ${greet.code}`);
    await send('EHLO rankhub');
    if (!implicitTls && wantStartTls) {
      await send('STARTTLS', [220]);
      sock = await new Promise((resolve, reject) => {
        const t = tls.connect({ socket: sock, servername: smtp.host }, () => resolve(t));
        t.once('error', reject);
      });
      read = reader(sock);
      await send('EHLO rankhub');
    }
    if (!opts.noAuth) {
      await send('AUTH LOGIN', [334]);
      await send(b64(smtp.user), [334], 'username authentication');
      await send(b64(smtp.pass), [235], 'password authentication');
    }
    await send(`MAIL FROM:<${sender}>`);
    for (const rcpt of [...[].concat(to), ...copies, ...blind]) await send(`RCPT TO:<${rcpt}>`, [250, 251], 'recipient'); // the step name lets the send path tell a refused address (a bounce) from a login or connection failure
    await send('DATA', [354]);
    const mime = mimeBody({ text, html, attachments });
    const headers = [
      `From: ${fromHeader(senderName, sender)}`,
      `To: ${[].concat(to).join(', ')}`,
      ...(copies.length ? [`Cc: ${copies.join(', ')}`] : []),
      `Subject: ${headerText(subject)}`,
      `Date: ${new Date().toUTCString()}`,
      ...(validAddress(replyTo) ? [`Reply-To: ${replyTo}`] : []),
      ...(/^[^\s<>@]+@[^\s<>@]+$/.test(messageId) ? [`Message-ID: <${messageId}>`] : []),
      ...Object.entries(extra || {}).filter(([k]) => /^[A-Za-z][A-Za-z0-9-]{0,60}$/.test(k)).map(([k, v]) => `${k}: ${String(v).replace(/[\r\n]+/g, ' ')}`),
      'MIME-Version: 1.0',
      `Content-Type: ${mime.contentType}`,
    ];
    const r = await send(dotStuff(headers.join('\r\n') + '\r\n\r\n' + mime.body) + '\r\n.', [250]);
    await send('QUIT', [221]).catch(() => {});
    sock.end();
    return { sent: true, response: r.text.trim() };
  } catch (e) {
    try { sock.destroy(); } catch {}
    return { sent: false, reason: e.message };
  }
}
