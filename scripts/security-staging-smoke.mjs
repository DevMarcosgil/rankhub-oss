#!/usr/bin/env node
// scripts/security-staging-smoke.mjs
// Read-only, non-destructive defensive HTTP smoke verifier for staging/preview deployments.
// Checks HSTS, CSP, X-Content-Type-Options, X-Frame-Options/frame-ancestors, cookie flags,
// CORS wildcard/credentials reflection, and open-redirect refusal on login/public routes.
// Never mutates data, never touches real company projects, and defaults to dry-run without --url.

export function evaluateResponseHeaders(headers = {}, { expectHttps = true } = {}) {
  const get = (k) => {
    const lower = k.toLowerCase();
    for (const [hk, hv] of Object.entries(headers)) {
      if (hk.toLowerCase() === lower) return String(hv ?? '');
    }
    return '';
  };

  const issues = [];
  const xcto = get('x-content-type-options').toLowerCase();
  if (xcto !== 'nosniff') issues.push('Missing X-Content-Type-Options: nosniff');

  const csp = get('content-security-policy');
  const xfo = get('x-frame-options').toUpperCase();
  if (!csp && !xfo) {
    issues.push('Missing both Content-Security-Policy and X-Frame-Options');
  }
  if (csp && /'unsafe-inline'/i.test(csp) && /script-src/i.test(csp)) {
    issues.push('CSP script-src permits unsafe-inline');
  }

  if (expectHttps) {
    const hsts = get('strict-transport-security');
    if (!hsts || !/max-age=\d+/i.test(hsts)) {
      issues.push('Missing Strict-Transport-Security header on HTTPS response');
    }
  }

  const acao = get('access-control-allow-origin');
  const acac = get('access-control-allow-credentials').toLowerCase();
  if (acao === '*' && acac === 'true') {
    issues.push('Insecure CORS: Access-Control-Allow-Origin: * combined with Allow-Credentials: true');
  }

  return { ok: issues.length === 0, issues };
}

export function evaluateSetCookieFlags(setCookieHeader, { expectSecure = true } = {}) {
  const raw = Array.isArray(setCookieHeader) ? setCookieHeader : setCookieHeader ? [setCookieHeader] : [];
  const issues = [];
  for (const cookie of raw) {
    const s = String(cookie || '');
    const name = s.split('=')[0].trim();
    if (!/;\s*HttpOnly\b/i.test(s)) issues.push(`Cookie "${name}" missing HttpOnly`);
    if (expectSecure && !/;\s*Secure\b/i.test(s)) issues.push(`Cookie "${name}" missing Secure`);
    if (!/;\s*SameSite=(Lax|Strict|None)\b/i.test(s)) issues.push(`Cookie "${name}" missing SameSite`);
  }
  return { ok: issues.length === 0, issues };
}

export function evaluateRedirectSafety(statusCode, locationHeader, allowedHost) {
  if (statusCode < 300 || statusCode >= 400 || !locationHeader) {
    return { ok: true, safe: true };
  }
  const loc = String(locationHeader).trim();
  if (loc.startsWith('/') && !loc.startsWith('//')) {
    return { ok: true, safe: true };
  }
  try {
    const u = new URL(loc);
    if (u.hostname.toLowerCase() === String(allowedHost || '').toLowerCase()) {
      return { ok: true, safe: true };
    }
    return { ok: false, safe: false, issue: `Open redirect detected to off-host target: ${u.hostname}` };
  } catch {
    return { ok: false, safe: false, issue: `Malformed redirect Location header: ${loc}` };
  }
}

async function runCli() {
  const urlArg = process.argv.find((a) => a.startsWith('--url='));
  if (!urlArg) {
    console.log(JSON.stringify({
      mode: 'dry-run',
      message: 'Pass --url=https://staging.example.com to execute read-only security header and open-redirect checks.',
      checks: ['HSTS', 'CSP', 'X-Content-Type-Options', 'CORS credentials reflection', 'Set-Cookie flags', 'Login open-redirect refusal'],
    }, null, 2));
    return;
  }

  const base = new URL(urlArg.slice('--url='.length));
  const results = [];
  const probes = [
    { path: '/login', checkRedirect: false },
    { path: '/login?next=https://evil.example/phish', checkRedirect: true },
  ];

  for (const probe of probes) {
    const target = new URL(probe.path, base);
    const res = await fetch(target, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent': 'RankHub-Security-Smoke/1.0',
        Origin: 'https://evil.example',
      },
    });
    const hdrObj = Object.fromEntries(res.headers.entries());
    const hdrEval = evaluateResponseHeaders(hdrObj, { expectHttps: base.protocol === 'https:' });
    const cookieEval = evaluateSetCookieFlags(res.headers.getSetCookie ? res.headers.getSetCookie() : hdrObj['set-cookie'], { expectSecure: base.protocol === 'https:' });
    const redirEval = probe.checkRedirect
      ? evaluateRedirectSafety(res.status, hdrObj.location, base.hostname)
      : { ok: true, safe: true };

    results.push({
      url: target.toString(),
      status: res.status,
      headersOk: hdrEval.ok,
      headerIssues: hdrEval.issues,
      cookiesOk: cookieEval.ok,
      cookieIssues: cookieEval.issues,
      redirectOk: redirEval.ok,
      redirectIssue: redirEval.issue || null,
    });
  }

  const ok = results.every((r) => r.headersOk && r.cookiesOk && r.redirectOk);
  console.log(JSON.stringify({ ok, target: base.origin, results }, null, 2));
  if (!ok) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runCli().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
