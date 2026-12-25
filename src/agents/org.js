// Agent Org — Harness Wave 7 (flag HARNESS_ORG, default off; migration 845).
// The harness wiring over the Agent Library / Registry (migration 830, the
// Dec 15 org view in src/agents/registry.js):
//   - hirePreview: the one-screen hire confirmation — package + role + budget
//     cap + gates, exactly the fields the hire will snapshot, shown BEFORE the
//     owner commits. A hire is a Tier 3 owner act (Wave 3 classification of
//     agents/* writes); the preview is what the owner approves, and nothing in
//     it can be supplied or overridden by a model or a relayed approval.
//   - getRoleRollup: the per-role rollup surface — month cost vs cap (the
//     Wave 3 roleBudgetStates join, now data-backed by the package caps from
//     migration 845), last activity, and the VERIFIED / NOT_CHECKED posture
//     counted from the Wave 2 work log's verified_json.
//   - getHeartbeatView: presentation ONLY over the Flows dispatcher + the
//     durable jobs scheduler — one status line per worker, queue, recent flow
//     run and delegated run. It reads existing state and invents nothing:
//     no new runtime, no orchestrator, no always-on mode (explicit
//     do-not-build in the W7 brief).
// Every read is workspace-scoped; the heartbeat's flow/delegate lines join on
// the workspace's own projects, so another tenant's runs cannot appear.

import { config } from '../config.js';
import { q } from '../db.js';
import { roleBudgetState, roleBudgetStates } from '../harness/policy.js';
import { parseKeyScopes } from '../api/keys.js';
import { monthStartUtc } from '../plans.js';
import { jobStats, runtimeStatus } from '../jobs.js';
import { getOrgView } from './registry.js';

export function orgEnabled() {
  return Boolean(config.harness?.org);
}

// ---------------------------------------------------------------------------
// Hire preview — pure shaping over a package row. The gates list is written
// for the owner, in the order they bite: what can never happen without them,
// what the agent may do alone, and what stops it.
// ---------------------------------------------------------------------------
export function hirePreview(pkg) {
  if (!pkg) return null;
  const cred = pkg.credential_scope || {};
  const policy = pkg.approval_policy || {};
  const gates = [];
  if (cred.mode === 'review_only') {
    gates.push('Review-only: this agent holds zero acting scopes — it can read and draft, and dispatch refuses its writes.');
  } else if (cred.mode === 'scoped') {
    gates.push(`Scoped credentials: acts only inside ${(cred.scopes || []).length} granted scope(s).`);
  } else {
    gates.push('No credentials: this agent holds no credential scope at all.');
  }
  const reserved = policy.reserved_always || [];
  if (reserved.length) gates.push(`Always escalates to the owner: ${reserved.join(', ')} — a relayed or quoted approval never counts.`);
  if ((pkg.kill_criteria || []).length) gates.push(`Kill criteria on file: ${pkg.kill_criteria.length} — the run stops when one matches.`);
  gates.push(pkg.budget_cap_cents == null
    ? 'No budget cap on the package: only a policy-record cap (if set) bounds this role\'s monthly spend.'
    : `Budget cap: $${(Number(pkg.budget_cap_cents) / 100).toFixed(2)}/month — the Policy Engine warns at 80% and pauses the role at 100%.`);
  return {
    package_id: pkg.id,
    name: pkg.name,
    slug: pkg.slug,
    kind: pkg.kind,
    role: pkg.role || '',
    status: pkg.status,
    version_num: pkg.version_num,
    budget_cap_cents: pkg.budget_cap_cents ?? null,
    tool_allowlist: pkg.tool_allowlist || [],
    approval_policy: policy,
    credential_scope: cred,
    kill_criteria: pkg.kill_criteria || [],
    flow_bindings: pkg.flow_bindings || [],
    sop_bindings: pkg.sop_bindings || [],
    gates,
  };
}

