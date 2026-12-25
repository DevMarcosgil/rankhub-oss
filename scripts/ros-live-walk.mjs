#!/usr/bin/env node
// scripts/ros-live-walk.mjs — Signed-in headless Chrome end-to-end ROS hub & card walk on Project 22.
// Walks /library + all 10 ROS destinations on https://ops.example.com, discovers every visible card link,
// visits each unique ROS / app route strictly scoped to Project 22 (Bluegrass Test Services LLC),
// and checks HTTP status, login bounce, 390px overflow, and template leak markers ($NaN / undefined / null).
// Never writes data and never touches real business projects (1, 2, 4, 6, 20, 21).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchPhone } from './lib/cdp-phone.mjs';

export const ALLOWED_LIVE_HOSTS = Object.freeze(['ops.example.com']);
export const REAL_COMPANY_PROJECT_IDS = Object.freeze([1, 2, 4, 6, 20, 21]);
export const DEFAULT_SAFE_PROJECT_ID = 22;

export const ROS_HUB_DESTINATIONS = Object.freeze([
  '/library',
  '/library/app/today',
  '/library/app/jobs',
  '/library/app/schedule',
  '/library/app/customers',
  '/library/app/calls',
  '/library/app/capture',
  '/library/app/money',
  '/library/app/grow',
  '/library/app/ask',
  '/library/app/all-tools',
]);

export function assertAllowedLiveOrigin(rawBase) {
  let parsed;
  try {
    parsed = new URL(String(rawBase || '').trim());
  } catch {
    throw new Error(`Invalid base URL: ${rawBase}`);
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_LIVE_HOSTS.includes(parsed.hostname)) {
    throw new Error(`Refusing to send owner credentials to non-allowlisted host: ${parsed.hostname}`);
  }
  return parsed.origin;
}

export function assertSafeTestProject(projectId) {
  const pid = Number(projectId);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`Invalid project ID for live walk: ${projectId}`);
  }
  if (REAL_COMPANY_PROJECT_IDS.includes(pid)) {
    throw new Error(`Refusing to walk real business project ${pid}; use Project 22 (Bluegrass Test Services LLC)`);
  }
  return pid;
}

export function normalizeProjectScopedPath(href, projectId = DEFAULT_SAFE_PROJECT_ID, baseOrigin = 'https://ops.example.com') {
  const safePid = assertSafeTestProject(projectId);
  if (!href || typeof href !== 'string') return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('mailto:') || trimmed.startsWith('tel:') || trimmed.startsWith('javascript:')) {
    return null;
  }
  let url;
  try {
    url = new URL(trimmed, baseOrigin);
  } catch {
    return null;
  }
  if (url.origin !== baseOrigin) return null;
  if (url.pathname === '/logout' || url.pathname.startsWith('/api/')) return null;
  if (url.pathname.endsWith('.csv') || url.pathname.endsWith('.pdf') || url.pathname.endsWith('.zip')) return null;
  url.searchParams.set('project', String(safePid));
  url.hash = '';
  return url.pathname + url.search;
}

export function extractHubCardLinks(hrefs, projectId = DEFAULT_SAFE_PROJECT_ID, baseOrigin = 'https://ops.example.com') {
  const safePid = assertSafeTestProject(projectId);
  const seen = new Set();
  for (const raw of hrefs || []) {
    const norm = normalizeProjectScopedPath(raw, safePid, baseOrigin);
    if (!norm) continue;
    seen.add(norm);
  }
  return [...seen];
}

export function inspectPageBody(text) {
  const raw = String(text || '');
  const leaks = [];
  if (raw.includes('$NaN') || /\bNaN\b/.test(raw)) leaks.push('NaN');
  if (/>\s*undefined\s*</.test(raw) || /\bundefined\b/.test(raw) && /\$undefined/.test(raw)) leaks.push('undefined');
  if (/>\s*null\s*</.test(raw)) leaks.push('null');
  return { clean: leaks.length === 0, leaks };
}

