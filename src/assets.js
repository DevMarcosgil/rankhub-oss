// Cache-busting for /static/ (fix-static-cachebust 2026-10-06).
// /static/ is served with a long max-age, so a phone that loaded /static/camera.js yesterday keeps running it after a
// deploy while the HTML is new (Marcos's iPhone: the Photos tab's "Add photos" did nothing because the cached
// camera.js had no handler for it). Every page therefore asks for /static/x.js?v=<version>: a new deploy is a new
// URL, which neither the browser's HTTP cache, the CDN, nor the Field service worker has seen.
// Version: the deployed commit (APP_COMMIT, 7 chars), else this process's boot time, so a deploy without the stamp
// still gets new URLs on every restart. Same value for the life of the process.
import { buildInfo } from './config.js';

export const ASSET_VERSION = buildInfo().commit || Date.now().toString(36);

// asset('/static/camera.js') -> '/static/camera.js?v=abc1234'. Anything that is not a /static/ path, or already
// carries a v= parameter, comes back unchanged.
export function asset(p) {
  const s = String(p);
  if (!s.startsWith('/static/') || /[?&]v=/.test(s)) return s;
  return s + (s.includes('?') ? '&' : '?') + 'v=' + encodeURIComponent(ASSET_VERSION);
}
