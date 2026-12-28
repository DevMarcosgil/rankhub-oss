/**
 * Public business profile pages: GET /pros/<project-domain>/ (src/profiles.js, migration 813).
 * Public (src/security.js PUBLIC prefix rule) so search engines, AI answer engines and customers can
 * read a business's citable facts without a session. A profile answers only when the owner has
 * enabled it (project_profiles.public_enabled); everything else is the same plain 404, so a disabled
 * profile is indistinguishable from a business that was never here.
 */
import { findPublicProfile, renderPublicProfilePage } from '../profiles.js';
import { resolvePublicAgentDiscovery } from '../seo/field-seo-2029.js';

const NOT_FOUND = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>Profile not found</title></head>
<body style="font-family:system-ui,sans-serif;max-width:640px;margin:64px auto;padding:0 20px;color:#1e2a32;">
<h1>Profile not found</h1><p>No public business profile is published at this address.</p>
</body></html>`;

export default function prosPublicRoutes(app) {
  const handler = async (req, reply) => {
    const profile = await findPublicProfile(req.params.domain);
    if (!profile) return reply.code(404).type('text/html; charset=utf-8').send(NOT_FOUND);
    // The www. and slash-less spellings serve the same page; the <link rel="canonical"> in the
    // rendered head names the one true URL (bare domain, trailing slash).
    return reply
      .header('Cache-Control', 'public, max-age=300')
      .type('text/html; charset=utf-8')
      .send(renderPublicProfilePage(profile));
  };
  app.get('/pros/:domain', handler);
  app.get('/pros/:domain/', handler);

  app.get('/pros/:domain/llms.txt', async (req, reply) => {
    const res = await resolvePublicAgentDiscovery(req.params.domain);
    if (!res) return reply.code(404).type('text/plain; charset=utf-8').send('Not found\n');
    return reply
      .header('Cache-Control', 'public, max-age=300')
      .type('text/plain; charset=utf-8')
      .send(res.llmsTxt);
  });

  app.get('/pros/:domain/agent.json', async (req, reply) => {
    const res = await resolvePublicAgentDiscovery(req.params.domain);
    if (!res) return reply.code(404).send({ error: 'not_found' });
    return reply
      .header('Cache-Control', 'public, max-age=300')
      .type('application/json; charset=utf-8')
      .send(res.agentCard);
  });

  app.get('/pros/:domain/proof.json', async (req, reply) => {
    const res = await resolvePublicAgentDiscovery(req.params.domain);
    if (!res) return reply.code(404).send({ error: 'not_found' });
    return reply
      .header('Cache-Control', 'public, max-age=300')
      .type('application/json; charset=utf-8')
      .send(res.proofFeed);
  });

  app.get('/pros/:domain/evidence.jsonld', async (req, reply) => {
    const res = await resolvePublicAgentDiscovery(req.params.domain);
    if (!res) return reply.code(404).send({ error: 'not_found' });
    return reply
      .header('Cache-Control', 'public, max-age=300')
      .type('application/ld+json; charset=utf-8')
      .send(res.combinedJsonLd);
  });
}
