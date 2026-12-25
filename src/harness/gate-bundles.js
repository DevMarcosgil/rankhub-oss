// Phase 6.3 — Gate Bundle + Activation Loop (spec id 6, §2 steps 6–8, §8).
//
// The bundle is the gate's evidence object for one Lane-A custom-tool
// version, assembled from records that already exist — never from the
// author's say-so:
//   · validate output — validateDefinition re-run over the stored draft
//     bytes at bundle time, so a definition planted around draft-time
//     validation is caught here, in the open;
//   · fixtures — the version's recorded draft test-runs (migration 928).
//     Spec §6: ONLY these may be cited as gate-bundle test evidence, so
//     the bundle cites the run rows themselves (ids + states + inputs),
//     with an honest summary — a failed run is counted, never hidden;
//   · diff — the target version against the version now serving (or the
//     previous version when nothing serves yet): field-level, with code
//     compared by hash + size, never by dumping source into the record.
//
// Attachment is two-sided, per the spec: the bundle names the factory
// work item it answers (validated against the factory store in the
// call's project scope), and it attaches to the Tier 3 activation
// approval — automatically at queue time (policy.evaluateCall and
// custom-tools.requestActivation both call attachLatestBundleForApproval)
// or explicitly via the bundle-attach action, which validates the
// pairing. The approvals read surfaces the attached bundle so the owner
// decides with the evidence in hand.
//
// The loop closes with fileOutcome: after the approval executes and the
// version is the tool's active one, the agent smoke-invokes the tool and
// files the outcome. The filing does NOT take the filer's word — it reads
// the hash-chained work log for post-decision invocations of
// custom/<slug> on each transport (actor via = rest | mcp, server-stamped
// in Phase 6.2) and records what it finds. One transport is a partial
// outcome that names the missing one; a re-file after the missing smoke
// completes the loop. Filing never activates, decides or spends.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { canonical } from './worklog.js';
import * as CT from './custom-tools.js';
import { getApproval } from './policy.js';
import * as factoryFile from '../apps/factory-store.js';
import * as factoryDb from '../apps/factory-db-store.js';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
const fail = (code, message) => Object.assign(new Error(message), { code });

// ------------------------------------------------------------ factory items
// The work-item lookup both 6.3 (bundle attachment) and 6.4 (packets)
// validate against: the SAME backend selection the apps/factory tool
// makes (file store when FACTORY_DB_PATH is configured, else the
// server-side DB store), in the call's workspace + project scope. An
// item id from another project — or another backend's id space — simply
// does not resolve here, which is the scope working as intended.
export async function resolveFactoryItem({ workspaceId, projectId } = {}, itemId) {
  const id = Number(itemId);
  if (!Number.isInteger(id) || id <= 0) return null;
  if (factoryFile.factoryDbPath()) {
    const items = factoryFile.listItems();
    return items.find((i) => Number(i.id) === id) || null;
  }
  if (await factoryDb.factoryDbAvailable()) {
    const items = await factoryDb.listItems({ workspaceId, projectId });
    return items.find((i) => Number(i.id) === id) || null;
  }
  throw fail('factory_store_unavailable', 'The factory work-record store is not configured on this host: FACTORY_DB_PATH is unset and the server-side factory tables are unavailable.');
}

// ------------------------------------------------------------ diff
function defShape(tool, v) {
  return {
    kind: v.kind, title: v.title, description: v.description,
    declared_class: v.declared_class, timeout_ms: v.timeout_ms, tier: v.tier, content_hash: v.content_hash,
    endpoint: v.kind === 'endpoint' && v.endpoint ? {
      url: v.endpoint.url || null, method: v.endpoint.method || null,
      cost_usd: v.endpoint.cost_usd ?? 0, auth_ref: v.endpoint.auth?.secret_ref || null,
    } : null,
    code: v.kind === 'code' && v.code ? {
      source_hash: sha(String(v.code.source || '')), source_chars: String(v.code.source || '').length,
      secret_refs: [...(v.code.secret_refs || [])],
    } : null,
    input_schema: v.input_schema || null,
    flags: {
      moves_money: !!v.flags?.moves_money, external_audience: !!v.flags?.external_audience, reversible: !!v.flags?.reversible,
    },
  };
}