// ---------------------------------------------------------------------------
// Per-role rollup. Posture counts come straight from harness_work_log's
// verified_json: an entry counts as verified when its verified list is
// non-empty, and as not-checked when its not_checked list is non-empty (the
// Wave 2 write path rejects entries with no not-checked list at all, so a
// silent pass is not representable).
// ---------------------------------------------------------------------------
export async function rolePosture(workspaceId, monthStart = monthStartUtc()) {
  const rows = await q(
    `SELECT role_id,
       SUM(CASE WHEN JSON_LENGTH(COALESCE(JSON_EXTRACT(verified_json, '$.verified'), JSON_ARRAY())) > 0 THEN 1 ELSE 0 END) AS verified_entries,
       SUM(CASE WHEN JSON_LENGTH(COALESCE(JSON_EXTRACT(verified_json, '$.not_checked'), JSON_ARRAY())) > 0 THEN 1 ELSE 0 END) AS not_checked_entries
     FROM harness_work_log
     WHERE workspace_id = ? AND created_at >= ?
     GROUP BY role_id`,
    [Number(workspaceId), monthStart]).catch(() => []);
  const out = new Map();
  for (const r of rows) {
    out.set(r.role_id ?? null, {
      verified_entries: Number(r.verified_entries || 0),
      not_checked_entries: Number(r.not_checked_entries || 0),
    });
  }
  return out;
}

export async function getRoleRollup(workspaceId) {
  const { states, unroled } = await roleBudgetStates(workspaceId);
  const posture = await rolePosture(workspaceId);
  const roles = states.map((s) => ({
    ...s,
    posture: posture.get(s.role_id) || { verified_entries: 0, not_checked_entries: 0 },
  }));
  return {
    roles,
    unroled: unroled ? {
      role_id: null,
      role_label: 'no role',
      month_cost_usd: Number(unroled.cost_usd || 0),
      entries: Number(unroled.entries || 0),
      last_activity: unroled.last_activity || null,
      posture: posture.get(null) || { verified_entries: 0, not_checked_entries: 0 },
    } : null,
  };
}

// The org view (registry shaping) enriched with the rollup: budget states the
// views render as month-to-date bars against each role's cap.
export async function getOrgRollup(workspaceId, store, scope, projects = []) {
  const org = await getOrgView(store, scope, projects);
  const rollup = await getRoleRollup(workspaceId);
  org.budgets = rollup.roles;
  org.unroled = rollup.unroled;
  return org;
}

// ---------------------------------------------------------------------------
// Heartbeat view — presentation only. Sources: runtime heartbeats + the
// durable jobs queue (src/jobs.js), recent va_flow_executions for this
// workspace's projects, and Wave 5 delegated runs. One line per item; when a
// source has nothing, its line says so instead of disappearing or inventing.
// ---------------------------------------------------------------------------
export async function getHeartbeatView(workspaceId) {
  const ws = Number(workspaceId);
  const lines = [];
  const [status, stats] = await Promise.all([
    runtimeStatus().catch(() => null),
    jobStats().catch(() => null),
  ]);
  if (status) {
    lines.push({
      kind: 'worker', label: 'Worker runtime',
      status: status.healthy ? 'alive' : (Number(status.workers || 0) > 0 ? 'stale' : 'no heartbeat recorded'),
      at: null,
      detail: status.heartbeatAgeSeconds == null ? null : `heartbeat ${status.heartbeatAgeSeconds}s ago · scheduler ${status.schedulerAgeSeconds ?? '—'}s ago`,
    });
  } else {
    lines.push({ kind: 'worker', label: 'Worker runtime', status: 'no heartbeat recorded', at: null, detail: null });
  }
  if (stats) {
    lines.push({
      kind: 'queue', label: 'Job queue',
      status: `${stats.queued || 0} queued · ${stats.running || 0} running · ${stats.failed || 0} failed`,
      at: null,
      detail: status?.overdueSeconds ? `${status.overdueSeconds}s overdue` : null,
    });
  }
  const flows = await q(
    `SELECT e.id, e.status, e.trigger_source, e.created_at, w.name AS workflow_name
     FROM va_flow_executions e
     LEFT JOIN va_flow_workflows w ON w.id = e.workflow_id
     WHERE e.workspace_id = ?
     ORDER BY e.id DESC LIMIT 10`, [ws]).catch(() => []);
  for (const f of flows) {
    lines.push({
      kind: 'flow', label: f.workflow_name || `Flow #${f.id}`,
      status: f.status, at: f.created_at,
      detail: f.trigger_source ? `via ${f.trigger_source}` : null,
    });
  }
  const delegated = await q(
    `SELECT id, title, status, created_at FROM harness_delegated_runs
     WHERE workspace_id = ? ORDER BY id DESC LIMIT 5`, [ws]).catch(() => []);
  for (const d of delegated) {
    lines.push({
      kind: 'delegate', label: d.title || `Delegated run #${d.id}`,
      status: d.status, at: d.created_at, detail: null,
    });
  }
  return { lines, generated_at: new Date().toISOString() };
}

