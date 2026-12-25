// Minimal IMAP4rev1 client over node:tls for the email-in poller (jn107, JN-150). No dependency. It speaks only what
// the poller needs: LOGIN, SELECT INBOX, SEARCH UNSEEN, FETCH n BODY.PEEK[], STORE n +FLAGS (\Seen), LOGOUT, and it
// reads {N} literals. A message is marked seen only after the caller handled it, so a crash re-reads it next poll
// (the caller dedupes on Message-ID). parseEmail() turns the raw RFC 5322 bytes into addresses, subject and text.
import tls from 'node:tls';
import { detectLoop } from '../crm/email-rules-w23.js'; // W2.3 D-A1-117: mail loop detection (pure)

// Reads complete IMAP responses (a line plus any {N} literals inside it) off a socket.
export function imapReader(sock) {
  let buf = Buffer.alloc(0);
  let failed = null;
  const done = []; // complete responses not yet consumed
  const waiters = [];
  const parseOne = () => {
    let pos = 0; const parts = []; const literals = [];
    for (;;) {
      const nl = buf.indexOf('\r\n', pos);
      if (nl < 0) return null;
      const line = buf.subarray(pos, nl).toString('latin1');
      const lit = /\{(\d+)\}$/.exec(line);
      if (!lit) { parts.push(line); pos = nl + 2; break; }
      const n = Number(lit[1]); const start = nl + 2;
      if (buf.length < start + n) return null; // literal not fully here yet
      parts.push(line); literals.push(buf.subarray(start, start + n)); pos = start + n;
    }
    buf = buf.subarray(pos);
    return { text: parts.join(' '), literals };
  };
  const pump = () => {
    for (let r = parseOne(); r; r = parseOne()) done.push(r);
    while (waiters.length && (done.length || failed)) {
      const w = waiters.shift();
      if (done.length) w.resolve(done.shift()); else w.reject(failed);
    }
  };
  sock.on('data', (d) => { buf = Buffer.concat([buf, Buffer.isBuffer(d) ? d : Buffer.from(d, 'latin1')]); pump(); });
  sock.on('error', (e) => { failed = e; pump(); });
  sock.on('close', () => { failed = failed || new Error('IMAP connection closed'); pump(); });
  return () => new Promise((resolve, reject) => { waiters.push({ resolve, reject }); pump(); });
}

export function quote(s) {
  const v = String(s ?? '');
  if (/[\r\n\0]/.test(v)) throw new Error('IMAP strings cannot contain line breaks');
  return `"${v.replace(/(["\\])/g, '\\$1')}"`;
}

// One session over an already-connected socket. command() resolves with { status, text, untagged: [{ text, literals }] }.
export function imapSession(sock) {
  const read = imapReader(sock);
  let n = 0;
  const greeting = (async () => { const g = await read(); if (!/^\* (OK|PREAUTH)/i.test(g.text)) throw new Error(`IMAP greeting: ${g.text.slice(0, 80)}`); return g; })();
  const command = async (cmd) => {
    await greeting;
    const tag = `A${++n}`;
    sock.write(`${tag} ${cmd}\r\n`);
    const untagged = [];
    for (;;) {
      const r = await read();
      if (r.text.startsWith(`${tag} `)) {
        const status = r.text.slice(tag.length + 1).split(' ')[0].toUpperCase();
        return { status, text: r.text, untagged };
      }
      untagged.push(r);
    }
  };
  const must = async (cmd, label) => {
    const r = await command(cmd);
    if (r.status !== 'OK') throw new Error(`IMAP ${label || cmd.split(' ')[0]} failed: ${r.text.replace(/^A\d+ /, '').slice(0, 120)}`);
    return r;
  };
  return { greeting, command, must };
}

// Fetches up to `max` unseen messages from INBOX. onMessage(raw: Buffer, seq) returns true when the message was
// handled (logged or deliberately skipped); only then is it flagged \Seen.
export async function fetchUnseen({ host, port = 993, user, pass, xoauth2 = '', max = 25, onMessage, connect, timeoutMs = 30000 } = {}) {
  // PR #97 review: the TCP connect + TLS handshake has its own deadline. setTimeout below only starts once the
  // socket is open, so a server that accepts the connection and never finishes the handshake would hang the poller.
  const open = connect || (() => new Promise((resolve, reject) => {
    const s = tls.connect({ host, port: Number(port) || 993, servername: host }, () => { clearTimeout(t); resolve(s); });
    const t = setTimeout(() => { s.destroy(); reject(new Error('IMAP TLS handshake timed out')); }, Math.min(timeoutMs, 15000));
    s.once('error', (e) => { clearTimeout(t); reject(e); });
  }));
  const sock = await open();
  sock.setTimeout?.(timeoutMs, () => sock.destroy(new Error('IMAP timeout')));
  const out = { found: 0, fetched: 0, handled: 0 };
  try {
    const s = imapSession(sock);
    // Batch R2 D-A2-020: an OAuth mailbox authenticates with XOAUTH2 (user + bearer token), never a password.
    if (xoauth2) await s.must(`AUTHENTICATE XOAUTH2 ${Buffer.from(xoauth2).toString('base64')}`, 'AUTHENTICATE');
    else await s.must(`LOGIN ${quote(user)} ${quote(pass)}`, 'LOGIN');
    await s.must('SELECT INBOX');
    const search = await s.must('SEARCH UNSEEN');
    const seqs = search.untagged.filter((u) => /^\* SEARCH\b/i.test(u.text)).flatMap((u) => u.text.replace(/^\* SEARCH/i, '').trim().split(/\s+/)).filter((x) => /^\d+$/.test(x)).map(Number);
    out.found = seqs.length;
    for (const seq of seqs.slice(0, max)) {
      const f = await s.must(`FETCH ${seq} BODY.PEEK[]`);
      const hit = f.untagged.find((u) => new RegExp(`^\\* ${seq} FETCH`, 'i').test(u.text) && u.literals.length);
      if (!hit) continue;
      out.fetched++;
      if (await onMessage(hit.literals[0], seq)) { await s.must(`STORE ${seq} +FLAGS (\\Seen)`); out.handled++; }
    }
    await s.command('LOGOUT').catch(() => {});
  } finally { try { sock.end?.(); sock.destroy?.(); } catch { /* closed */ } }
  return out;
}