export function diffVersions(baseVersion, targetVersion) {
  if (!baseVersion) return { base: null, changes: [] };
  const a = defShape(null, baseVersion);
  const b = defShape(null, targetVersion);
  const changes = [];
  const scalar = (field, x, y) => { if (x !== y) changes.push({ field, from: x ?? null, to: y ?? null }); };
  scalar('kind', a.kind, b.kind);
  scalar('title', a.title, b.title);
  scalar('description', a.description, b.description);
  scalar('declared_class', a.declared_class, b.declared_class);
  scalar('timeout_ms', a.timeout_ms, b.timeout_ms);
  scalar('tier', a.tier, b.tier);
  scalar('content_hash', a.content_hash, b.content_hash);
  for (const f of ['moves_money', 'external_audience', 'reversible']) scalar(`flags.${f}`, a.flags[f], b.flags[f]);
  if (a.endpoint || b.endpoint) {
    scalar('endpoint.url', a.endpoint?.url ?? null, b.endpoint?.url ?? null);
    scalar('endpoint.method', a.endpoint?.method ?? null, b.endpoint?.method ?? null);
    scalar('endpoint.cost_usd', a.endpoint?.cost_usd ?? null, b.endpoint?.cost_usd ?? null);
    scalar('endpoint.auth_ref', a.endpoint?.auth_ref ?? null, b.endpoint?.auth_ref ?? null);
  }
  if (a.code || b.code) {
    if ((a.code?.source_hash || null) !== (b.code?.source_hash || null)) {
      changes.push({
        field: 'code.source',
        from: a.code ? { hash: a.code.source_hash, chars: a.code.source_chars } : null,
        to: b.code ? { hash: b.code.source_hash, chars: b.code.source_chars, changed: true } : null,
      });
    }
    if (canonical(a.code?.secret_refs || []) !== canonical(b.code?.secret_refs || [])) {
      changes.push({ field: 'code.secret_refs', from: a.code?.secret_refs || [], to: b.code?.secret_refs || [] });
    }
  }
  if (canonical(a.input_schema) !== canonical(b.input_schema)) {
    const props = (s) => Object.keys(s?.properties || {}).sort();
    const pa = props(a.input_schema); const pb = props(b.input_schema);
    changes.push({
      field: 'input_schema',
      from: { properties: pa }, to: { properties: pb },
      added: pb.filter((p) => !pa.includes(p)), removed: pa.filter((p) => !pb.includes(p)),
    });
  }
  return {
    base: { version_id: Number(baseVersion.id), version_num: Number(baseVersion.version_num), content_hash: baseVersion.content_hash },
    changes,
  };
}

// ------------------------------------------------------------ shaping
const bundleOut = (r) => (r ? {
  id: Number(r.id), workspace_id: Number(r.workspace_id), project_id: r.project_id == null ? null : Number(r.project_id),
  tool_id: Number(r.tool_id), version_id: Number(r.version_id),
  work_item: r.work_item_id == null ? null : { kind: r.work_item_kind || 'item', id: Number(r.work_item_id) },
  validate: parseJson(r.validate_json), fixtures: parseJson(r.fixtures_json), diff: parseJson(r.diff_json),
  bundle_hash: r.bundle_hash || null, state: r.state,
  approval_id: r.approval_id == null ? null : Number(r.approval_id),
  outcome: parseJson(r.outcome_json),
  created_by_user_id: r.created_by_user_id ?? null,
  created_by_api_key_id: r.created_by_api_key_id == null ? null : Number(r.created_by_api_key_id),
  via: r.via || null, session_label: r.session_label || null,
  created_at: r.created_at, updated_at: r.updated_at,
} : null);

async function bundleRow(workspaceId, id) {
  return one('SELECT * FROM harness_gate_bundles WHERE workspace_id = ? AND id = ?', [Number(workspaceId), Number(id)]);
}

