// First-run provisioning. Idempotent: creates the owner workspace (plan `internal`),
// the owner user from OWNER_EMAIL / OWNER_PASSWORD, the two seed projects, and queues
// the starter-keyword job (DataForSEO keywords_for_site, cached) for each project.
import { config } from './config.js';
import { q, one } from './db.js';
import { createWorkspaceWithOwner, findUserByEmail, verifyPassword, hashPassword } from './auth.js';
import { enqueue, registerJob } from './jobs.js';
import { call, items } from './data/dataforseo.js';
import { syncDiscoveries } from './discoveries.js';
import { filterStarterKeywords } from './engines/keywords.js';
import { LOCATIONS } from './data/locations.js';

function parseSeedProjects(raw) {
  if (!raw || !String(raw).trim()) return [];
  const parsed = JSON.parse(String(raw));
  return Array.isArray(parsed) ? parsed : [];
}

export const SEED_PROJECTS = parseSeedProjects(process.env.RANKHUB_SEED_PROJECTS_JSON);

export async function bootstrap(log = () => {}) {
  const out = { ownerCreated: false, projectsCreated: 0, jobsQueued: 0 };
  // Discoveries mirror (docs/DISCOVERIES.md -> discoveries table). Never blocks boot.
  try { out.discoveries = await syncDiscoveries(); } catch (e) { out.discoveries = { error: e.message }; log('warn', `bootstrap: discoveries sync failed: ${e.message}`); }
  if (!config.owner.email || !config.owner.password) return { ...out, skipped: 'OWNER_EMAIL / OWNER_PASSWORD not set' };

  let owner = await findUserByEmail(config.owner.email);
  if (!owner) {
    const workspaceName = process.env.OWNER_WORKSPACE_NAME || 'Owner Workspace';
    const ownerName = process.env.OWNER_NAME || 'Workspace Owner';
    const { userId } = await createWorkspaceWithOwner({ workspaceName, email: config.owner.email, password: config.owner.password, name: ownerName, plan: 'internal' });
    owner = await one('SELECT * FROM users WHERE id = ?', [userId]);
    out.ownerCreated = true;
    log('info', 'bootstrap: owner user created');
  } else if (owner.role !== 'owner') {
    throw new Error('OWNER_EMAIL belongs to a non-owner account; review the workspace before provisioning.');
  } else if (!verifyPassword(config.owner.password, owner.password_hash)) {
    // OWNER_PASSWORD changed in the environment -> keep the owner's login in sync (owner row only).
    await q('UPDATE users SET password_hash = ?, session_version = session_version + 1 WHERE id = ? AND role = "owner"', [hashPassword(config.owner.password), owner.id]);
    await q('UPDATE account_tokens SET consumed_at = NOW() WHERE user_id = ? AND consumed_at IS NULL', [owner.id]);
    log('info', 'bootstrap: owner password synced from OWNER_PASSWORD');
  }
  await q('UPDATE users SET email_verified_at = COALESCE(email_verified_at, NOW()) WHERE id = ? AND role = "owner"', [owner.id]);
  await q('UPDATE workspaces SET plan = "internal" WHERE id = ?', [owner.workspace_id]);

  for (const p of SEED_PROJECTS) {
    const existing = await one('SELECT id FROM projects WHERE workspace_id = ? AND domain = ?', [owner.workspace_id, p.domain]);
    let projectId = existing?.id;
    if (!projectId) {
      const r = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, ?, ?, ?, ?)', [owner.workspace_id, p.name, p.domain, p.location_code, p.location_name]);
      projectId = r.insertId;
      out.projectsCreated++;
    }
    const kwCount = await one('SELECT COUNT(*) AS n FROM keywords WHERE project_id = ?', [projectId]);
    if (Number(kwCount.n) === 0) {
      await enqueue('seed_keywords', { key: `seed:${projectId}`, projectId, domain: p.domain, locationCode: p.location_code }, { workspaceId: owner.workspace_id, dedupe: true });
      out.jobsQueued++;
    }
  }
  return out;
}

// 15 starter keywords per project from Labs keywords_for_site (one call, cached 30 days).
// BUG-031: asks for 50 and keeps the first 15 that pass filterStarterKeywords (no rival brand or retail terms; a
// city term goes on that city's location or is dropped when the city is outside the service area).
export async function runSeedKeywords(job, { callFn = call } = {}) {
  const { projectId, domain } = job.payload;
  const project = await one('SELECT * FROM projects WHERE id = ?', [projectId]);
  if (!project) return { done: true, result: { skipped: 'project gone' } };
  const res = await callFn('dataforseo_labs/google/keywords_for_site/live', {
    target: domain,
    location_code: 2840, // Labs keyword database is national; city codes are not supported by keywords_for_site
    language_code: 'en',
    include_serp_info: false,
    limit: 50,
    order_by: ['relevance,desc', 'keyword_info.search_volume,desc'],
    filters: ['keyword_info.search_volume', '>', 0],
  }, { workspaceId: job.workspace_id, ttlDays: 30 });
  const { kept, dropped } = filterStarterKeywords(items(res), project, { limit: 15, cityLocations: LOCATIONS.filter((l) => l.type === 'City') });
  let inserted = 0;
  for (const { keyword, location_code, row: it } of kept) {
    const r = await q('INSERT IGNORE INTO keywords (project_id, keyword, location_code, device, tags, volume, cpc, difficulty) VALUES (?, ?, ?, "desktop", "starter", ?, ?, ?)', [projectId, keyword, location_code, it.keyword_info?.search_volume ?? null, it.keyword_info?.cpc ?? null, it.keyword_properties?.keyword_difficulty ?? null]);
    inserted += r.affectedRows ? 1 : 0;
  }
  return { done: true, result: { inserted, dropped: dropped.length, cost: res.cost, cached: res.cached, noResults: !!res.noResults } };
}
registerJob('seed_keywords', (job) => runSeedKeywords(job));
