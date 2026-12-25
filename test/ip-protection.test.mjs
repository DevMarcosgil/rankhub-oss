import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  inspectSourceLeakPath,
  sanitizeErrorForClient,
  createSourceLeakShieldMiddleware,
  createSafeErrorHandler,
  hashClientIp,
  detectClonerUserAgent,
  isCanaryTrapPath,
  createAntiCloneAndCanaryMiddleware,
  generateForensicWatermark,
  verifyForensicWatermark,
  createForensicWatermarkMiddleware,
  stripProprietaryFields,
  createClientPayloadSanitizerMiddleware,
  classifyAssetAccess,
  checkSameSiteAssetFetch,
  createAuthenticatedAssetGateMiddleware,
  extractApiEntityPattern,
  inspectAndCapApiQuery,
  createApiAntiScrapingMiddleware,
  safeViewLocals,
  createIpProtectionStore,
  signProtectedAssetUrl,
  verifyProtectedAssetUrl,
  registerIpProtectionAdminRoutes,
  createHoneytokenSignature,
  injectApiMetaWatermark,
  injectZeroWidthFingerprint,
  decodeZeroWidthFingerprint,
  createThreatEscalationEngine,
  registerIpProtectionPlugin,
} from '../src/security/ip-protection/index.js';
import { hardenJsSource, hardenDirectory } from '../scripts/harden-client-assets.mjs';
import { verifyAssetIntegrity } from '../scripts/verify-asset-integrity.mjs';
import { runIpProtectionPreflight } from '../scripts/ip-protection-preflight.mjs';
import { auditRepoIpExposure } from '../scripts/audit-repo-ip-exposure.mjs';

function mockRes() {
  const headers = new Map();
  let statusCode = 200;
  let jsonBody = null;
  return {
    locals: {},
    headersSent: false,
    setHeader(k, v) { headers.set(k.toLowerCase(), v); },
    removeHeader(k) { headers.delete(k.toLowerCase()); },
    getHeader(k) { return headers.get(k.toLowerCase()); },
    status(code) { statusCode = code; return this; },
    json(body) { jsonBody = body; this.headersSent = true; return this; },
    getStatus() { return statusCode; },
    getJson() { return jsonBody; },
  };
}

test('source-leak-shield blocks dotfiles, source maps, src/, migrations/, SQL, and agent docs', () => {
  const blockedPaths = [
    '/.git/config', '/.env', '/public/js/app.js.map', '/src/app.js',
    '/migrations/912_ip_protection_and_canary_audit.sql', '/views/ros/jobs.ejs',
    '/package.json', '/deploy.py', '/CLAUDE.md', '/AGENTS.md', '/backup.sql',
    '/public/%2e%2e/src/app.js',
  ];
  for (const p of blockedPaths) {
    assert.equal(inspectSourceLeakPath(p).blocked, true, `Expected blocked for ${p}`);
  }
  for (const p of ['/ros/jobs', '/public/js/ip-deterrence.js', '/public/css/app.css', '/api/v1/projects/22']) {
    assert.equal(inspectSourceLeakPath(p).blocked, false, `Expected allowed for ${p}`);
  }
});

test('source-leak-shield middleware enforces no-store on authenticated routes and blocks probes', () => {
  const mw = createSourceLeakShieldMiddleware({ enabled: true });

  const res1 = mockRes();
  let next1 = false;
  mw({ originalUrl: '/.git/HEAD', method: 'GET' }, res1, () => { next1 = true; });
  assert.equal(next1, false);
  assert.equal(res1.getStatus(), 404);

  const res2 = mockRes();
  res2.setHeader('X-Powered-By', 'Express');
  let next2 = false;
  mw({ originalUrl: '/ros/jobs', method: 'GET', user: { id: 7 } }, res2, () => { next2 = true; });
  assert.equal(next2, true);
  assert.equal(res2.getHeader('x-powered-by'), undefined);
  assert.match(res2.getHeader('cache-control'), /no-store/);
  assert.match(res2.getHeader('x-robots-tag'), /noindex/);
});

