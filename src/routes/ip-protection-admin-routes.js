/**
 * src/routes/ip-protection-admin-routes.js
 * Admin-only forensic API endpoints, gated behind IP_PROTECTION_ADMIN_API=1 (default OFF).
 */

import { createIpProtectionStore } from '../security/ip-protection/audit-store-helper.js';

function isAdminUser(req) {
  const role = String(req.user?.role || req.session?.role || '').toLowerCase();
  return Boolean(req.user?.isAdmin || role === 'admin' || role === 'owner' || role === 'superadmin');
}

function isFlagOn(envMap, key) {
  const raw = envMap?.[key];
  return raw === '1' || raw === 'true' || raw === true;
}

export function registerIpProtectionAdminRoutes(app, options = {}) {
  const env = options.env || process.env;
  if (!isFlagOn(env, 'IP_PROTECTION_ADMIN_API')) {
    return { mounted: false };
  }

  const store = options.store || (options.db ? createIpProtectionStore(options.db) : null);

  function requireAdmin(req, res, next) {
    if (!req.user && !req.session?.userId) {
      return res.status(401).json({ error: 'Authentication required', code: 'AUTH_REQUIRED' });
    }
    if (!isAdminUser(req)) {
      return res.status(403).json({ error: 'Admin access required', code: 'ADMIN_REQUIRED' });
    }
    if (typeof res.setHeader === 'function') {
      res.setHeader('Cache-Control', 'no-store');
    }
    return next();
  }

  app.get('/api/admin/ip-protection/health', requireAdmin, (_req, res) => {
    return res.status(200).json({
      ok: true,
      flags: {
        guard: isFlagOn(env, 'IP_PROTECTION_GUARD'),
        canaryTraps: isFlagOn(env, 'IP_PROTECTION_CANARY_TRAPS'),
        authAssetGate: isFlagOn(env, 'IP_PROTECTION_AUTH_ASSET_GATE'),
        apiAntiScrape: isFlagOn(env, 'IP_PROTECTION_API_ANTI_SCRAPE'),
        uiDeterrence: isFlagOn(env, 'IP_PROTECTION_UI_DETERRENCE'),
        adminApi: true,
      },
    });
  });

  app.get('/api/admin/ip-protection/events', requireAdmin, async (req, res) => {
    if (!store) {
      return res.status(503).json({ error: 'IP protection store not configured', code: 'STORE_UNAVAILABLE' });
    }
    const workspaceId = Number(req.workspaceId || req.user?.workspaceId || 0);
    const projectId = Number(req.projectId || req.user?.projectId || 0);
    if (!workspaceId) {
      return res.status(400).json({ error: 'Missing workspace scope', code: 'MISSING_WORKSPACE' });
    }
    const limit = Math.min(Math.max(Number(req.query?.limit || 50), 1), 100);
    try {
      const events = await store.listRecentIpEvents({ workspaceId, projectId, limit });
      return res.status(200).json({ workspaceId, projectId, count: events.length, events });
    } catch {
      return res.status(500).json({ error: 'Failed to load events', code: 'INTERNAL_ERROR' });
    }
  });

  app.post('/api/admin/ip-protection/watermark/resolve', requireAdmin, async (req, res) => {
    if (!store) {
      return res.status(503).json({ error: 'IP protection store not configured', code: 'STORE_UNAVAILABLE' });
    }
    const workspaceId = Number(req.workspaceId || req.user?.workspaceId || 0);
    const projectId = Number(req.projectId || req.user?.projectId || 0);
    const token = String(req.body?.watermarkToken || '').trim();
    if (!workspaceId || !token) {
      return res.status(400).json({ error: 'workspaceId and watermarkToken are required', code: 'BAD_REQUEST' });
    }
    try {
      const match = await store.resolveWatermark({ workspaceId, projectId, watermarkToken: token });
      if (!match) {
        return res.status(404).json({ error: 'Watermark not found', code: 'NOT_FOUND' });
      }
      return res.status(200).json({ found: true, match });
    } catch {
      return res.status(500).json({ error: 'Failed to resolve watermark', code: 'INTERNAL_ERROR' });
    }
  });

  return { mounted: true };
}
