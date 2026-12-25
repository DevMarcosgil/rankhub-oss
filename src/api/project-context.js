// Read-only project context for agents (flag: config.seo.projectContext, default off).
// One compact object per project: domain, service areas, tracked-keyword count, watched competitors, the latest
// finished crawl's score, and which Google sources are connected for this project. Every field is something the
// caller can already read through the project, keyword, competitor, audit and connector routes at read scope.
// It holds no credential, token, connector value, site list or row from another project or workspace. The Google
// state is reduced to booleans before it leaves this module.
import { q, one } from '../db.js';
import { state as googleState } from '../integrations/google.js';

const settingsOf = (p) => {
  try { return typeof p.settings === 'string' ? JSON.parse(p.settings || '{}') || {} : p.settings || {}; } catch { return {}; }
};
const names = (list) => (Array.isArray(list) ? list : []).map((v) => String(v).slice(0, 120)).filter(Boolean).slice(0, 200);
const num = (v) => (v == null ? null : Number(v));

/** `project` is a row already checked to belong to `workspaceId` (ownProject in v1.js). */
export async function projectContext(workspaceId, project) {
  const kw = await one('SELECT COUNT(*) AS n FROM keywords WHERE project_id = ?', [project.id]);
  const competitors = await q('SELECT domain FROM competitor_watch WHERE project_id = ? ORDER BY id LIMIT 200', [project.id]);
  const crawl = await one('SELECT id, finished_at, health_score, pages_crawled FROM crawls WHERE project_id = ? AND state = "done" ORDER BY id DESC LIMIT 1', [project.id]);

  // A Google state that cannot be read is reported as not connected; nothing is guessed.
  const google = await googleState(workspaceId, project.id).catch(() => null);
  const connected = !!google?.connected;
  const searchConsole = connected && !!google?.gsc;
  const ga4 = connected && !!google?.ga4;
  const missing = [];
  if (!connected) missing.push('google');
  else {
    if (!searchConsole) missing.push('search_console');
    if (!ga4) missing.push('ga4');
  }

  const areas = settingsOf(project).service_areas || {};
  return {
    project: { id: project.id, name: project.name, domain: project.domain, location_code: project.location_code, location_name: project.location_name },
    locations: { cities: names(areas.cities), zips: names(areas.zips) },
    keywords: { tracked: Number(kw?.n || 0) },
    competitors: competitors.map((r) => ({ domain: r.domain })),
    last_audit: crawl ? { crawl_id: crawl.id, finished_at: crawl.finished_at, health_score: num(crawl.health_score), pages_crawled: Number(crawl.pages_crawled || 0) } : null,
    sources: { google: connected, search_console: searchConsole, ga4, missing },
  };
}