test('sanitizeErrorForClient & safeErrorHandler strip stacks, file paths, and SQL', () => {
  const err = new Error('SELECT * FROM users failed at /var/www/rankhub/src/db.js:42');
  err.status = 500;
  err.stack = 'Error: boom\n at /var/www/rankhub/src/app.js:99';
  const safe = sanitizeErrorForClient(err, { requestId: 'req-123' });
  assert.equal(safe.error, 'Internal server error');
  assert.equal(JSON.stringify(safe).includes('/var/www'), false);
  assert.equal(JSON.stringify(safe).includes('SELECT'), false);

  const handler = createSafeErrorHandler({ enabled: true });
  const res = mockRes();
  handler(err, { id: 'req-123' }, res, () => {});
  assert.equal(res.getStatus(), 500);
  assert.equal(res.getJson().error, 'Internal server error');
});

test('anti-clone detects cloners, enforces crawl velocity, and triggers canary + revocation', () => {
  assert.equal(detectClonerUserAgent('HTTrack 3.49').matched, true);
  assert.equal(detectClonerUserAgent('Mozilla/5.0 Chrome/130.0').matched, false);
  assert.equal(isCanaryTrapPath('/.env'), true);

  const events = [];
  let revokedReason = null;
  const mw = createAntiCloneAndCanaryMiddleware({
    enabled: true, canaryEnabled: true, maxUniqueAssetsPerMin: 2,
    recordEvent: (e) => events.push(e),
    onRevokeSession: (_req, reason) => { revokedReason = reason; },
  });

  const resCanary = mockRes();
  mw({
    originalUrl: '/.git/config', method: 'GET', ip: '203.0.113.10',
    headers: { 'user-agent': 'Mozilla/5.0' },
    user: { id: 42, workspaceId: 9, projectId: 22 },
  }, resCanary, () => {});
  assert.equal(resCanary.getStatus(), 404);
  assert.equal(revokedReason, 'canary_source_probe');
  assert.equal(events[0].event_type, 'canary_source_probe');
  assert.equal(events[0].client_ip_hash.length, 64);

  const resClone = mockRes();
  mw({ originalUrl: '/ros/jobs', method: 'GET', ip: '203.0.113.11', headers: { 'user-agent': 'SiteSucker/5.0' } }, resClone, () => {});
  assert.equal(resClone.getStatus(), 403);

  const reqBase = { method: 'GET', ip: '203.0.113.12', headers: { 'user-agent': 'Mozilla/5.0' } };
  let passCount = 0;
  for (const p of ['/ros/jobs', '/ros/money', '/ros/schedule']) {
    const r = mockRes();
    let passed = false;
    mw({ ...reqBase, originalUrl: p }, r, () => { passed = true; });
    if (passed) passCount += 1;
    else assert.equal(r.getStatus(), 429);
  }
  assert.equal(passCount, 2);
});

test('forensic-watermark generates and verifies non-PII HMAC tokens', () => {
  const secret = 'test-watermark-secret-key-2026';
  const id = { workspaceId: 12, projectId: 22, userId: 99 };
  const token = generateForensicWatermark(id, secret);
  assert.equal(token.length, 24);
  assert.equal(verifyForensicWatermark(token, id, secret), true);
  assert.equal(verifyForensicWatermark(token, { ...id, userId: 100 }, secret), false);

  const mw = createForensicWatermarkMiddleware({ enabled: true, secret });
  const res = mockRes();
  mw({ user: { id: 99, workspaceId: 12, projectId: 22 } }, res, () => {});
  assert.equal(res.getHeader('x-rankhub-build-ref'), `rh-1-${token}`);
  assert.equal(res.locals.ipWatermarkToken, `rh-1-${token}`);
});

test('client-payload-sanitizer and safeViewLocals strip proprietary IP and process.env', () => {
  const dirty = {
    jobId: 101, systemPrompt: 'SECRET', env: { DB_PASS: 'nope' },
    nested: { privateFormula: 'x*2', okField: 'keep' },
  };
  const { sanitized } = stripProprietaryFields(dirty);
  assert.equal(sanitized.systemPrompt, undefined);
  assert.equal(sanitized.nested.privateFormula, undefined);
  assert.equal(sanitized.nested.okField, 'keep');

  const safeLocals = safeViewLocals(dirty);
  assert.equal(safeLocals.env, undefined);
  assert.equal(safeLocals.systemPrompt, undefined);
  assert.equal(safeLocals.jobId, 101);

  const mw = createClientPayloadSanitizerMiddleware({ enabled: true });
  const res = mockRes();
  mw({}, res, () => {});
  res.json(dirty);
  assert.equal(res.getJson().systemPrompt, undefined);
});

