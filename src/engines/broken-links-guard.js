// SSRF guard for the Broken Links checker (OSS track, 2026-10-05). Pure functions plus an undici dispatcher, so the
// guard sits on the socket itself: every connection Linkinator opens (the start URL, each crawled page, each checked
// link and every redirect hop) goes through guardedConnect. A host name is resolved once and the socket connects to
// the address that was checked (no second lookup, so no DNS rebinding); an IP literal is checked directly. Private,
// loopback, link-local, CGNAT, multicast, documentation and IPv4-mapped private addresses are refused (the same list
// as the CRM webhooks guard, src/crm/webhooks.js isPrivateIp).
import dns from 'node:dns';
import net from 'node:net';
import { isPrivateIp } from '../crm/webhooks.js';

export const REFUSED = 'refused: private or internal address';
const LOCAL_NAMES = /^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.lan|.*\.home\.arpa)$/i;

// allowLoopback is for the test suite only (a local fixture site on 127.0.0.1); the runner sets it only when
// NODE_ENV=test and RANKHUB_LINKCHECK_ALLOW_LOOPBACK=1, never from a request.
export function ipAllowed(ip, { allowLoopback = false } = {}) {
  const s = String(ip || '').replace(/^\[|\]$/g, '');
  if (allowLoopback && (s === '127.0.0.1' || s === '::1')) return true;
  if (net.isIP(s) === 6 && v6Refused(s)) return false;
  return net.isIP(s) !== 0 && !isPrivateIp(s);
}

// IPv6 forms isPrivateIp does not cover (round 7 probe): every address whose first 80 bits are zero (IPv4-compatible
// ::a.b.c.d, the uncompressed mapped form 0:0:0:0:0:ffff:..., loopback, unspecified), SIIT ::ffff:0:a.b.c.d, 6to4
// 2002::/16 carrying a private IPv4, Teredo 2001:0::/32 (tunnels to an address we cannot check), deprecated
// site-local fec0::/10 and the discard prefix 100::/64. No public website is reachable only through these.
function v6Hextets(s) {
  let str = s.toLowerCase().split('%')[0];
  const v4 = str.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const o = v4.slice(1).map(Number);
    str = str.slice(0, -v4[0].length) + `${((o[0] << 8) | o[1]).toString(16)}:${((o[2] << 8) | o[3]).toString(16)}`;
  }
  const dbl = str.indexOf('::');
  const h = (dbl < 0 ? str : str.slice(0, dbl)).split(':').filter(x => x !== '');
  const t = dbl < 0 ? [] : str.slice(dbl + 2).split(':').filter(x => x !== '');
  const parts = dbl < 0 ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return parts.map(x => parseInt(x, 16));
}
function v6Refused(s) {
  const x = v6Hextets(s);
  if (x.length !== 8 || x.some(n => !(n >= 0 && n <= 0xffff))) return true;
  const v4 = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  if (x.slice(0, 5).every(n => n === 0)) return true; // ::/80 — compatible, mapped in any spelling, ::1, ::
  if (x[0] === 0 && x[1] === 0 && x[2] === 0 && x[3] === 0 && x[4] === 0xffff) return true; // SIIT ::ffff:0:0/96
  if (x[0] === 0x2002) return isPrivateIp(v4(x[1], x[2])); // 6to4
  if (x[0] === 0x2001 && x[1] === 0) return true; // Teredo
  if ((x[0] & 0xffc0) === 0xfec0) return true; // site-local (deprecated)
  if (x[0] === 0x0100 && x[1] === 0 && x[2] === 0 && x[3] === 0) return true; // discard-only 100::/64
  return false;
}

// Host names are compared without a trailing dot: "localhost." and "box.internal." are the same names.
const bareName = h => String(h || '').replace(/\.+$/, '');

// The start URL a person typed: http(s) only, no user:password@, no local names, no private IP literal.
export function checkStartUrl(raw, { allowLoopback = false } = {}) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new Error('Enter a full URL starting with https://'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Only http:// and https:// sites can be checked');
  if (u.username || u.password) throw new Error('Remove the user name and password from the URL');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host) throw new Error('The URL needs a host');
  if (LOCAL_NAMES.test(bareName(host))) throw new Error('Local host names cannot be checked');
  if (net.isIP(host) && !ipAllowed(host, { allowLoopback })) throw new Error('Private and internal addresses cannot be checked');
  u.hash = '';
  return u;
}

// net.connect-compatible lookup: resolves, refuses unless every answer is allowed, then hands back what was checked.
export function guardedLookup({ allowLoopback = false, lookup = dns.lookup } = {}) {
  return (hostname, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {}; }
    const opts = typeof options === 'number' ? { family: options } : { ...(options || {}) };
    if (LOCAL_NAMES.test(bareName(hostname)) && !(allowLoopback && hostname === 'localhost')) { callback(Object.assign(new Error(`${hostname}: ${REFUSED}`), { code: 'ERR_RANKHUB_SSRF' })); return; }
    lookup(hostname, { ...opts, all: true, verbatim: true }, (err, answers) => {
      if (err) { callback(err); return; }
      const list = Array.isArray(answers) ? answers : [{ address: answers, family: net.isIP(answers) }];
      const bad = !list.length ? { address: '(no answer)' } : list.find(a => !ipAllowed(a.address, { allowLoopback }));
      if (bad) { callback(Object.assign(new Error(`${hostname} → ${bad.address}: ${REFUSED}`), { code: 'ERR_RANKHUB_SSRF' })); return; }
      if (opts.all) callback(null, list);
      else callback(null, list[0].address, list[0].family || net.isIP(list[0].address));
    });
  };
}

// undici connector wrapper: an IP literal never reaches lookup, so it is checked here first.
export function guardedConnect(connector, { allowLoopback = false } = {}) {
  return (opts, callback) => {
    const host = String(opts.hostname || '').replace(/^\[|\]$/g, '');
    if (net.isIP(host) && !ipAllowed(host, { allowLoopback })) { callback(Object.assign(new Error(`${host}: ${REFUSED}`), { code: 'ERR_RANKHUB_SSRF' }), null); return; }
    connector(opts, callback);
  };
}

// Async pre-check used as Linkinator's linksToSkip (it reports refused links as skipped instead of broken).
// Returns null when allowed, or the reason. Results are cached per host for one run.
export function hostChecker({ allowLoopback = false, lookup = dns.promises.lookup } = {}) {
  const cache = new Map();
  return async (rawUrl) => {
    let u;
    try { u = new URL(rawUrl); } catch { return 'not a URL'; }
    if (!['http:', 'https:'].includes(u.protocol)) return null; // mailto:, tel: and the rest are Linkinator's to skip
    if (u.username || u.password) return 'credentials in the URL';
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (cache.has(host)) return cache.get(host);
    let reason = null;
    if (net.isIP(host)) reason = ipAllowed(host, { allowLoopback }) ? null : REFUSED;
    else if (LOCAL_NAMES.test(bareName(host)) && !(allowLoopback && host === 'localhost')) reason = REFUSED;
    else {
      try {
        const list = await lookup(host, { all: true, verbatim: true });
        if (list.some(a => !ipAllowed(a.address, { allowLoopback }))) reason = REFUSED;
      } catch { reason = null; } // an unresolvable host is a broken link, which Linkinator reports itself
    }
    cache.set(host, reason);
    return reason;
  };
}
