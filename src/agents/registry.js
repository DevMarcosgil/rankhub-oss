// Agent Registry — the org view over the Agent Library (W7 step 2, flag
// AGENT_LIBRARY, no migration). Presentation only: the Library packages are
// the registry's records, and this module shapes them into the org chart a
// workspace owner reads — agents grouped by lifecycle, hires grouped by
// project, and team packages rendered as org charts (boss, stages, edges).
// It invents nothing: every number here is counted from real package / hire
// rows. Budget caps arrive with Harness Wave 7 (migration 845 adds
// budget_cap_cents to packages/hires): the card passes the cap through, and
// the month-to-date bars join from the Policy Engine's role budgets via
// src/agents/org.js (getOrgRollup) — this module stays pure shaping.
// Reads go through the Library store, which is workspace-scoped: a registry
// read for workspace A physically cannot return workspace B's packages.

import { LIFECYCLE_STATES } from './library.js';

function packageCard(pkg, hires) {
  const own = hires.filter((h) => h.package_id === pkg.id);
  return {
    id: pkg.id,
    name: pkg.name,
    slug: pkg.slug,
    kind: pkg.kind,
    role: pkg.role || '',
    job: pkg.brief?.job || '',
    status: pkg.status,
    version_num: pkg.version_num,
    tool_count: (pkg.tool_allowlist || []).length,
    flow_count: (pkg.flow_bindings || []).length,
    sop_count: (pkg.sop_bindings || []).length,
    credential_mode: pkg.credential_scope?.mode || 'none',
    budget_cap_cents: pkg.budget_cap_cents ?? null,
    hire_count: own.filter((h) => h.status !== 'retired').length,
    hire_projects: [...new Set(own.filter((h) => h.status !== 'retired').map((h) => h.project_id))],
  };
}

function memberRef(byId, packageId) {
  const pkg = byId.get(Number(packageId));
  if (!pkg) return { package_id: Number(packageId), name: null, role: '', status: null, missing: true };
  return { package_id: pkg.id, name: pkg.name, role: pkg.role || '', status: pkg.status, missing: false };
}

function teamChart(teamPkg, byId) {
  const team = teamPkg.team || { boss_package_id: 0, members: [] };
  const bossId = Number(team.boss_package_id) || 0;
  const stagesMap = new Map();
  const edgeKeys = new Set();
  const edges = [];
  const addEdge = (fromId, toId) => {
    const key = `${fromId}->${toId}`;
    if (edgeKeys.has(key) || Number(fromId) === Number(toId)) return;
    edgeKeys.add(key);
    const from = memberRef(byId, fromId);
    const to = memberRef(byId, toId);
    edges.push({ from_id: Number(fromId), from_name: from.name, to_id: Number(toId), to_name: to.name });
  };
  for (const m of team.members || []) {
    const node = {
      ...memberRef(byId, m.package_id),
      is_boss: Number(m.package_id) === bossId,
      stage: m.stage,
      sends_to: (m.sends_to || []).map((id) => memberRef(byId, id)),
      receives_from: (m.receives_from || []).map((id) => memberRef(byId, id)),
    };
    if (!stagesMap.has(m.stage)) stagesMap.set(m.stage, []);
    stagesMap.get(m.stage).push(node);
    for (const to of m.sends_to || []) addEdge(m.package_id, to);
    for (const from of m.receives_from || []) addEdge(from, m.package_id);
  }
  return {
    package_id: teamPkg.id,
    name: teamPkg.name,
    role: teamPkg.role || '',
    status: teamPkg.status,
    boss: bossId ? memberRef(byId, bossId) : null,
    stages: [...stagesMap.entries()].sort((a, b) => a[0] - b[0]).map(([stage, members]) => ({ stage, members })),
    edges,
  };
}

// Pure shaping: packages = this workspace's package rows (any order),
// projectHires = [{ project_id, project_name, hires: [hire rows] }].
export function buildOrgView(packages = [], projectHires = []) {
  const byId = new Map(packages.map((p) => [Number(p.id), p]));
  const allHires = projectHires.flatMap((ph) => (ph.hires || []).map((h) => ({ ...h, project_id: h.project_id ?? ph.project_id })));

  const byLifecycle = {};
  for (const s of LIFECYCLE_STATES) byLifecycle[s] = [];
  for (const pkg of packages) {
    const bucket = byLifecycle[pkg.status] || (byLifecycle[pkg.status] = []);
    bucket.push(packageCard(pkg, allHires));
  }

  const byProject = projectHires.map((ph) => ({
    project_id: ph.project_id,
    project_name: ph.project_name || '',
    hires: (ph.hires || []).map((h) => ({
      hire_id: h.id,
      package_id: h.package_id,
      package_name: byId.get(Number(h.package_id))?.name ?? null,
      package_version: h.package_version,
      status: h.status,
      is_team: Boolean(h.manifest),
    })),
  })).filter((p) => p.hires.length);

  const teams = packages.filter((p) => p.kind === 'team').map((p) => teamChart(p, byId));

  return {
    byLifecycle,
    byProject,
    teams,
    totals: {
      packages: packages.length,
      agents: packages.filter((p) => p.kind !== 'team').length,
      teams: teams.length,
      hires: allHires.filter((h) => h.status !== 'retired').length,
      armed_packages: packages.filter((p) => p.status === 'armed').length,
    },
  };
}

// Store-backed read. The store is workspace-scoped (every backend query
// filters on workspace_id), so the org view inherits the Library's tenant
// isolation exactly — nothing here widens a read beyond `scope`.
export async function getOrgView(store, scope, projects = []) {
  const packages = await store.listPackages(scope, { includeRetired: true });
  const list = projects.length ? projects : [{ id: scope.projectId, name: scope.projectName || '' }];
  const projectHires = [];
  for (const pr of list) {
    if (!pr?.id) continue;
    const hires = await store.listHires({ workspaceId: scope.workspaceId, projectId: pr.id, userId: scope.userId ?? null });
    projectHires.push({ project_id: pr.id, project_name: pr.name || '', hires });
  }
  return buildOrgView(packages, projectHires);
}
