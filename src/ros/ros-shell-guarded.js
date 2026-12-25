/**
 * RankHub ROS — Guarded Shell Layer (Piece 7, D4 Pattern)
 * Base: live main 45a35687996f670eb4c8755bda123aa15a828bd2
 *
 * Replaces the rejected unguarded registerRosShellHooks in ros-universal-schema.js.
 *
 * Hard safety invariants:
 * 1. Flag OFF (enabled !== true): mounts 0 hooks; Classic is byte-for-byte untouched.
 * 2. Flag ON:
 *    a) Redirects follow the D4 pattern in src/app.js: a 301 fires ONLY when NO live
 *       tool owns the path. Explicitly protected live Classic paths (including
 *       /field/job and /settings, plus any path in liveToolPaths or isLivePath(path))
 *       NEVER redirect.
 *    b) ROS shell locals (uiShell, rosSchema, rosBrandKey, rosBack, rosCanonicalTitle)
 *       are injected ONLY on ROS routes (/ros/* and /library/*) and NEVER on Classic
 *       routes (/field/*, /crm/*, /books/*, /pm/*, /settings/*, /seo/*, /local/*, etc.),
 *       and NEVER when ?mode=classic or cookie rh_ui_mode=classic is active.
 *
 * The application opts into locals only. Its D4 preHandler owns all redirects.
 */

import { buildRosPageSchema, sanitizeContractorCopy } from './ros-universal-schema.js';

/**
 * Live Classic routes that MUST NEVER be redirected even if a caller omits them
 * from liveToolPaths. /field/job and /settings were the exact regressions in the
 * rejected unguarded map.
 */
export const PROTECTED_CLASSIC_PATHS = Object.freeze(new Set([
  '/field/job',
  '/field/board',
  '/field/approvals',
  '/field/proposals',
  '/field/estimates',
  '/field/calendar',
  '/field/dispatch',
  '/field/photos',
  '/field/receivables',
  '/field/payments',
  '/settings',
  '/crm/dashboard',
  '/crm/contacts',
  '/crm/opportunities',
  '/crm/conversations',
  '/crm/payments',
  '/pm/approvals',
  '/pm/properties',
  '/books/home',
]));

/**
 * Truly retired / singular dead alias paths that have NO live Classic tool.
 * Every target is a canonical live route.
 */
export const GUARDED_RETIRED_REDIRECTS = Object.freeze({
  '/field/owner-approvals': '/ros/approvals',
  '/pm/property': '/pm/properties',
  '/pm/unit': '/pm/units',
  '/pm/lease': '/pm/leases',
  '/field/photo': '/field/photos',
});

const normalizePath = (rawUrl) => {
  const path = String(rawUrl || '').split('?')[0].replace(/\/+$/, '');
  return path || '/';
};

/**
 * True ONLY for native ROS shell routes (/ros, /ros/*, /library, /library/*).
 * Never matches Classic routes (/field/*, /crm/*, /books/*, /settings/*, etc.).
 */
export function isRosShellRoute(rawUrl) {
  const p = normalizePath(rawUrl);
  return p === '/ros' || p.startsWith('/ros/') || p === '/library' || p.startsWith('/library/');
}

/**
 * Guarded redirect resolver (D4 pattern):
 * Returns a redirect target ONLY if:
 *   1. pathname is in GUARDED_RETIRED_REDIRECTS
 *   2. pathname is NOT in PROTECTED_CLASSIC_PATHS
 *   3. pathname is NOT owned by a live tool (liveToolPaths / isLivePath)
 */
export function resolveGuardedRedirect(rawUrl, { liveToolPaths = null, isLivePath = null } = {}) {
  const clean = normalizePath(rawUrl);
  if (PROTECTED_CLASSIC_PATHS.has(clean)) return null;
  if (clean.startsWith('/settings/')) return null;
  if (liveToolPaths instanceof Set && liveToolPaths.has(clean)) return null;
  if (Array.isArray(liveToolPaths) && liveToolPaths.includes(clean)) return null;
  if (typeof isLivePath === 'function' && isLivePath(clean)) return null;
  return Object.prototype.hasOwnProperty.call(GUARDED_RETIRED_REDIRECTS, clean)
    ? GUARDED_RETIRED_REDIRECTS[clean]
    : null;
}

/**
 * Registers the guarded ROS shell hooks on a Fastify instance.
 * Strictly Ship Dark: enabled !== true mounts 0 hooks.
 */
export function registerGuardedRosShellHooks(
  app,
  {
    enabled = false,
    redirects = true,
    shouldRender = () => true,
    liveToolPaths = null,
    isLivePath = null,
    resolveProject = (req) => req.activeProject || null,
  } = {}
) {
  if (!enabled) return { mounted: false, hooks: [] };

  if (redirects) app.addHook('onRequest', async (req, reply) => {
    if (req.method !== 'GET') return;
    const rawUrl = String(req.url || '');
    const target = resolveGuardedRedirect(rawUrl, { liveToolPaths, isLivePath });
    if (target) {
      const qsIndex = rawUrl.indexOf('?');
      const qs = qsIndex >= 0 ? rawUrl.slice(qsIndex) : '';
      return reply.redirect(`${target}${qs}`, 301);
    }
  });

  app.addHook('preHandler', async (req, reply) => {
    const rawUrl = String(req.url || '');
    if (!isRosShellRoute(rawUrl)) return;
    const forceClassic = req.query?.mode === 'classic' || req.cookies?.rh_ui_mode === 'classic';
    if (forceClassic || !await shouldRender(req)) return;

    const pathname = normalizePath(rawUrl);
    const project = resolveProject(req);
    const schema = buildRosPageSchema({
      pathname,
      title: reply.locals?.pageTitle || '',
      project,
    });
    reply.locals = reply.locals || {};
    reply.locals.rosGuarded = true;
    reply.locals.uiShell = 'ros';
    reply.locals.rosSchema = schema;
    reply.locals.rosBrandKey = schema.brand_key;
    reply.locals.rosBack = schema.zones.topbar.back;
    reply.locals.rosCanonicalTitle = schema.zones.header_cta.title;
    reply.locals.sanitizeContractorCopy = sanitizeContractorCopy;
  });

  return { mounted: true, hooks: redirects ? ['onRequest', 'preHandler'] : ['preHandler'] };
}

export default registerGuardedRosShellHooks;
