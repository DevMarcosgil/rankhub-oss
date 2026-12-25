// D9: live in-app health probes for the Platform IT Dashboard. The dashboard runs inside
// production, so host and mail state are probed from the app process itself — no external
// read path into Hostinger is needed. Probes are read-only: the SMTP probe connects, reads
// the banner and EHLO capabilities, and quits — it never authenticates and never sends.
// Results are cached briefly so dashboard views do not hammer the mail server. A probe
// that fails reports its real error class; nothing here guesses.
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import { statfs } from 'node:fs/promises';
import { one } from '../db.js';
import { config } from '../config.js';

const cache = new Map();
export function _clearProbeCache() { cache.clear(); }
export async function cachedProbe(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  return value;
}

const errClass = (e) => String(e?.code || e?.message || 'error').slice(0, 60);
const gb = (bytes) => Math.round((bytes / 1073741824) * 10) / 10;

export async function probeHost({ statfsImpl = statfs, pingImpl = null } = {}) {
  let disk = null;
  try {
    const s = await statfsImpl(process.cwd());
    const total = Number(s.blocks) * Number(s.bsize);
    const free = Number(s.bfree) * Number(s.bsize);
    if (total > 0) disk = { total_gb: gb(total), free_gb: gb(free), pct_used: Math.round(((total - free) / total) * 100) };
  } catch { disk = null; }
  const ping = pingImpl || (async () => { const t0 = Date.now(); await one('SELECT 1 AS ok'); return Date.now() - t0; });
  let db;
  try { db = { ok: true, ms: await ping() }; } catch (e) { db = { ok: false, error: errClass(e) }; }
  const mem = process.memoryUsage();
  return {
    uptime_s: Math.floor(process.uptime()),
    rss_mb: Math.round(mem.rss / 1048576),
    load_1m: Math.round(os.loadavg()[0] * 100) / 100,
    platform: `${os.type()} ${os.arch()}`,
    disk, db,
    checked_at: new Date().toISOString(),
  };
}

export function hostSummary(h) {
  if (!h) return 'probe failed';
  const up = h.uptime_s >= 86400 ? `${Math.floor(h.uptime_s / 86400)}d ${Math.floor((h.uptime_s % 86400) / 3600)}h`
    : h.uptime_s >= 3600 ? `${Math.floor(h.uptime_s / 3600)}h ${Math.floor((h.uptime_s % 3600) / 60)}m`
      : `${Math.floor(h.uptime_s / 60)}m`;
  const parts = [`live · up ${up}`, `RSS ${h.rss_mb} MB`, `load ${h.load_1m}`];
  parts.push(h.db?.ok ? `DB ${h.db.ms} ms` : `DB error (${h.db?.error || 'unknown'})`);
  if (h.disk) parts.push(`disk ${h.disk.pct_used}% used (${h.disk.free_gb} GB free)`);
  return parts.join(' · ');
}

// One SMTP session: banner -> EHLO -> QUIT. No AUTH, no MAIL FROM.
export async function probeSmtp({ host, port = 587, timeoutMs = 4000, dial = null } = {}) {
  if (!host) return { configured: false, reachable: false };
  const secure = port === 465;
  const open = dial || (({ host: h, port: p, secure: s }) => (s
    ? tls.connect({ host: h, port: p, servername: h })
    : net.connect({ host: h, port: p })));
  let sock;
  try {
    sock = open({ host, port, secure });
    const session = await new Promise((resolve, reject) => {
      let buf = '';
      let step = 0;
      const caps = [];
      let banner = '';
      const timer = setTimeout(() => reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), timeoutMs);
      const done = (fn, v) => { clearTimeout(timer); fn(v); };
      sock.on('error', (e) => done(reject, e));
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, idx); buf = buf.slice(idx + 2);
          if (step === 0) {
            if (!/^220[ -]/.test(line)) return done(reject, Object.assign(new Error(`unexpected banner: ${line.slice(0, 40)}`), { code: 'EBANNER' }));
            banner = line.slice(4, 80);
            step = 1;
            sock.write('EHLO rankhub-probe\r\n');
          } else if (step === 1) {
            if (/^250[ -]/.test(line)) caps.push(line.slice(4, 60));
            if (/^250 /.test(line)) { step = 2; sock.write('QUIT\r\n'); return done(resolve, { banner, caps }); }
            if (/^5\d\d/.test(line)) return done(reject, Object.assign(new Error(`EHLO refused: ${line.slice(0, 40)}`), { code: 'EEHLO' }));
          }
        }
      });
      if (secure) sock.once('secureConnect', () => {});
    });
    try { sock.end(); sock.destroy(); } catch { /* already closed */ }
    return {
      configured: true, reachable: true, banner: session.banner,
      starttls: session.caps.some((c) => /STARTTLS/i.test(c)),
      auth: (session.caps.find((c) => /^AUTH[ =]/i.test(c)) || '').replace(/^AUTH[ =]?/i, '').trim() || null,
      checked_at: new Date().toISOString(),
    };
  } catch (e) {
    try { sock?.destroy(); } catch { /* ignore */ }
    return { configured: true, reachable: false, error: errClass(e), checked_at: new Date().toISOString() };
  }
}

export function mailSummary(m) {
  if (!m?.configured) return 'not configured · delivery unproven';
  if (!m.reachable) return `server unreachable (${m.error || 'unknown'}) · delivery unproven`;
  const parts = ['server reachable', 'banner ok'];
  if (m.starttls) parts.push('STARTTLS offered');
  if (m.auth) parts.push(`AUTH ${m.auth} offered`);
  parts.push('auth not probed (no login attempted) · delivery proven only by a test send');
  return parts.join(' · ');
}

// The combined, cached view the dashboard renders. 60s cache per process.
export async function liveHealth(deps = {}) {
  return cachedProbe('platform-health', 60_000, async () => {
    const [host, mail] = await Promise.all([
      probeHost(deps.hostDeps || {}),
      probeSmtp({ host: config.smtp?.host || '', port: Number(config.smtp?.port || 587), ...(deps.smtpDeps || {}) }),
    ]);
    return { host: { state: hostSummary(host), probe: host }, mail: { smtp_configured: Boolean(config.smtp?.host), delivery: mailSummary(mail), probe: mail } };
  });
}