test('authenticated-asset-gate blocks unauthenticated proprietary JS and cross-site fetches', () => {
  assert.equal(classifyAssetAccess('/public/js/login.js').isProtectedAsset, false);
  assert.equal(classifyAssetAccess('/public/js/ros-estimator.js').isProtectedAsset, true);
  assert.equal(checkSameSiteAssetFetch({ 'sec-fetch-site': 'cross-site' }).allowed, false);
  assert.equal(checkSameSiteAssetFetch({ 'sec-fetch-site': 'same-origin' }).allowed, true);

  const mw = createAuthenticatedAssetGateMiddleware({ enabled: true });

  const resUnauth = mockRes();
  mw({ originalUrl: '/public/js/ros-estimator.js', headers: { 'sec-fetch-site': 'same-origin' } }, resUnauth, () => {});
  assert.equal(resUnauth.getStatus(), 401);

  const resXssi = mockRes();
  mw({ originalUrl: '/public/js/ros-estimator.js', user: { id: 1 }, headers: { 'sec-fetch-site': 'cross-site' } }, resXssi, () => {});
  assert.equal(resXssi.getStatus(), 403);

  const resOk = mockRes();
  let passed = false;
  mw({ originalUrl: '/public/js/ros-estimator.js', user: { id: 1 }, headers: { 'sec-fetch-site': 'same-origin' } }, resOk, () => { passed = true; });
  assert.equal(passed, true);
  assert.match(resOk.getHeader('cache-control'), /no-store/);
});

test('api-anti-scraping-guard caps pagination, blocks debug flags, and throttles ID enumeration', () => {
  assert.deepEqual(extractApiEntityPattern('/api/v1/templates/482'), { pattern: '/api/v1/templates/:id', entityId: '482' });

  const q = { limit: '5000', page: '1' };
  const check = inspectAndCapApiQuery(q, { maxPageSize: 100 });
  assert.equal(q.limit, '100');
  assert.equal(check.cappedKeys.length, 1);

  const mw = createApiAntiScrapingMiddleware({ enabled: true, maxPageSize: 50, maxUniqueIdsPerMin: 2 });

  const resDbg = mockRes();
  mw({ originalUrl: '/api/v1/jobs?debug=1', query: { debug: '1' } }, resDbg, () => {});
  assert.equal(resDbg.getStatus(), 400);

  let ok = 0;
  for (const id of [10, 11, 12]) {
    const r = mockRes();
    let nextCalled = false;
    mw({ originalUrl: `/api/v1/templates/${id}`, query: {}, user: { id: 5 } }, r, () => { nextCalled = true; });
    if (nextCalled) ok += 1;
    else assert.equal(r.getStatus(), 429);
  }
  assert.equal(ok, 2);
});

test('audit-store-helper scopes all queries by workspace_id and project_id', async () => {
  const calls = [];
  const fakeDb = {
    async execute(sql, params) {
      calls.push({ sql, params });
      return [[{ workspace_id: 9, project_id: 22, user_id: 42, watermark_token: 'abc' }]];
    },
  };
  const store = createIpProtectionStore(fakeDb);
  await store.recordIpEvent({
    workspace_id: 9, project_id: 22, user_id: 42, event_type: 'canary_source_probe',
    severity: 'critical', request_method: 'GET', request_path: '/.env',
    client_ip_hash: hashClientIp('1.2.3.4'), user_agent: 'curl', action_taken: 'blocked',
  });
  await store.upsertWatermark({ workspaceId: 9, projectId: 22, userId: 42, watermarkToken: 'abcdef1234567890abcdef12' });
  const events = await store.listRecentIpEvents({ workspaceId: 9, projectId: 22, limit: 500 });
  const wm = await store.resolveWatermark({ workspaceId: 9, projectId: 22, watermarkToken: 'rh-1-abc' });

  assert.equal(calls.length, 4);
  assert.equal(calls[2].params[2], 100);
  assert.equal(events.length, 1);
  assert.equal(wm.user_id, 42);
});