// ------------------------------------------------------------ build
export async function buildBundle(workspaceId, { projectId = null, toolId, versionId = null, itemId = null, actor = {} } = {}) {
  if (!CT.customToolsEnabled()) throw fail('custom_tools_disabled', 'Custom tools are not enabled in this workspace (HARNESS_CUSTOM_TOOLS is off).');
  const target = await CT.getVersionRow(workspaceId, toolId, versionId);
  if (!target) throw fail('not_found', 'no such custom tool version in this workspace');
  const { tool, version } = target;
  if (version.status !== 'draft') {
    throw fail('not_a_draft', `version ${version.version_num} of custom/${tool.slug} is ${version.status} — a gate bundle assembles evidence for a DRAFT version awaiting its gate; an approved version is read through its tool, not re-bundled`);
  }
  // The work-item attachment is validated against the factory store in
  // the call's scope: a foreign or cross-project item id does not resolve.
  let workItem = null;
  if (itemId != null) {
    const item = await resolveFactoryItem({ workspaceId, projectId }, itemId);
    if (!item) throw fail('work_item_not_found', `no factory work item #${itemId} in this project — the bundle attaches to a real board item or to none`);
    workItem = { kind: 'item', id: Number(item.id) };
  }
  // Validate: re-run over the stored bytes (never the draft-time claim).
  const { errors } = CT.validateDefinition({
    slug: tool.slug, title: version.title, description: version.description, kind: version.kind,
    endpoint: version.endpoint, code: version.code, input_schema: version.input_schema,
    flags: version.flags ? { moves_money: !!version.flags.moves_money, external_audience: !!version.flags.external_audience, reversible: !!version.flags.reversible } : null,
    declared_class: version.declared_class, timeout_ms: version.timeout_ms,
  });
  const validate = { valid: errors.length === 0, errors };
  // Fixtures: cite the version's recorded test-runs — all of them, newest
  // last in the citation list, with the summary counted over every run.
  const runRows = await q('SELECT id, state, code, input_json, created_at FROM harness_custom_tool_test_runs WHERE workspace_id = ? AND tool_id = ? AND version_id = ? ORDER BY id ASC', [Number(workspaceId), tool.id, version.id]).catch(() => []);
  const runs = runRows.map((r) => ({ id: Number(r.id), state: r.state, code: r.code || null, input: parseJson(r.input_json), at: r.created_at }));
  const fixtures = {
    total: runs.length,
    passed: runs.filter((r) => r.state === 'ok').length,
    failed: runs.filter((r) => r.state !== 'ok').length,
    runs: runs.slice(-50),
  };
  // Diff: the serving version is the honest base; with nothing serving,
  // the previous version; a first version diffs against nothing.
  const full = await CT.getTool(workspaceId, tool.id);
  const versions = full?.versions || [];
  const base = (full?.active_version && Number(full.active_version.id) !== Number(version.id))
    ? full.active_version
    : versions.filter((v) => Number(v.version_num) < Number(version.version_num)).sort((x, y) => y.version_num - x.version_num)[0] || null;
  const diff = diffVersions(base, version);
  const bundleHash = sha(canonical({
    tool_id: tool.id, version_id: version.id, content_hash: version.content_hash,
    validate, fixture_ids: runs.map((r) => r.id), diff,
  }));
  const r = await q(`INSERT INTO harness_gate_bundles (workspace_id, project_id, tool_id, version_id, work_item_kind, work_item_id, validate_json, fixtures_json, diff_json, bundle_hash, state, created_by_user_id, created_by_api_key_id, via, session_label)
    VALUES (?,?,?,?,?,?,?,?,?,?, 'open', ?,?,?,?)`,
    [Number(workspaceId), projectId == null ? null : Number(projectId), tool.id, version.id,
     workItem?.kind ?? null, workItem?.id ?? null,
     JSON.stringify(validate), JSON.stringify(fixtures), JSON.stringify(diff), bundleHash,
     actor.user_id ?? null, actor.api_key_id ?? null,
     actor.via === 'mcp' || actor.via === 'rest' ? actor.via : null,
     actor.session_label ? String(actor.session_label).slice(0, 120) : null]);
  return bundleOut(await bundleRow(workspaceId, Number(r.insertId)));
}

export async function getBundle(workspaceId, id) {
  if (!id) return null;
  return bundleOut(await bundleRow(workspaceId, id));
}

