// One-time TLS + HSTS probe for a host, run when a crawl starts. Free: one TLS handshake and one
// HEAD request. Returns a plain object stored in crawls.summary.tls; nothing here throws for a
// bad site (a bad certificate IS the finding).
import tls from 'node:tls';
import https from 'node:https';
import { publicTarget } from '../util/safe-fetch.js';

export const TLS_TIMEOUT_MS = 8000;

function handshake(host, { timeoutMs, tlsImpl, lookup }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    // rejectUnauthorized false so an expired or self-signed certificate is reported, not thrown.
    const sock = tlsImpl.connect({ host, port: 443, servername: host, lookup, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const cert = sock.getPeerCertificate();
      const validTo = cert?.valid_to ? new Date(cert.valid_to) : null;
      done({
        authorized: !!sock.authorized,
        authError: sock.authorized ? null : String(sock.authorizationError || 'not authorized'),
        protocol: sock.getProtocol?.() || null,
        issuer: cert?.issuer?.O || cert?.issuer?.CN || null,
        subject: cert?.subject?.CN || null,
        validTo: validTo && !Number.isNaN(validTo.getTime()) ? validTo.toISOString() : null,
        daysLeft: validTo && !Number.isNaN(validTo.getTime()) ? Math.floor((validTo.getTime() - Date.now()) / 86400000) : null,
      });
      sock.end();
    });
    sock.on('error', (e) => done({ error: String(e.code || e.message || e) }));
    sock.on('timeout', () => { done({ error: 'timeout' }); sock.destroy(); });
  });
}

function hstsHeader(host, { timeoutMs, httpsImpl, lookup }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const req = httpsImpl.request({ host, servername: host, lookup, port: 443, method: 'HEAD', path: '/', rejectUnauthorized: false, timeout: timeoutMs, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; RankHubBot/1.0; +https://ops.example.com/bot)' } }, (res) => {
      done({ status: res.statusCode, hsts: res.headers['strict-transport-security'] || null });
      res.resume();
    });
    req.on('error', () => done({ status: null, hsts: null }));
    req.on('timeout', () => { done({ status: null, hsts: null }); req.destroy(); });
    req.end();
  });
}

// Parses "max-age=31536000; includeSubDomains; preload".
export function parseHsts(value) {
  if (!value) return null;
  const maxAge = Number(/max-age\s*=\s*"?(\d+)/i.exec(value)?.[1]);
  return { raw: String(value).slice(0, 200), maxAge: Number.isFinite(maxAge) ? maxAge : null, includeSubDomains: /includesubdomains/i.test(value), preload: /preload/i.test(value) };
}

export async function probeTls(host, { timeoutMs = TLS_TIMEOUT_MS, tlsImpl = tls, httpsImpl = https } = {}) {
  let lookup;
  if (tlsImpl === tls || httpsImpl === https) {
    try { ({ lookup } = await publicTarget(`https://${host}/`)); }
    catch (e) { return { host, probedAt: new Date().toISOString(), ok: false, error: e.message }; }
  }
  const [hs, head] = await Promise.all([handshake(host, { timeoutMs, tlsImpl, lookup }), hstsHeader(host, { timeoutMs, httpsImpl, lookup })]);
  const hsts = parseHsts(head.hsts);
  const weakProtocol = hs.protocol ? /^(SSLv|TLSv1$|TLSv1\.1$)/.test(hs.protocol) : false;
  return {
    host,
    probedAt: new Date().toISOString(),
    ok: !hs.error && hs.authorized === true && (hs.daysLeft == null || hs.daysLeft >= 0) && !weakProtocol,
    ...hs,
    weakProtocol,
    hsts,
  };
}
