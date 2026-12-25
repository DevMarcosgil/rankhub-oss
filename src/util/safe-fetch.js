// Public web fetches use a validated, pinned DNS answer on every redirect hop.
// Provider APIs with fixed URLs can continue using fetch directly.
import dns from 'node:dns/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';

export function isPublicAddress(address) {
  const ip = String(address).toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIP(ip) === 4) {
    const [a, b, c] = ip.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 192 && b === 88 && c === 99) || (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && c === 100) || (a === 203 && b === 0 && c === 113));
  }
  // IPv6 global unicast only. Deny transition/documentation/special-use prefixes.
  if (net.isIP(ip) !== 6) return false;
  const canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  const [first, second = '0'] = canonical.split(':');
  return /^[23]/.test(canonical) && first !== '2002' && first !== '3fff' &&
    !(first === '2001' && (parseInt(second || '0', 16) <= 0x1ff || second === 'db8'));
}

export async function publicTarget(input, { lookup = dns.lookup, timeoutMs = 10000 } = {}) {
  const url = new URL(input);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Only public HTTP(S) URLs without embedded credentials are allowed');
  if (url.port && !['80', '443'].includes(url.port)) throw new Error('Only web ports 80 and 443 are allowed');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (hostname === 'localhost' || /\.(localhost|local|internal|home|lan)\.?$/i.test(hostname)) throw new Error('Private hosts are not allowed');
  let timer;
  const records = net.isIP(hostname) ? [{ address: hostname, family: net.isIP(hostname) }] : await Promise.race([
    lookup(hostname, { all: true, verbatim: true }),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('DNS lookup timed out')), timeoutMs); }),
  ]).finally(() => clearTimeout(timer));
  if (!records.length || records.some((record) => !isPublicAddress(record.address))) throw new Error('Private or reserved network address is not allowed');
  const selected = records.find((record) => record.family === 4) || records[0];
  const pinnedLookup = (_host, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {}; }
    callback(null, options?.all ? [selected] : selected.address, selected.family);
  };
  return { url, hostname, lookup: pinnedLookup, address: selected.address };
}

export async function safeFetch(input, options = {}) {
  const { maxBytes = 4 * 1024 * 1024, timeoutMs = 20000, redirect = 'follow', signal } = options;
  let url = new URL(input);
  let method = options.method || 'GET';
  let body = options.body;
  const headers = new Headers(options.headers || {});
  headers.delete('host');
  headers.set('accept-encoding', 'identity');
  for (let hop = 0; hop <= 5; hop++) {
    signal?.throwIfAborted();
    const target = await publicTarget(url, { timeoutMs });
    const response = await new Promise((resolve, reject) => {
      const request = (url.protocol === 'https:' ? https : http).request(url, {
        method, headers: Object.fromEntries(headers), lookup: target.lookup,
        signal, timeout: timeoutMs, agent: false,
      }, (res) => {
        const chunks = []; let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) { res.destroy(new Error('Response exceeds size limit')); return; }
          chunks.push(chunk);
        });
        res.on('error', reject);
        res.on('end', () => {
          // A status or header the Response class refuses (LinkedIn answers 999) would throw here, inside a socket event, and end the process.
          try {
            const h = new Headers();
            for (const [key, value] of Object.entries(res.headers)) if (value != null) h.set(key, Array.isArray(value) ? value.join(', ') : value);
            const status = res.statusCode;
            const out = new Response(method === 'HEAD' || [204, 205, 304].includes(status) ? null : Buffer.concat(chunks), { status, headers: h });
            Object.defineProperty(out, 'url', { value: url.toString() });
            resolve(out);
          } catch (err) { reject(new Error(`Unusable response from ${url.hostname}: status ${res.statusCode}: ${err.message}`)); }
        });
      });
      const deadline = setTimeout(() => request.destroy(new Error('Request timed out')), timeoutMs);
      request.once('close', () => clearTimeout(deadline));
      request.on('error', reject);
      request.on('timeout', () => request.destroy(new Error('Request timed out')));
      if (body != null) request.write(body);
      request.end();
    });
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location || redirect === 'manual') return response;
    if (redirect === 'error' || hop === 5) throw new Error('Redirect limit exceeded');
    const next = new URL(location, url);
    if (next.origin !== url.origin) { headers.delete('authorization'); headers.delete('cookie'); }
    if (response.status === 303 || ([301, 302].includes(response.status) && method === 'POST')) { method = 'GET'; body = undefined; }
    url = next;
  }
}
