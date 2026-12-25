/**
 * RankHub Pre-Launch Security Hardening — SSRF & Outbound URL Guard
 *
 * Addresses SSRF risks in outbound fetch surfaces (e.g., src/routes/member-share.js
 * remote image fetch, webhook delivery, site/SEO crawlers, URL importers).
 *
 * Pure Node ESM, zero external dependencies.
 */
import dns from 'node:dns/promises';
import net from 'node:net';

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 3;
const DEFAULT_ALLOWED_PORTS = new Set([443]);

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
]);

export function parseIpv4(ip) {
  if (typeof ip !== 'string') return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith('0')) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    num = (num * 256) + octet;
  }
  return num >>> 0;
}

export function isPrivateIpv4(ip) {
  const n = parseIpv4(ip);
  if (n === null) return true;

  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  const c = (n >>> 8) & 0xff;

  if (a === 0) return true;
  if (a === 10) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;

  return false;
}

export function isPrivateIpv6(ip) {
  if (typeof ip !== 'string') return true;
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  if (net.isIPv6(clean) === false) return true;

  if (clean === '::' || clean === '::1') return true;

  const v4MappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(clean);
  if (v4MappedDotted) {
    return isPrivateIpv4(v4MappedDotted[1]);
  }
  const v4MappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(clean);
  if (v4MappedHex) {
    const hi = parseInt(v4MappedHex[1], 16);
    const lo = parseInt(v4MappedHex[2], 16);
    const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isPrivateIpv4(dotted);
  }

  const firstGroup = clean.split(':')[0] || '0';
  const first = parseInt(firstGroup, 16);
  if (Number.isNaN(first)) return true;

  if ((first & 0xfe00) === 0xfc00) return true;
  if ((first & 0xffc0) === 0xfe80) return true;
  if ((first & 0xff00) === 0xff00) return true;
  if (first === 0x2001 && clean.startsWith('2001:db8:')) return true;
  if (first === 0x0064 && clean.startsWith('64:ff9b:')) return true;

  return false;
}

export function isPrivateIp(ip) {
  if (typeof ip !== 'string') return true;
  const clean = ip.trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
  if (version === 4) return isPrivateIpv4(clean);
  if (version === 6) return isPrivateIpv6(clean);
  return true;
}

export async function assertSafeOutboundUrl(rawUrl, opts = {}) {
  const {
    allowHttp = false,
    allowedPorts = allowHttp ? new Set([80, 443]) : DEFAULT_ALLOWED_PORTS,
    lookup = (host) => dns.lookup(host, { all: true, verbatim: true }),
  } = opts;

  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0 || rawUrl.length > 2048) {
    const err = new Error('Outbound URL is missing or exceeds maximum length.');
    err.code = 'SSRF_INVALID_URL';
    throw err;
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    const err = new Error('Outbound URL is malformed.');
    err.code = 'SSRF_INVALID_URL';
    throw err;
  }

  const allowedProtocols = allowHttp ? ['https:', 'http:'] : ['https:'];
  if (!allowedProtocols.includes(parsed.protocol)) {
    const err = new Error(`Blocked outbound protocol: ${parsed.protocol}`);
    err.code = 'SSRF_BLOCKED_PROTOCOL';
    throw err;
  }

  if (parsed.username || parsed.password) {
    const err = new Error('Credentials in outbound URLs are not permitted.');
    err.code = 'SSRF_CREDENTIALS_FORBIDDEN';
    throw err;
  }

  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (!allowedPorts.has(port)) {
    const err = new Error(`Blocked outbound port: ${port}`);
    err.code = 'SSRF_BLOCKED_PORT';
    throw err;
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!hostname || BLOCKED_HOSTNAMES.has(hostname) || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    const err = new Error(`Blocked internal hostname: ${hostname}`);
    err.code = 'SSRF_BLOCKED_HOST';
    throw err;
  }

  const bareHost = hostname.replace(/^\[|\]$/g, '');
  if (/^\d+$/.test(bareHost) || /^0x[0-9a-f]+$/i.test(bareHost)) {
    const err = new Error('Numeric/hex IP hostnames are not permitted.');
    err.code = 'SSRF_BLOCKED_IP';
    throw err;
  }

  if (net.isIP(bareHost)) {
    if (isPrivateIp(bareHost)) {
      const err = new Error(`Blocked private IP literal: ${bareHost}`);
      err.code = 'SSRF_BLOCKED_IP';
      throw err;
    }
    return { url: parsed.toString(), hostname, addresses: [bareHost] };
  }

  let records;
  try {
    records = await lookup(hostname);
  } catch {
    const err = new Error(`DNS resolution failed for host: ${hostname}`);
    err.code = 'SSRF_DNS_FAILED';
    throw err;
  }

  if (!Array.isArray(records) || records.length === 0) {
    const err = new Error(`No DNS records found for host: ${hostname}`);
    err.code = 'SSRF_DNS_EMPTY';
    throw err;
  }

  const addresses = [];
  for (const rec of records) {
    const addr = typeof rec === 'string' ? rec : rec?.address;
    if (!addr || isPrivateIp(addr)) {
      const err = new Error(`Blocked non-public resolved IP for ${hostname}`);
      err.code = 'SSRF_BLOCKED_RESOLVED_IP';
      throw err;
    }
    addresses.push(addr);
  }

  return { url: parsed.toString(), hostname, addresses };
}

