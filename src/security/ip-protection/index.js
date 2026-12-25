/**
 * src/security/ip-protection/index.js
 * Ship-Dark barrel & Express plugin for RankHub IP & Source-Code Protection (Waves 1–4).
 */

import {
  inspectSourceLeakPath,
  sanitizeErrorForClient,
  createSourceLeakShieldMiddleware,
  createSafeErrorHandler,
} from './source-leak-shield.js';
import {
  hashClientIp,
  detectClonerUserAgent,
  isCanaryTrapPath,
  createCrawlVelocityTracker,
  createAntiCloneAndCanaryMiddleware,
} from './anti-clone-and-canary.js';
import {
  generateForensicWatermark,
  verifyForensicWatermark,
  createForensicWatermarkMiddleware,
} from './forensic-watermark.js';
import {
  stripProprietaryFields,
  createClientPayloadSanitizerMiddleware,
} from './client-payload-sanitizer.js';
import {
  classifyAssetAccess,
  checkSameSiteAssetFetch,
  createAuthenticatedAssetGateMiddleware,
} from './authenticated-asset-gate.js';
import {
  extractApiEntityPattern,
  inspectAndCapApiQuery,
  createApiAntiScrapingMiddleware,
} from './api-anti-scraping-guard.js';
import {
  signProtectedAssetUrl,
  verifyProtectedAssetUrl,
  createSignedAssetUrlMiddleware,
} from './signed-asset-url.js';
import {
  createHoneytokenSignature,
  injectApiMetaWatermark,
  injectZeroWidthFingerprint,
  decodeZeroWidthFingerprint,
} from './honeytoken-injector.js';
import {
  SIGNAL_WEIGHTS,
  createThreatEscalationEngine,
} from './threat-escalation.js';
import { safeViewLocals } from './view-helpers.js';
import { createIpProtectionStore } from './audit-store-helper.js';
import { registerIpProtectionAdminRoutes } from '../../routes/ip-protection-admin-routes.js';

export {
  inspectSourceLeakPath,
  sanitizeErrorForClient,
  createSourceLeakShieldMiddleware,
  createSafeErrorHandler,
  hashClientIp,
  detectClonerUserAgent,
  isCanaryTrapPath,
  createCrawlVelocityTracker,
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
  signProtectedAssetUrl,
  verifyProtectedAssetUrl,
  createSignedAssetUrlMiddleware,
  createHoneytokenSignature,
  injectApiMetaWatermark,
  injectZeroWidthFingerprint,
  decodeZeroWidthFingerprint,
  SIGNAL_WEIGHTS,
  createThreatEscalationEngine,
  safeViewLocals,
  createIpProtectionStore,
  registerIpProtectionAdminRoutes,
};

function isFlagOn(envMap, key) {
  const raw = envMap?.[key];
  return raw === '1' || raw === 'true' || raw === true;
}