test('registerIpProtectionPlugin ships dark (default OFF) and mounts all Wave 1-4 guards when ON', () => {
  const mounted = [];
  const fakeApp = {
    disabled: [],
    disable(k) { this.disabled.push(k); },
    use(fn) { mounted.push(fn); },
  };

  assert.equal(registerIpProtectionPlugin(fakeApp, { env: {} }).mounted, false);
  assert.equal(mounted.length, 0);

  const onRes = registerIpProtectionPlugin(fakeApp, {
    env: {
      IP_PROTECTION_GUARD: '1', IP_PROTECTION_CANARY_TRAPS: '1',
      IP_PROTECTION_AUTH_ASSET_GATE: '1', IP_PROTECTION_API_ANTI_SCRAPE: '1',
      IP_PROTECTION_UI_DETERRENCE: '1', IP_PROTECTION_WATERMARK_SECRET: 'super-secret-watermark-2026',
    },
  });
  assert.equal(onRes.mounted, true);
  assert.equal(mounted.length, 7);
});

test('harden-client-assets + verify-asset-integrity round-trip passes and catches tampering', async () => {
  const sample = '/* comment */\nconst u = "https://ops.example.com";\n//# sourceMappingURL=demo.js.map\n';
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-ip-w4-'));
  const srcDir = path.join(tmp, 'src');
  const outDir = path.join(tmp, 'out');
  await fs.mkdir(srcDir, { recursive: true });
  await fs.writeFile(path.join(srcDir, 'demo.js'), sample, 'utf8');
  await fs.writeFile(path.join(srcDir, 'demo.js.map'), '{}', 'utf8');

  await hardenDirectory(srcDir, outDir);
  assert.equal((await verifyAssetIntegrity(outDir)).passed, true);

  await fs.appendFile(path.join(outDir, 'demo.js'), '// tampered\n', 'utf8');
  assert.equal((await verifyAssetIntegrity(outDir)).passed, false);
  assert.equal(hardenJsSource(sample).includes('sourceMappingURL'), false);
});

test('ip-protection-preflight catches inline scripts + process.env in views', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-preflight-w4-'));
  await fs.mkdir(path.join(tmp, 'views'), { recursive: true });
  await fs.writeFile(path.join(tmp, 'views', 'bad.ejs'), '<script>alert(1)</script><%= process.env.SECRET %>', 'utf8');
  const bad = await runIpProtectionPreflight(tmp);
  assert.equal(bad.passed, false);
  assert.equal(bad.findings.length, 2);
});

test('signed-asset-url binds to workspace/project/user/path and rejects expiry or tampering', () => {
  const secret = 'signed-asset-secret-key-2026';
  const nowMs = 1_765_500_000_000;
  const signed = signProtectedAssetUrl({
    assetPath: '/downloads/templates/roofing-master.pdf',
    workspaceId: 9, projectId: 22, userId: 42, ttlSeconds: 120, nowMs,
  }, secret);

  assert.equal(verifyProtectedAssetUrl({
    assetPath: '/downloads/templates/roofing-master.pdf',
    expiresAt: signed.expiresAt, signature: signed.signature,
    workspaceId: 9, projectId: 22, userId: 42, nowMs: nowMs + 60_000,
  }, secret).valid, true);

  assert.equal(verifyProtectedAssetUrl({
    assetPath: '/downloads/templates/roofing-master.pdf',
    expiresAt: signed.expiresAt, signature: signed.signature,
    workspaceId: 9, projectId: 22, userId: 42, nowMs: nowMs + 125_000,
  }, secret).reason, 'signature_expired');

  assert.equal(verifyProtectedAssetUrl({
    assetPath: '/downloads/templates/roofing-master.pdf',
    expiresAt: signed.expiresAt, signature: signed.signature,
    workspaceId: 9, projectId: 22, userId: 99, nowMs: nowMs + 10_000,
  }, secret).reason, 'signature_mismatch');
});

