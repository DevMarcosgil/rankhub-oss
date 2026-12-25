/**
 * Live Post-Push Verifier for RankHub SEO Fix Engine (Wave 2).
 *
 * Verifies live HTTP status, 301 Location target, <title> length <= 60,
 * og:image presence, /llms.txt availability, and JSON-LD @type tokens.
 */

function extractTitle(html = '') {
  const m = String(html).match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return m ? m[1].replace(/\s+/g, ' ').trim() : '';
}

function hasOgImage(html = '') {
  return /<meta[^>]+property=["']og:image["'][^>]+content=["'][^"']+["']/i.test(html)
    || /<meta[^>]+content=["'][^"']+["'][^>]+property=["']og:image["']/i.test(html);
}

function hasJsonLdType(html = '', schemaType = '') {
  if (!schemaType) return true;
  const escaped = schemaType.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`"@type"\\s*:\\s*"${escaped}"`, 'i').test(html);
}

export async function verifySingleTarget(target = {}, { fetchImpl = globalThis.fetch } = {}) {
  const url = String(target.url || '').trim();
  const expectStatus = Number(target.expect_status || 200);
  const checks = [];

  if (!url) {
    return {
      url: '',
      ok: false,
      passed_count: 0,
      failed_count: 1,
      checks: [{ check: 'url_present', pass: false, detail: 'missing_url' }],
    };
  }

  let res;
  try {
    res = await fetchImpl(url, { method: 'GET', redirect: 'manual' });
  } catch (err) {
    return {
      url,
      ok: false,
      passed_count: 0,
      failed_count: 1,
      checks: [{ check: 'http_fetch', pass: false, detail: String(err?.message || 'fetch_error') }],
    };
  }

  const statusPass = res.status === expectStatus;
  checks.push({
    check: 'http_status',
    pass: statusPass,
    expected: expectStatus,
    actual: res.status,
  });

  if (target.expect_location) {
    const loc = res.headers?.get ? (res.headers.get('location') || '') : '';
    const locPass = loc.includes(target.expect_location);
    checks.push({
      check: 'redirect_location',
      pass: locPass,
      expected: target.expect_location,
      actual: loc,
    });
  }

  const body = statusPass && expectStatus === 200 && typeof res.text === 'function'
    ? await res.text()
    : '';

  if (target.check_title_max) {
    const title = extractTitle(body);
    const maxLen = Number(target.check_title_max);
    checks.push({
      check: 'title_length',
      pass: title.length > 0 && title.length <= maxLen,
      actual_length: title.length,
      max_length: maxLen,
      title,
    });
  }

  if (target.require_og_image) {
    checks.push({
      check: 'og_image',
      pass: hasOgImage(body),
    });
  }

  if (Array.isArray(target.require_schema_types)) {
    for (const sType of target.require_schema_types) {
      checks.push({
        check: `schema_${sType}`,
        pass: hasJsonLdType(body, sType),
      });
    }
  }

  if (target.require_text) {
    checks.push({
      check: 'body_contains_text',
      pass: body.toLowerCase().includes(String(target.require_text).toLowerCase()),
      expected: target.require_text,
    });
  }

  const passedCount = checks.filter((c) => c.pass).length;
  const failedCount = checks.length - passedCount;

  return {
    url,
    ok: failedCount === 0,
    passed_count: passedCount,
    failed_count: failedCount,
    checks,
  };
}

export async function verifyLiveTargets(targets = [], deps = {}) {
  const results = [];
  for (const t of targets) {
    results.push(await verifySingleTarget(t, deps));
  }
  const passedCount = results.reduce((sum, r) => sum + r.passed_count, 0);
  const failedCount = results.reduce((sum, r) => sum + r.failed_count, 0);
  const overallStatus = failedCount === 0 ? 'pass' : (passedCount > 0 ? 'warn' : 'fail');

  return {
    overall_status: overallStatus,
    passed_count: passedCount,
    failed_count: failedCount,
    checked_at: new Date().toISOString(),
    results,
  };
}