export async function safeFetchBuffer(rawUrl, opts = {}) {
  const {
    fetchImpl = globalThis.fetch,
    lookup,
    allowHttp = false,
    allowedPorts,
    maxRedirects = DEFAULT_MAX_REDIRECTS,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    allowedContentTypes = null,
    headers = {},
  } = opts;

  let currentUrl = rawUrl;
  let hops = 0;

  while (true) {
    const checked = await assertSafeOutboundUrl(currentUrl, { allowHttp, allowedPorts, lookup });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let res;
    try {
      res = await fetchImpl(checked.url, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers,
      });
    } finally {
      clearTimeout(timer);
    }

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers?.get?.('location');
      if (!loc || hops >= maxRedirects) {
        const err = new Error('Too many redirects or missing Location header.');
        err.code = 'SSRF_REDIRECT_LIMIT';
        throw err;
      }
      currentUrl = new URL(loc, checked.url).toString();
      hops += 1;
      continue;
    }

    if (!res.ok) {
      const err = new Error(`Upstream returned HTTP ${res.status}`);
      err.code = 'SSRF_UPSTREAM_ERROR';
      err.status = res.status;
      throw err;
    }

    const contentType = String(res.headers?.get?.('content-type') || '');
    if (allowedContentTypes && !allowedContentTypes.test(contentType)) {
      const err = new Error(`Disallowed content-type: ${contentType}`);
      err.code = 'SSRF_DISALLOWED_CONTENT_TYPE';
      throw err;
    }

    const declaredLen = Number(res.headers?.get?.('content-length') || 0);
    if (declaredLen > maxBytes) {
      const err = new Error(`Response exceeds maxBytes (${maxBytes})`);
      err.code = 'SSRF_SIZE_EXCEEDED';
      throw err;
    }

    let buf;
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          const err = new Error(`Response stream exceeded maxBytes (${maxBytes})`);
          err.code = 'SSRF_SIZE_EXCEEDED';
          throw err;
        }
        chunks.push(Buffer.from(value));
      }
      buf = Buffer.concat(chunks, total);
    } else {
      buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) {
        const err = new Error(`Response buffer exceeded maxBytes (${maxBytes})`);
        err.code = 'SSRF_SIZE_EXCEEDED';
        throw err;
      }
    }

    return { buffer: buf, contentType, finalUrl: checked.url, status: res.status };
  }
}