test('ip-protection-admin-routes ships dark, enforces admin auth, and resolves watermarks', async () => {
  const routes = new Map();
  const fakeApp = {
    get(p, ...handlers) { routes.set(`GET ${p}`, handlers); },
    post(p, ...handlers) { routes.set(`POST ${p}`, handlers); },
  };

  assert.equal(registerIpProtectionAdminRoutes(fakeApp, { env: {} }).mounted, false);

  const mockStore = {
    async listRecentIpEvents({ workspaceId, projectId }) {
      return [{ id: 1, workspace_id: workspaceId, project_id: projectId, event_type: 'canary_source_probe' }];
    },
    async resolveWatermark({ watermarkToken }) {
      return watermarkToken === 'rh-1-abcd' ? { workspace_id: 9, project_id: 22, user_id: 42 } : null;
    },
  };
  assert.equal(registerIpProtectionAdminRoutes(fakeApp, {
    env: { IP_PROTECTION_ADMIN_API: '1', IP_PROTECTION_GUARD: '1' },
    store: mockStore,
  }).mounted, true);

  async function runRoute(key, req) {
    const handlers = routes.get(key);
    const res = mockRes();
    let idx = 0;
    async function next() { const fn = handlers[idx++]; if (fn) await fn(req, res, next); }
    await next();
    return res;
  }

  assert.equal((await runRoute('GET /api/admin/ip-protection/health', { user: { id: 1, role: 'crew' } })).getStatus(), 403);
  assert.equal((await runRoute('GET /api/admin/ip-protection/health', { user: { id: 1, role: 'admin' } })).getStatus(), 200);
  assert.equal((await runRoute('GET /api/admin/ip-protection/events', { user: { id: 1, role: 'owner', workspaceId: 9, projectId: 22 }, query: { limit: '10' } })).getJson().count, 1);
  assert.equal((await runRoute('POST /api/admin/ip-protection/watermark/resolve', { user: { id: 1, role: 'admin', workspaceId: 9, projectId: 22 }, body: { watermarkToken: 'rh-1-abcd' } })).getJson().match.user_id, 42);
  assert.equal((await runRoute('POST /api/admin/ip-protection/watermark/resolve', { user: { id: 1, role: 'admin', workspaceId: 9, projectId: 22 }, body: { watermarkToken: 'rh-1-nope' } })).getStatus(), 404);
});

test('honeytoken-injector attaches _meta.buildRef and round-trips zero-width forensic fingerprints', () => {
  const secret = 'honeytoken-secret-key-2026';
  const ref = createHoneytokenSignature({ workspaceId: 9, projectId: 22, userId: 42, resource: 'pricebook' }, secret);
  assert.match(ref, /^rh-ht-1-[a-f0-9]{16}$/);

  const wrapped = injectApiMetaWatermark({ items: [1, 2] }, { workspaceId: 9, projectId: 22, userId: 42 }, secret);
  assert.match(wrapped._meta.buildRef, /^rh-ht-1-[a-f0-9]{16}$/);
  assert.deepEqual(injectApiMetaWatermark([1, 2], { workspaceId: 9, userId: 42 }, secret), [1, 2]);

  const watermarked = injectZeroWidthFingerprint('Roof Replacement Proposal — Standard Scope', 'rh-1-deadbeef');
  assert.notEqual(watermarked, 'Roof Replacement Proposal — Standard Scope');
  assert.equal(decodeZeroWidthFingerprint(watermarked), 'rh-1-deadbeef');
  assert.equal(decodeZeroWidthFingerprint('Plain text without watermark'), null);
});

test('threat-escalation aggregates repeat violations and triggers throttle then revoke_session', () => {
  const escalated = [];
  const engine = createThreatEscalationEngine({
    throttleThreshold: 80, revokeThreshold: 100,
    onEscalate: (d) => escalated.push(d),
  });

  assert.equal(engine.recordSignal('u:42', 'source_leak_path_blocked', { workspaceId: 9, projectId: 22, userId: 42 }).action, 'allow');
  assert.equal(engine.recordSignal('u:42', 'api_enumeration_probe', { workspaceId: 9, projectId: 22, userId: 42 }).action, 'throttle');
  assert.equal(engine.recordSignal('u:42', 'proprietary_asset_blocked', { workspaceId: 9, projectId: 22, userId: 42 }).action, 'revoke_session');
  assert.equal(escalated.length, 2);
});

test('audit-repo-ip-exposure produces structured audit report for the kit', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rh-audit-w4-'));
  await fs.mkdir(path.join(tmp, 'public', 'js'), { recursive: true });
  await fs.writeFile(path.join(tmp, 'public', 'js', 'ros-app.js'), 'export const x = 1;\n', 'utf8');
  const report = await auditRepoIpExposure(tmp);
  assert.equal(report.preflightPassed, true);
  assert.equal(report.findingCount, 0);
  assert.equal(report.protectedPublicAssetCount, 1);
});
