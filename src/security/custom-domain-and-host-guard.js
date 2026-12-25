// src/security/custom-domain-and-host-guard.js
// Defensive guard against Host header poisoning (password-reset / magic-link hijacking,
// cache poisoning) and unsafe custom-domain onboarding in multi-tenant RankHub.
// Node 22 ESM, zero external deps.

export const PRIMARY_SAAS_HOSTS = Object.freeze([
  'ops.example.com',
  'www.ops.example.com',
  'app.ops.example.com',
  'verticalagent.app',
  'www.verticalagent.app',
  'app.verticalagent.app',
]);

const VALID_HOSTNAME_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

export function normalizeHostHeader(rawHost) {
  if (typeof rawHost !== 'string') return null;
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed || trimmed.length > 253) return null;
  if (/[\s,/\r\n\0\\@]/.test(trimmed)) return null;
  const colonIdx = trimmed.indexOf(':');
  const host = colonIdx >= 0 ? trimmed.slice(0, colonIdx) : trimmed;
  if (colonIdx >= 0) {
    const port = trimmed.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(port)) return null;
  }
  if (!host || IPV4_RE.test(host) || host.includes('[') || host.includes(']')) return null;
  if (!VALID_HOSTNAME_RE.test(host)) return null;
  return host;
}

export function validateHostHeader(rawHost, {
  primaryHosts = PRIMARY_SAAS_HOSTS,
  verifiedTenantDomains = [],
} = {}) {
  const host = normalizeHostHeader(rawHost);
  if (!host) {
    return { ok: false, status: 400, reason: 'Malformed or unsafe Host header' };
  }
  const primaries = new Set(primaryHosts.map((h) => String(h).toLowerCase()));
  if (primaries.has(host)) {
    return { ok: true, host, kind: 'primary' };
  }
  const tenants = new Set(verifiedTenantDomains.map((h) => String(h).toLowerCase()));
  if (tenants.has(host)) {
    return { ok: true, host, kind: 'tenant' };
  }
  return { ok: false, status: 421, reason: `Unrecognized Host header "${host}"` };
}

export function resolveCanonicalAuthOrigin({
  configuredBaseUrl = 'https://ops.example.com',
  fallbackOrigin = 'https://ops.example.com',
} = {}) {
  try {
    const u = new URL(String(configuredBaseUrl || fallbackOrigin));
    if (u.protocol !== 'https:') {
      return { ok: false, origin: fallbackOrigin, reason: 'Configured auth base URL must use HTTPS' };
    }
    return { ok: true, origin: u.origin };
  } catch {
    return { ok: false, origin: fallbackOrigin, reason: 'Invalid configured auth base URL' };
  }
}

export function validateCustomDomainOnboarding(rawDomain, {
  reservedRootDomains = ['ops.example.com', 'verticalagent.app', 'localhost', 'local', 'internal', 'arpa'],
} = {}) {
  const host = normalizeHostHeader(rawDomain);
  if (!host) {
    return { ok: false, error: 'Invalid domain name format' };
  }
  if (host.includes('xn--')) {
    return { ok: false, error: 'Punycode/IDN custom domains require manual verification to prevent homograph spoofing' };
  }
  for (const reserved of reservedRootDomains) {
    const r = String(reserved).toLowerCase();
    if (host === r || host.endsWith(`.${r}`)) {
      return { ok: false, error: `Domain "${host}" is reserved and cannot be claimed as a tenant custom domain` };
    }
  }
  return { ok: true, domain: host };
}
