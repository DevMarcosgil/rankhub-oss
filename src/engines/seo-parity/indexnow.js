/**
 * SSRF-Safe IndexNow Submission Engine (Bing, Yandex, Yep fallback order)
 * with per-URL content-hash diffing so only changed URLs are pinged.
 * Logic pattern inspired by open-seo (Copyright (c) 2026 Ben Senescu, MIT License).
 */

import { createHash } from 'node:crypto';

export const INDEXNOW_ENDPOINTS = [
  { engine: 'bing', url: 'https://www.bing.com/indexnow' },
  { engine: 'yandex', url: 'https://yandex.com/indexnow' },
  { engine: 'yep', url: 'https://indexnow.yep.com/indexnow' },
];

const PRIVATE_HOST_PATTERNS = [
  /^localhost$/i,
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^0\./,
  /^::1$/,
  /^fc/i,
  /^fd/i,
  /^fe80:/i,
  /\.local$/i,
  /\.internal$/i,
];

/**
 * SSRF guard: only allows public http/https URLs (blocks loopback, RFC1918,
 * link-local metadata 169.254.169.254, IPv6 ULA, and .local/.internal).
 */
export function validatePublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { ok: false, reason: 'disallowed_protocol' };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || PRIVATE_HOST_PATTERNS.some((re) => re.test(host))) {
    return { ok: false, reason: 'private_or_local_host' };
  }
  return { ok: true, url: parsed.toString(), host };
}

export function hashPagePayload(contentOrLastmod) {
  return createHash('sha256').update(String(contentOrLastmod ?? '')).digest('hex');
}

/**
 * Filters candidate URLs down to only valid public URLs whose content_hash
 * changed since the last recorded ledger entry.
 */
export function diffChangedUrls(candidates = [], ledgerMap = new Map()) {
  const changed = [];
  const rejected = [];

  for (const item of candidates) {
    const check = validatePublicUrl(item.url);
    if (!check.ok) {
      rejected.push({ url: item.url, reason: check.reason });
      continue;
    }
    const nextHash = item.contentHash || hashPagePayload(item.lastmod || item.content || item.url);
    const prevHash = ledgerMap.get(check.url);
    if (prevHash !== nextHash) {
      changed.push({ url: check.url, host: check.host, contentHash: nextHash });
    }
  }

  return { changed, rejected };
}

/**
 * Submits changed URLs to IndexNow endpoints in fallback order using an injected
 * fetch implementation (easy to stub in tests; never runs unrequested network calls).
 */
export async function submitIndexNow({
  host,
  key,
  keyLocation,
  urlList = [],
  fetchImpl = globalThis.fetch,
  endpoints = INDEXNOW_ENDPOINTS,
}) {
  if (!host || !key) throw new Error('IndexNow requires host and key');
  if (!urlList.length) return { ok: true, submitted: 0, engine: null, status: 204 };

  const safeUrls = [];
  for (const u of urlList) {
    const check = validatePublicUrl(u);
    if (check.ok && check.host === host.toLowerCase()) safeUrls.push(check.url);
  }
  if (!safeUrls.length) return { ok: false, submitted: 0, reason: 'no_valid_host_urls' };

  const body = JSON.stringify({
    host,
    key,
    keyLocation: keyLocation || `https://${host}/${key}.txt`,
    urlList: safeUrls.slice(0, 10000),
  });

  const attempts = [];
  for (const ep of endpoints) {
    try {
      const res = await fetchImpl(ep.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body,
      });
      attempts.push({ engine: ep.engine, status: res.status });
      if (res.status === 200 || res.status === 202) {
        return {
          ok: true,
          engine: ep.engine,
          status: res.status,
          submitted: safeUrls.length,
          attempts,
          cost_usd: 0,
        };
      }
    } catch (err) {
      attempts.push({ engine: ep.engine, error: String(err?.message || err) });
    }
  }

  return { ok: false, submitted: 0, attempts, cost_usd: 0 };
}