// ---------- message parsing ----------
const ADDRESS = /[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+/gi;
export function addressesIn(v) { return [...new Set((String(v || '').match(ADDRESS) || []).map((a) => a.toLowerCase()))]; }
function decodeBytes(buf, charset) { return /^(iso-8859-1|latin1|us-ascii|windows-1252)$/i.test(charset || '') ? buf.toString('latin1') : buf.toString('utf8'); }
function qp(s) { return Buffer.from(s.replace(/=\r?\n/g, '').replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), 'latin1'); }
export function decodeWords(v) {
  return String(v || '').replace(/=\?([^?]+)\?([BQ])\?([^?]*)\?=(\s+(?==\?))?/gi, (_, cs, enc, txt) =>
    decodeBytes(enc.toUpperCase() === 'B' ? Buffer.from(txt, 'base64') : qp(txt.replace(/_/g, ' ')), cs));
}
function splitHead(raw) {
  const s = Buffer.isBuffer(raw) ? raw.toString('latin1') : String(raw);
  const m = /\r?\n\r?\n/.exec(s);
  const head = m ? s.slice(0, m.index) : s; const body = m ? s.slice(m.index + m[0].length) : '';
  const headers = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const i = line.indexOf(':'); if (i < 1) continue;
    const k = line.slice(0, i).trim().toLowerCase(); (headers[k] ||= []).push(line.slice(i + 1).trim());
  }
  return { headers, body };
}
const param = (v, name) => { const m = new RegExp(`${name}\\s*=\\s*("([^"]*)"|[^;\\s]+)`, 'i').exec(v || ''); return m ? (m[2] ?? m[1]) : ''; };
// First text/plain part (else stripped text/html) of a body, decoded. Latin1 in, UTF-8/charset-aware out.
function textOf(headers, body, depth = 0) {
  const ct = (headers['content-type'] || ['text/plain'])[0];
  const cte = ((headers['content-transfer-encoding'] || [''])[0]).toLowerCase();
  if (/^multipart\//i.test(ct) && depth < 4) {
    const b = param(ct, 'boundary'); if (!b) return '';
    const parts = body.split(`--${b}`).slice(1).filter((p) => !p.startsWith('--')).map((p) => splitHead(p.replace(/^\r?\n/, '')));
    const plain = parts.find((p) => /^text\/plain/i.test((p.headers['content-type'] || ['text/plain'])[0]));
    if (plain) return textOf(plain.headers, plain.body, depth + 1);
    for (const p of parts) { const t = textOf(p.headers, p.body, depth + 1); if (t) return t; }
    return '';
  }
  if (!/^text\//i.test(ct)) return '';
  const bytes = cte === 'base64' ? Buffer.from(body.replace(/\s+/g, ''), 'base64') : cte === 'quoted-printable' ? qp(body) : Buffer.from(body, 'latin1');
  let t = decodeBytes(bytes, param(ct, 'charset'));
  if (/^text\/html/i.test(ct)) t = t.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<br\s*\/?>|<\/p>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  return t.replace(/\r\n/g, '\n').trim();
}
// Drops the quoted history under "On <date>, <name> wrote:" and "> " lines so the thread shows the new text.
export function stripQuoted(t) {
  const cut = /^\s*On .{3,200}wrote:\s*$/m.exec(t);
  return (cut ? t.slice(0, cut.index) : t).split('\n').filter((l) => !/^\s*>/.test(l)).join('\n').trim();
}
export function parseEmail(raw) {
  const { headers, body } = splitHead(raw);
  const h = (k) => (headers[k] || []).join(', ');
  const ids = (v) => (String(v || '').match(/<[^<>\s]+>/g) || []).map((x) => x.slice(1, -1).toLowerCase());
  const u8 = (v) => (/[\x80-\xff]/.test(v) ? Buffer.from(v, 'latin1').toString('utf8') : v); // raw 8-bit headers are UTF-8
  const fromRaw = decodeWords(u8(h('from')));
  return {
    from: addressesIn(fromRaw)[0] || '',
    fromName: fromRaw.replace(/<[^>]*>/, '').replace(/["']/g, '').trim().slice(0, 120),
    to: addressesIn(h('to')), cc: addressesIn(h('cc')),
    deliveredTo: addressesIn([h('delivered-to'), h('x-original-to'), h('envelope-to')].join(' ')),
    subject: decodeWords(u8(h('subject'))).replace(/\s+/g, ' ').trim().slice(0, 200),
    messageId: ids(h('message-id'))[0] || '',
    inReplyTo: ids(h('in-reply-to')), references: ids(h('references')),
    autoSubmitted: /auto-(generated|replied)/i.test(h('auto-submitted')) || /bulk|junk|list/i.test(h('precedence')),
    hasAttachment: /^content-disposition:\s*attachment/im.test(String(raw).slice(0, 4000000)), // W4.1 D-A3-038: the Customer Replied attachment filter
    loop: detectLoop({ received: (headers.received || []).length, messageId: ids(h('message-id'))[0] || '', xloop: h('x-loop'), returnPath: h('return-path'), subject: decodeWords(u8(h('subject'))) }), // W2.3 D-A1-117
    text: textOf(headers, body).slice(0, 20000),
  };
}