function parseJsonSafe(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
}

export async function getAgentDetail(workspaceId, store, scope, packageId, projects = []) {
  const ws = Number(workspaceId);
  if (!ws || !store) return null;
  const pkg = await store.getPackage({ ...scope, workspaceId: ws }, packageId);
  if (!pkg) return null;

  const hire_preview = hirePreview(pkg);
  const projMap = new Map();
  for (const p of Array.isArray(projects) ? projects : []) {
    if (p?.id) projMap.set(Number(p.id), p.name || `Project #${p.id}`);
  }
  if (scope?.projectId && !projMap.has(Number(scope.projectId))) {
    projMap.set(Number(scope.projectId), scope.projectName || `Project #${scope.projectId}`);
  }

  const hires = [];
  for (const [pid, pname] of projMap.entries()) {
    const ph = await store.listHires({ workspaceId: ws, projectId: pid });
    for (const h of ph) {
      if (Number(h.package_id) !== Number(pkg.id)) continue;
      const flows = await store.listHireFlows({ workspaceId: ws, projectId: pid }, h.id);
      hires.push({ ...h, project_name: pname, flows });
    }
  }

  const allPkgs = await store.listPackages({ workspaceId: ws }, { includeRetired: true });
  const pkgById = new Map(allPkgs.map((p) => [Number(p.id), p]));
  let team_topology = null;
  if (pkg.kind === 'team' && pkg.team) {
    const bossPkg = pkgById.get(Number(pkg.team.boss_package_id));
    team_topology = {
      kind: 'team',
      boss_package_id: Number(pkg.team.boss_package_id),
      boss_name: bossPkg?.name || null,
      members: (pkg.team.members || []).map((m) => {
        const mp = pkgById.get(Number(m.package_id));
        return {
          ...m,
          name: mp?.name || null,
          role: mp?.role || '',
          status: mp?.status || 'missing',
          is_boss: Number(m.package_id) === Number(pkg.team.boss_package_id),
        };
      }),
    };
  } else {
    const memberOf = allPkgs
      .filter((p) => p.kind === 'team' && Array.isArray(p.team?.members) && p.team.members.some((m) => Number(m.package_id) === Number(pkg.id)))
      .map((p) => ({
        team_package_id: p.id,
        team_name: p.name,
        is_boss: Number(p.team?.boss_package_id) === Number(pkg.id),
      }));
    team_topology = { kind: 'agent', member_of_teams: memberOf };
  }

  const bound_sops = [];
  const bound_flows = [];
  let budget = null;
  const role_keys = [];
  const recent_activity = [];

  if (!store.isInMemory) {
    const activePid = Number(scope?.projectId || 0);
    for (const b of pkg.sop_bindings || []) {
      const rows = await q(
        `SELECT id, project_id, slug, title, description, version, status, load_count, last_used_at
           FROM brain_documents
          WHERE workspace_id = ? AND collection = 'procedures' AND (slug = ? OR CAST(id AS CHAR) = ?)
          ORDER BY (project_id = ?) DESC, version DESC LIMIT 1`,
        [ws, String(b.ref), String(b.ref), activePid],
      ).catch(() => []);
      const doc = rows[0] || null;
      bound_sops.push({
        ref: b.ref,
        reason: b.reason || '',
        resolved: Boolean(doc),
        document_id: doc ? Number(doc.id) : null,
        project_id: doc ? Number(doc.project_id) : null,
        slug: doc?.slug || String(b.ref),
        title: doc?.title || String(b.ref),
        description: doc?.description || '',
        version: doc ? Number(doc.version) : null,
        status: doc?.status || 'missing',
        load_count: doc ? Number(doc.load_count || 0) : 0,
        last_used_at: doc?.last_used_at || null,
      });
    }

    for (const b of pkg.flow_bindings || []) {
      const rows = await q(
        `SELECT id, project_id, name, slug, trigger_kind, status, version_num
           FROM va_flow_workflows
          WHERE workspace_id = ? AND id = ? LIMIT 1`,
        [ws, Number(b.flow_id)],
      ).catch(() => []);
      const wf = rows[0] || null;
      bound_flows.push({
        flow_id: Number(b.flow_id),
        project_id: Number(b.project_id),
        label: b.label || '',
        resolved: Boolean(wf),
        name: wf?.name || b.label || `Flow #${b.flow_id}`,
        slug: wf?.slug || null,
        trigger_kind: wf?.trigger_kind || null,
        status: wf?.status || 'missing',
        version_num: wf ? Number(wf.version_num || 1) : null,
      });
    }

    if (orgEnabled() || config.harness?.policy) {
      const bState = await roleBudgetState(ws, pkg.slug).catch(() => null);
      const postureMap = await rolePosture(ws).catch(() => new Map());
      if (bState) {
        budget = {
          ...bState,
          posture: postureMap.get(pkg.slug) || { verified_entries: 0, not_checked_entries: 0 },
        };
      }
    }

    const keyRows = await q(
      `SELECT id, name, prefix, scopes, max_spend_usd_month, last_used_at, expires_at, created_at
         FROM api_keys
        WHERE workspace_id = ? AND revoked_at IS NULL
        ORDER BY id DESC`,
      [ws],
    ).catch(() => []);
    for (const kr of keyRows) {
      const parsed = parseKeyScopes(kr.scopes);
      if (parsed.role !== pkg.slug) continue;
      role_keys.push({
        id: Number(kr.id),
        name: kr.name,
        prefix: kr.prefix,
        label: parsed.label || null,
        profile: parsed.profile || null,
        capabilities: parsed.capabilities,
        toolkits: parsed.toolkits,
        tools: parsed.tools,
        seat_user_id: parsed.seat,
        max_spend_usd_month: kr.max_spend_usd_month == null ? null : Number(kr.max_spend_usd_month),
        last_used_at: kr.last_used_at || null,
        expires_at: kr.expires_at || null,
      });
    }

    if (config.harness?.worklog) {
      const logRows = await q(
        `SELECT id, project_id, sequence_no, tool, state, summary, cost_usd, verified_json, created_at
           FROM harness_work_log
          WHERE workspace_id = ? AND role_id = ?
          ORDER BY sequence_no DESC LIMIT 20`,
        [ws, pkg.slug],
      ).catch(() => []);
      for (const lr of logRows) {
        const vObj = parseJsonSafe(lr.verified_json) || {};
        recent_activity.push({
          id: Number(lr.id),
          project_id: lr.project_id == null ? null : Number(lr.project_id),
          sequence_no: Number(lr.sequence_no),
          tool: lr.tool,
          state: lr.state,
          summary: lr.summary || '',
          cost_usd: Number(lr.cost_usd || 0),
          verified: Array.isArray(vObj.verified) ? vObj.verified : [],
          not_checked: Array.isArray(vObj.not_checked) ? vObj.not_checked : [],
          created_at: lr.created_at,
        });
      }
    }
  } else {
    for (const b of pkg.sop_bindings || []) {
      bound_sops.push({ ref: b.ref, reason: b.reason || '', resolved: false, slug: String(b.ref), title: String(b.ref), status: 'unchecked' });
    }
    for (const b of pkg.flow_bindings || []) {
      bound_flows.push({ flow_id: Number(b.flow_id), project_id: Number(b.project_id), label: b.label || '', resolved: false, name: b.label || `Flow #${b.flow_id}`, status: 'unchecked' });
    }
  }

  return {
    package: pkg,
    hire_preview,
    hires,
    team_topology,
    bound_sops,
    bound_flows,
    budget,
    role_keys,
    recent_activity,
  };
}
