// src/routes/address-suggest.js — GET /address/suggest?q=  (signed in) -> { enabled, suggestions: [{ label, address, city, state, postal, lat, lng }] }.
// Feeds public/address-autocomplete.js on the new-job dialog and the contact address. One geocoder call per lookup, through
// suggestAddresses (src/field/jobs-org.js): the same provider, queue and cache as the measure page's address box. Any signed-in
// member may look an address up (read access, like the measure box); 60 lookups a minute per person. A lookup that fails answers
// 200 with no suggestions, so the box stays a plain text box.
import { consumeRateLimit } from '../security.js';
import { suggestAddresses, geocodeEnabled } from '../field/jobs-org.js';
import { cleanQuery, queryOk } from '../field/address-suggest.js';

export const addressDeps = { suggest: (text) => suggestAddresses(text), enabled: () => geocodeEnabled() };

// Shared with the public estimator route (src/routes/estimator.js): the one place a request becomes an answer.
export async function answerSuggest(text) {
  if (!addressDeps.enabled()) return { enabled: false, suggestions: [] };
  if (!queryOk(text)) return { enabled: true, suggestions: [] };
  try { return { enabled: true, suggestions: await addressDeps.suggest(cleanQuery(text)) }; } catch { return { enabled: true, suggestions: [], unavailable: true }; }
}

export default async function addressSuggestRoutes(app) {
  app.get('/address/suggest', async (req, reply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (!(await consumeRateLimit(`addr-suggest:${req.auth?.user?.id || req.ip}`, { limit: 60, seconds: 60 }))) {
      return reply.code(429).header('Retry-After', '60').send({ error: 'rate_limited', message: 'Please wait a moment before looking up more addresses.' });
    }
    return answerSuggest(req.query?.q);
  });
}
