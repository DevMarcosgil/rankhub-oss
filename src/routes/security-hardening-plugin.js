/**
 * RankHub Pre-Launch Security Hardening — Fastify Plugin (Ship Dark behind SECURITY_HARDENING_GUARD=1).
 */
import { assertActingAsAllowed } from '../security/tenant-and-acting-guard.js';
import { auditProductionReadiness } from '../security/boot-readiness-gate.js';

export default async function securityHardeningPlugin(app, opts = {}) {
  const enabled = opts.enabled ?? (String(process.env.SECURITY_HARDENING_GUARD || '0') === '1');
  if (!enabled) return;

  app.addHook('preHandler', async (req, reply) => {
    if (req.auth?.acting) {
      try {
        assertActingAsAllowed({ auth: req.auth, routePath: req.url });
      } catch (err) {
        return reply.code(err.statusCode || 403).send({ error: err.code || 'acting_as_blocked', message: err.message });
      }
    }
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    if (!reply.getHeader('x-content-type-options')) {
      reply.header('X-Content-Type-Options', 'nosniff');
    }
    if (!reply.getHeader('referrer-policy')) {
      reply.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    }
    if (!reply.getHeader('permissions-policy')) {
      reply.header('Permissions-Policy', 'camera=(self), microphone=(self), geolocation=(self), payment=()');
    }
    return payload;
  });

  app.get('/api/v1/security/readiness', async (req, reply) => {
    const auth = req.auth;
    if (!auth || !auth.user) {
      return reply.code(401).send({ error: 'unauthenticated' });
    }
    if (auth.user.role !== 'owner' || auth.acting || auth.viaApiKey) {
      return reply.code(403).send({ error: 'owner_session_required' });
    }
    return auditProductionReadiness(opts.env || process.env);
  });
}