export function registerIpProtectionPlugin(app, options = {}) {
  const env = options.env || process.env;
  const guardOn = isFlagOn(env, 'IP_PROTECTION_GUARD');
  const canaryOn = isFlagOn(env, 'IP_PROTECTION_CANARY_TRAPS');
  const authAssetGateOn = isFlagOn(env, 'IP_PROTECTION_AUTH_ASSET_GATE');
  const apiAntiScrapeOn = isFlagOn(env, 'IP_PROTECTION_API_ANTI_SCRAPE');
  const uiDeterrenceOn = isFlagOn(env, 'IP_PROTECTION_UI_DETERRENCE');
  const adminApiOn = isFlagOn(env, 'IP_PROTECTION_ADMIN_API');

  if (!guardOn && !canaryOn && !authAssetGateOn && !apiAntiScrapeOn && !uiDeterrenceOn && !adminApiOn) {
    return {
      mounted: false,
      flags: { guardOn, canaryOn, authAssetGateOn, apiAntiScrapeOn, uiDeterrenceOn, adminApiOn },
    };
  }

  const store = options.store || (options.db ? createIpProtectionStore(options.db) : null);
  const recordEvent = typeof options.recordEvent === 'function'
    ? options.recordEvent
    : (store ? (evt) => store.recordIpEvent(evt) : null);

  const escalation = createThreatEscalationEngine({
    onEscalate: (decision) => {
      if (decision.action === 'revoke_session' && typeof options.onRevokeSession === 'function') {
        options.onRevokeSession({ user: decision.userId ? { id: decision.userId } : null }, decision.signalType);
      }
      if (typeof options.onEscalate === 'function') {
        options.onEscalate(decision);
      }
    },
  });

  function logBlocked(eventType, severity, actionTaken, details, req) {
    const rawIp = req.ip || req.socket?.remoteAddress || 'unknown';
    const ipHash = hashClientIp(rawIp, env.IP_PROTECTION_SALT);
    const actorKey = req.user?.id ? `u:${req.user.id}` : `ip:${ipHash}`;
    const workspaceId = Number(req.workspaceId || req.user?.workspaceId || 0);
    const projectId = Number(req.projectId || req.user?.projectId || 0);

    escalation.recordSignal(actorKey, eventType, {
      workspaceId,
      projectId,
      userId: req.user?.id ? Number(req.user.id) : null,
    });

    if (!recordEvent) return;
    recordEvent({
      workspace_id: workspaceId,
      project_id: projectId,
      user_id: req.user?.id ? Number(req.user.id) : null,
      event_type: eventType,
      severity,
      request_method: String(req.method || 'GET').slice(0, 16),
      request_path: String(req.originalUrl || req.url || '').slice(0, 512),
      client_ip_hash: ipHash,
      user_agent: String(req.headers?.['user-agent'] || '').slice(0, 255),
      action_taken: actionTaken,
      details_json: JSON.stringify(details || {}),
    });
  }

  if (guardOn && typeof app.disable === 'function') {
    app.disable('x-powered-by');
  }

  if (guardOn || canaryOn) {
    app.use(createAntiCloneAndCanaryMiddleware({
      enabled: guardOn,
      canaryEnabled: canaryOn,
      ipSalt: env.IP_PROTECTION_SALT,
      recordEvent,
      onRevokeSession: options.onRevokeSession,
    }));
  }

  if (guardOn) {
    app.use(createSourceLeakShieldMiddleware({
      enabled: true,
      onBlocked: (info, req) => logBlocked('source_leak_path_blocked', 'high', 'blocked_404', info, req),
    }));

    app.use(createClientPayloadSanitizerMiddleware({ enabled: true }));

    app.use(createForensicWatermarkMiddleware({
      enabled: true,
      secret: env.IP_PROTECTION_WATERMARK_SECRET,
    }));
  }

  if (authAssetGateOn) {
    app.use(createAuthenticatedAssetGateMiddleware({
      enabled: true,
      extraPublicAllowlist: options.extraPublicAllowlist,
      onBlocked: (info, req) => logBlocked('proprietary_asset_blocked', 'medium', 'blocked_asset', info, req),
    }));
  }

  if (apiAntiScrapeOn) {
    app.use(createApiAntiScrapingMiddleware({
      enabled: true,
      maxPageSize: Number(env.IP_PROTECTION_MAX_PAGE_SIZE || 100),
      maxUniqueIdsPerMin: Number(env.IP_PROTECTION_MAX_ENUM_IDS_PER_MIN || 40),
      onViolation: (info, req) => logBlocked(info.type || 'api_scrape_violation', 'high', 'throttled', info, req),
    }));
  }

  if (uiDeterrenceOn) {
    app.use((_req, res, next) => {
      if (res.locals && typeof res.locals === 'object') {
        res.locals.ipDeterrenceEnabled = true;
      }
      next();
    });
  }

  if (adminApiOn && typeof app.get === 'function' && typeof app.post === 'function') {
    registerIpProtectionAdminRoutes(app, { store, env });
  }

  return {
    mounted: true,
    flags: { guardOn, canaryOn, authAssetGateOn, apiAntiScrapeOn, uiDeterrenceOn, adminApiOn },
    escalation,
    errorHandler: createSafeErrorHandler({ enabled: guardOn, logger: options.logger }),
  };
}