async function signIn(baseOrigin, email, password, safeProjectId) {
  const jar = (r) => Object.fromEntries(
    (r.headers.getSetCookie?.() || [])
      .map((c) => c.split(';')[0].split('='))
      .map(([k, ...v]) => [k, v.join('=')])
  );
  const loginGet = await fetch(`${baseOrigin}/login`, { redirect: 'manual' });
  const csrf = jar(loginGet).rh_csrf || '';
  const loginPost = await fetch(`${baseOrigin}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      origin: baseOrigin,
      cookie: `rh_csrf=${csrf}`,
    },
    body: new URLSearchParams({ email, password, next: '/library', _csrf: csrf }),
  });
  const cookies = jar(loginPost);
  if (!cookies.rh_session) {
    throw new Error(`Sign-in failed with HTTP ${loginPost.status}`);
  }
  return { ...cookies, rh_project: String(safeProjectId) };
}

async function runCli() {
  const baseOrigin = assertAllowedLiveOrigin(process.argv[2] || 'https://ops.example.com');
  const safeProjectId = assertSafeTestProject(process.env.ROS_WALK_PROJECT_ID || DEFAULT_SAFE_PROJECT_ID);
  const maxCards = Math.min(Math.max(Number(process.env.ROS_WALK_MAX_CARDS || 80), 10), 150);
  const widths = String(process.env.LIVE_WIDTHS || '390,1440').split(',').map(Number).filter(Boolean);
  const email = process.env.RANKHUB_OWNER_EMAIL;
  const password = process.env.RANKHUB_OWNER_PASSWORD;
  if (!email || !password) {
    console.error('RANKHUB_OWNER_EMAIL and RANKHUB_OWNER_PASSWORD must be set');
    process.exit(2);
  }

  const cookies = await signIn(baseOrigin, email, password, safeProjectId);
  const cookieHeader = Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');

  const discovered = new Set(ROS_HUB_DESTINATIONS.map((p) => normalizeProjectScopedPath(p, safeProjectId, baseOrigin)).filter(Boolean));
  const results = [];
  let failures = 0;

  for (const width of widths) {
    const phone = await launchPhone({
      width,
      height: width < 1000 ? 844 : 900,
      mobile: width < 1000,
    });
    if (!phone) {
      console.error('Chrome binary not found (set CHROME)');
      process.exit(1);
    }
    try {
      await phone.setCookies(baseOrigin, cookies);

      // Phase 1: Walk all 10 ROS hubs and collect every visible card link on the first pass.
      const hubPaths = ROS_HUB_DESTINATIONS.map((p) => normalizeProjectScopedPath(p, safeProjectId, baseOrigin)).filter(Boolean);
      for (const hubPath of hubPaths) {
        const httpRes = await fetch(baseOrigin + hubPath, { headers: { cookie: cookieHeader }, redirect: 'follow' });
        const html = await httpRes.text();
        const bodyCheck = inspectPageBody(html);
        const info = await phone.open(baseOrigin + hubPath, 900);
        if (width === widths[0]) {
          const hrefs = await phone.evaluate(`(() => [...document.querySelectorAll('main a[href], .ros-screen a[href], [data-shell="ros"] a[href]')].map((a) => a.getAttribute('href')).filter(Boolean))()`);
          for (const cardPath of extractHubCardLinks(hrefs, safeProjectId, baseOrigin)) {
            if (discovered.size < maxCards) discovered.add(cardPath);
          }
        }
        const bounced = info.path.startsWith('/login');
        const ok = httpRes.status < 400 && !bounced && !info.overflow && bodyCheck.clean;
        if (!ok) failures++;
        results.push({
          kind: 'hub',
          width,
          requested: hubPath,
          landed: info.path,
          status: httpRes.status,
          overflow: info.overflow,
          scrollWidth: info.sw,
          bounced,
          leaks: bodyCheck.leaks,
          offenders: info.offenders,
          ok,
        });
        console.log(`${ok ? 'ok  ' : 'FAIL'} [hub ${width}px] ${hubPath} -> HTTP ${httpRes.status} sw=${info.sw}`);
      }

      // Phase 2: Click/open every discovered hub card destination at 390px phone width.
      if (width === widths[0]) {
        const cardQueue = [...discovered].filter((p) => !hubPaths.includes(p));
        for (const cardPath of cardQueue) {
          const httpRes = await fetch(baseOrigin + cardPath, { headers: { cookie: cookieHeader }, redirect: 'follow' });
          const html = await httpRes.text();
          const bodyCheck = inspectPageBody(html);
          const info = await phone.open(baseOrigin + cardPath, 800);
          const bounced = info.path.startsWith('/login');
          const shell = await phone.evaluate(`document.documentElement.getAttribute('data-shell') || document.body?.getAttribute('data-shell') || 'classic'`);
          const ok = httpRes.status < 400 && !bounced && !info.overflow && bodyCheck.clean;
          if (!ok) failures++;
          results.push({
            kind: 'card',
            width,
            requested: cardPath,
            landed: info.path,
            shell,
            status: httpRes.status,
            overflow: info.overflow,
            scrollWidth: info.sw,
            bounced,
            leaks: bodyCheck.leaks,
            offenders: info.offenders,
            ok,
          });
          console.log(`${ok ? 'ok  ' : 'FAIL'} [card ${width}px shell=${shell}] ${cardPath} -> HTTP ${httpRes.status} sw=${info.sw}`);
        }
      }
    } finally {
      await phone.close();
    }
  }

  const summary = {
    projectId: safeProjectId,
    baseOrigin,
    checkedAt: new Date().toISOString(),
    totalChecks: results.length,
    passed: results.length - failures,
    failed: failures,
    discoveredCards: discovered.size,
    results,
  };
  fs.writeFileSync('ros-live-walk.json', JSON.stringify(summary, null, 2));
  console.log(`ROS Project ${safeProjectId} walk complete: ${summary.passed}/${summary.totalChecks} checks passed (${discovered.size} unique routes discovered).`);
  process.exit(failures > 0 ? 1 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch((err) => {
    console.error('ros-live-walk error:', err.message);
    process.exit(1);
  });
}