export async function listBundles(workspaceId, { projectId = null, toolId = null, versionId = null, approvalId = null, itemId = null, limit = 50 } = {}) {
  const args = [Number(workspaceId)]; let where = 'workspace_id = ?';
  if (projectId != null) { where += ' AND project_id = ?'; args.push(Number(projectId)); }
  if (toolId != null) { where += ' AND tool_id = ?'; args.push(Number(toolId)); }
  if (versionId != null) { where += ' AND version_id = ?'; args.push(Number(versionId)); }
  if (approvalId != null) { where += ' AND approval_id = ?'; args.push(Number(approvalId)); }
  if (itemId != null) { where += ' AND work_item_id = ?'; args.push(Number(itemId)); }
  const rows = await q(`SELECT * FROM harness_gate_bundles WHERE ${where} ORDER BY id DESC LIMIT ?`, [...args, Math.min(200, Math.max(1, Number(limit) || 50))]);
  return rows.map(bundleOut);
}

// The approvals-read summary: one entry per approval id that has a bundle.
export async function bundlesForApprovals(workspaceId, approvalIds) {
  const map = new Map();
  const ids = [...new Set((approvalIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!ids.length) return map;
  const rows = await q(`SELECT * FROM harness_gate_bundles WHERE workspace_id = ? AND approval_id IN (${ids.map(() => '?').join(',')}) ORDER BY id ASC`, [Number(workspaceId), ...ids]);
  for (const r of rows) {
    const b = bundleOut(r);
    map.set(Number(r.approval_id), {
      id: b.id, state: b.state, tool_id: b.tool_id, version_id: b.version_id,
      work_item: b.work_item, validate_valid: b.validate?.valid ?? null,
      fixtures: b.fixtures ? { total: b.fixtures.total, passed: b.fixtures.passed, failed: b.fixtures.failed } : null,
      outcome_complete: b.outcome?.complete ?? null,
    });
  }
  return map;
}

// ------------------------------------------------------------ attach
async function assertApprovalPairing(workspaceId, bundle, approvalId) {
  const approval = await getApproval(workspaceId, approvalId);
  if (!approval) throw fail('not_found', `no approval #${approvalId} in this workspace`);
  if (approval.tool !== 'harness/custom-tools' || approval.action !== 'activate') {
    throw fail('bundle_approval_mismatch', `approval #${approvalId} is ${approval.tool}/${approval.action || ''} — a gate bundle attaches only to a custom-tool activation approval`);
  }
  const params = approval.payload?.args?.params || {};
  if (Number(params.tool_id) !== Number(bundle.tool_id) || Number(params.version_id) !== Number(bundle.version_id)) {
    throw fail('bundle_approval_mismatch', `approval #${approvalId} activates a different tool version than bundle #${bundle.id} evidences — the pairing is the point of the bundle`);
  }
  return approval;
}

export async function attachBundle(workspaceId, bundleId, approvalId) {
  const row = await bundleRow(workspaceId, bundleId);
  if (!row) throw fail('not_found', `no gate bundle #${bundleId} in this workspace`);
  const bundle = bundleOut(row);
  if (bundle.approval_id != null && Number(bundle.approval_id) !== Number(approvalId)) {
    throw fail('bundle_already_attached', `bundle #${bundle.id} is already attached to approval #${bundle.approval_id}`);
  }
  const approval = await assertApprovalPairing(workspaceId, bundle, approvalId);
  if (approval.status !== 'pending') {
    throw fail('approval_not_pending', `approval #${approvalId} is ${approval.status} — a bundle attaches while the gate is still the owner's to decide`);
  }
  await q("UPDATE harness_gate_bundles SET approval_id = ?, state = 'attached' WHERE workspace_id = ? AND id = ?", [Number(approvalId), Number(workspaceId), bundle.id]);
  return getBundle(workspaceId, bundle.id);
}

// Queue-time auto-attach (called by policy.evaluateCall and by
// custom-tools.requestActivation): the newest OPEN bundle for the exact
// version the approval activates attaches to it. Best-effort by design —
// the callers catch: the approval queue is the safety-critical record
// and never fails because an evidence table hiccuped; a bundle left open
// can still be attached explicitly and reads either way.
export async function attachLatestBundleForApproval(workspaceId, approval) {
  const params = approval?.payload?.args?.params || {};
  const toolId = Number(params.tool_id || 0); const versionId = Number(params.version_id || 0);
  if (!toolId || !versionId || !approval?.id) return null;
  const row = await one(`SELECT * FROM harness_gate_bundles WHERE workspace_id = ? AND tool_id = ? AND version_id = ? AND approval_id IS NULL AND state = 'open' ORDER BY id DESC LIMIT 1`,
    [Number(workspaceId), toolId, versionId]);
  if (!row) return null;
  await q("UPDATE harness_gate_bundles SET approval_id = ?, state = 'attached' WHERE workspace_id = ? AND id = ?", [Number(approval.id), Number(workspaceId), Number(row.id)]);
  return getBundle(workspaceId, Number(row.id));
}

// ------------------------------------------------------------ outcome
// The smoke evidence is read from the work log, not reported by the
// filer: entries for custom/<slug> at or after the approval's decision,
// grouped by the server-stamped transport. The two transports log
// success in their own dialects — the REST meter path writes 'written'
// (or 'spent' when the tool carries a price), the MCP runtime gate
// writes 'returned' — and both write 'refused' for a refused call,
// which is evidence of an attempt, not a smoke pass.
export async function fileOutcome(workspaceId, bundleId, { actor = {}, note = null } = {}) {
  const row = await bundleRow(workspaceId, bundleId);
  if (!row) throw fail('not_found', `no gate bundle #${bundleId} in this workspace`);
  const bundle = bundleOut(row);
  if (bundle.approval_id == null) {
    throw fail('bundle_not_attached', `bundle #${bundle.id} is not attached to an activation approval — there is no activation to file an outcome against`);
  }
  const approval = await getApproval(workspaceId, bundle.approval_id);
  if (!approval || approval.status !== 'executed') {
    throw fail('not_activated', `approval #${bundle.approval_id} is ${approval?.status || 'missing'} — the outcome files after the owner activates the version`);
  }
  const tool = await CT.getTool(workspaceId, bundle.tool_id);
  if (!tool) throw fail('not_found', 'the bundled tool no longer exists in this workspace');
  if (tool.status !== 'active' || Number(tool.active_version?.id) !== Number(bundle.version_id)) {
    throw fail('version_not_active', `custom/${tool.slug} is ${tool.status} on version ${tool.active_version?.version_num ?? '—'} — bundle #${bundle.id} evidences v${bundle.version_id ?? ''}, which is not the serving version; smoke calls would hit different bytes`);
  }
  const since = approval.decided_at || approval.created_at || null;
  const entries = await q('SELECT id, actor_json, state, created_at FROM harness_work_log WHERE workspace_id = ? AND tool = ? AND (? IS NULL OR created_at >= ?) AND (? IS NULL OR project_id = ?) ORDER BY id ASC',
    [Number(workspaceId), `custom/${tool.slug}`, since, since, bundle.project_id, bundle.project_id]).catch(() => []);
  const smoke = { rest: null, mcp: null };
  for (const e of entries) {
    const a = parseJson(e.actor_json) || {};
    const via = a.via === 'mcp' ? 'mcp' : a.via === 'rest' ? 'rest' : null;
    if (!via) continue;
    const ok = e.state === 'written' || e.state === 'spent' || e.state === 'returned';
    const prev = smoke[via];
    smoke[via] = { state: e.state, at: e.created_at, entry_id: Number(e.id), ok: ok || (prev?.ok ?? false) };
  }
  const missing = ['rest', 'mcp'].filter((via) => !smoke[via]?.ok);
  const outcome = {
    approval_id: bundle.approval_id,
    tool: `custom/${tool.slug}`, version_id: bundle.version_id,
    smoke, missing, complete: missing.length === 0,
    note: note ? String(note).slice(0, 500) : null,
    filed_by: {
      user_id: actor.user_id ?? null, api_key_id: actor.api_key_id ?? null,
      via: actor.via === 'mcp' || actor.via === 'rest' ? actor.via : null,
    },
    filed_at: new Date().toISOString(),
  };
  await q('UPDATE harness_gate_bundles SET outcome_json = ?, state = ? WHERE workspace_id = ? AND id = ?',
    [JSON.stringify(outcome), outcome.complete ? 'closed' : 'outcome_partial', Number(workspaceId), bundle.id]);
  return getBundle(workspaceId, bundle.id);
}
