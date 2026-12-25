/**
 * Search Engine Indexing (IndexNow / GSC Queue) & Static Export Bundle Builder (Wave 2).
 *
 * Ship Dark guard: live IndexNow POST requires env.SEO_INDEXNOW_ENABLED === '1'.
 */

function cleanDomain(domain = '') {
  return String(domain || '').trim().replace(/\/+$/, '');
}

function extractHost(domain = '') {
  try {
    return new URL(cleanDomain(domain)).host;
  } catch {
    return cleanDomain(domain).replace(/^https?:\/\//i, '').split('/')[0];
  }
}

export function buildIndexNowPayload({ domain, key, keyLocation = null, urls = [] } = {}) {
  const host = extractHost(domain);
  const cleanUrls = Array.isArray(urls)
    ? [...new Set(urls.map((u) => String(u || '').trim()).filter((u) => /^https?:\/\//i.test(u)))]
    : [];

  return {
    endpoint: 'https://api.indexnow.org/indexnow',
    host,
    key: String(key || ''),
    keyLocation: keyLocation || (host && key ? `https://${host}/${key}.txt` : ''),
    urlList: cleanUrls,
  };
}

export async function submitIndexNow(payload, { fetchImpl = globalThis.fetch, env = process.env, mode = 'dry_run' } = {}) {
  if (!payload?.host || !payload?.key || !Array.isArray(payload?.urlList) || payload.urlList.length === 0) {
    return { ok: false, submitted: false, error: 'invalid_indexnow_payload' };
  }
  if (mode !== 'apply') {
    return { ok: true, submitted: false, mode: 'dry_run', payload };
  }
  if (String(env?.SEO_INDEXNOW_ENABLED ?? '0') !== '1') {
    return { ok: false, submitted: false, mode: 'blocked_ship_dark', error: 'ship_dark_indexnow_disabled', payload };
  }

  const res = await fetchImpl(payload.endpoint || 'https://api.indexnow.org/indexnow', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      host: payload.host,
      key: payload.key,
      keyLocation: payload.keyLocation,
      urlList: payload.urlList,
    }),
  });

  return {
    ok: res.status === 200 || res.status === 202,
    submitted: res.status === 200 || res.status === 202,
    status: res.status,
    url_count: payload.urlList.length,
  };
}

export function buildHtaccessRules({ redirects = [], enableHsts = true } = {}) {
  const lines = [
    '# BEGIN RankHub SEO Fix Engine Rules',
  ];

  if (enableHsts) {
    lines.push('<IfModule mod_headers.c>');
    lines.push('  Header always set Strict-Transport-Security "max-age=31536000; includeSubDomains"');
    lines.push('</IfModule>');
    lines.push('');
  }

  if (Array.isArray(redirects) && redirects.length > 0) {
    lines.push('<IfModule mod_rewrite.c>');
    lines.push('  RewriteEngine On');
    for (const r of redirects) {
      const from = String(r?.from || '').trim().replace(/^\/+/, '');
      const to = String(r?.to || '').trim();
      if (!from || !to) continue;
      lines.push(`  RewriteRule ^${from.replace(/\/+$/, '')}/?$ ${to} [R=301,L]`);
    }
    lines.push('</IfModule>');
  }

  lines.push('# END RankHub SEO Fix Engine Rules');
  return lines.join('\n') + '\n';
}

export function buildStaticApplyBundle({ domain, llmsTxt = '', redirects = [], urls = [], indexNowKey = '' } = {}) {
  return {
    generated_at: new Date().toISOString(),
    domain: cleanDomain(domain),
    files: {
      'llms.txt': llmsTxt || '',
      'htaccess-seo-rules.txt': buildHtaccessRules({ redirects, enableHsts: true }),
      'gsc-indexing-queue.txt': (Array.isArray(urls) ? urls : []).join('\n') + (urls?.length ? '\n' : ''),
    },
    indexnow_payload: indexNowKey ? buildIndexNowPayload({ domain, key: indexNowKey, urls }) : null,
  };
}
