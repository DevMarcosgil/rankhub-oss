// The Brief (spec §3.1): what a connecting AI receives at session start — the constitution, the
// live business state, the policy/meter position, the owner profile, and the Brain snapshot —
// assembled just-in-time, index-first, under the scaffolding profile's token ceiling. Sections
// whose backing systems land in later waves (AI work log, working memory, SOP index, the Brain)
// are present with honest empty states — never invented data.
//
// Snapshot pinning (Appendix B): the assembled brief records the constitution version and the
// profile it was built from; that snapshot governs the session even if the owner edits the
// constitution mid-session. The next brief picks the new version up.

import { q, one } from '../db.js';
import { parseScopes } from '../security.js';
import { planFor, monthStartUtc } from '../plans.js';
import { projectContext } from '../api/project-context.js';
import { keysEnabled, keyLabel, keyToolkits } from '../api/keys.js'; // Harness Wave 4 (HARNESS_KEYS)
import { getConstitution, getOwnerProfile } from './constitution.js';
import { openTotals } from '../books/qbo.js'; // Stage 0 money fix: the single shared open-A/R read
import { resolveProfile, estimateTokens } from './profile.js';
import { config } from '../config.js';

const parseJson = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v) || {}; } catch { return {}; } };
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

function incomplete(fallback) {
  return error => {
    if (config.harness.runtime) throw error;
    return fallback;
  };
}

async function hasColumn(table, column) {
  const row = await one('SELECT COUNT(*) AS c FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = ? AND column_name = ?',
    [table, column]).catch(incomplete(null));
  return Number(row?.c || 0) > 0;
}

async function businessState(workspaceId, projectId) {
  const trash = (await hasColumn('field_jobs', 'deleted_at')) ? ' AND deleted_at IS NULL' : '';
  const byStatus = await q(`SELECT status, COUNT(*) AS c FROM field_jobs WHERE workspace_id = ? AND project_id = ?${trash} GROUP BY status`,
    [workspaceId, projectId]).catch(incomplete([]));
  const jobs_by_status = {};
  for (const r of byStatus) jobs_by_status[r.status] = Number(r.c);
  const oldest = await q(`SELECT job_code, company, price_cents, created_at FROM field_jobs WHERE workspace_id = ? AND project_id = ? AND status = 'Needs Bid'${trash} ORDER BY created_at ASC LIMIT 5`,
    [workspaceId, projectId]).catch(incomplete([]));
  const now = Date.now();
  const needs_attention = oldest.map((j) => ({
    job_code: j.job_code,
    company: j.company || null,
    price_cents: j.price_cents == null ? null : Number(j.price_cents),
    age_days: j.created_at ? Math.max(0, Math.floor((now - new Date(j.created_at).getTime()) / 86400000)) : null,
  }));
  const todayRows = await q(`SELECT job_code FROM field_jobs WHERE workspace_id = ? AND project_id = ? AND DATE(date_build_start) = CURDATE()${trash} ORDER BY date_build_start ASC LIMIT 5`,
    [workspaceId, projectId]).catch(incomplete([]));
  // Open A/R is the books open-items total — Job A/R lines (field_ar) UNION issued invoices,
  // the same read the receivables surfaces tie out to (books/qbo.js openTotals over
  // books/open-items.js). Counting crm_documents alone missed every Job A/R line and
  // published $0 against a $2,007 ledger tie-out (Stage 0 money reconciliation, 2026-12-20).
  const ar = await openTotals({ workspaceId, projectId }, 'ar').catch(incomplete(null));
  const est = await one(`SELECT COUNT(*) AS c, COALESCE(SUM(total_cents), 0) AS total FROM crm_documents
    WHERE workspace_id = ? AND project_id = ? AND kind = 'estimate' AND status IN ('draft','sent')`, [workspaceId, projectId]).catch(incomplete(null));
  const asOf = new Date().toISOString();
  const openJobs = Object.entries(jobs_by_status)
    .filter(([s]) => !['Paid', 'Canceled', 'Cancelled', 'Lost'].includes(s))
    .reduce((n, [, c]) => n + c, 0);
  return {
    jobs_by_status,
    open_jobs: openJobs,
    needs_attention,
    scheduled_today: { count: todayRows.length, job_codes: todayRows.map((r) => r.job_code) },
    money: {
      open_ar_cents: Number(ar?.balance_cents || 0),
      open_invoice_count: Number(ar?.count || 0),
      open_estimates_cents: Number(est?.total || 0),
      open_estimate_count: Number(est?.c || 0),
    },
    // B2 provenance (CEO audit F1/F14): every money figure and the open-jobs
    // count carries a stamp — the read that produced it (source_tool), when
    // (one as_of for the whole state block; the reads happen together), and
    // over how many items (item_count). Compact by design: the brief has hard
    // per-profile token ceilings. open_ar reads the Books open-items total
    // (the Stage 0 moneyfix, merged Dec 20) and is stamped as such;
    // src/harness/reconciliation.js guards the VALUES.
    provenance: {
      as_of: asOf,
      open_ar: { source_tool: 'books/open-items', item_count: Number(ar?.count || 0) },
      open_estimates: { source_tool: 'crm/documents', item_count: Number(est?.c || 0) },
      open_jobs: { source_tool: 'field/jobs', item_count: Object.values(jobs_by_status).reduce((n, c) => n + c, 0) },
    },
  };
}

async function policyMeter(workspaceId, workspace, auth) {
  const crm = await one('SELECT outbound_email FROM crm_workspace_settings WHERE workspace_id = ?', [workspaceId]).catch(() => null);
  const plan = planFor(workspace);
  const month = monthStartUtc();
  const ledger = await one('SELECT COALESCE(SUM(cost_usd), 0) AS s FROM usage_ledger WHERE workspace_id = ? AND ts >= ?', [workspaceId, month]).catch(() => null);
  const meter = {
    sends: { outbound_email: !!Number(crm?.outbound_email || 0) },
    workspace: {
      plan: plan.id,
      cap_usd_month: plan.dataUsdPerMonth ?? null,
      month_data_usd: ledger ? round2(ledger.s) : null,
    },
    key: null,
  };
  const keyRow = auth?.apiKey || null;
  if (keyRow?.id) {
    const rawScopes = typeof keyRow.scopes === 'string' ? (() => { try { return JSON.parse(keyRow.scopes); } catch { return []; } })() : (keyRow.scopes || []);
    const spend = await one(`SELECT COALESCE(SUM(CASE WHEN state = 'settled' THEN COALESCE(actual_usd, estimated_usd, 0)
        WHEN state IN ('reserved','uncertain') THEN COALESCE(estimated_usd, 0) ELSE 0 END), 0) AS s
        FROM spend_reservations WHERE workspace_id = ? AND api_key_id = ? AND created_at >= ?`, [workspaceId, keyRow.id, month]).catch(() => null);
    meter.key = {
      id: Number(keyRow.id),
      name: keyRow.name || null,
      scopes: parseScopes(rawScopes),
      cap_usd_month: keyRow.max_spend_usd_month == null ? null : Number(keyRow.max_spend_usd_month),
      month_spend_usd: spend ? round2(spend.s) : null,
      // Harness Wave 4 (flag on only): the brief discloses the identity the owner manages
      // on the key screen — the agent label and the toolkit allowlist this key is caged to.
      ...(keysEnabled() ? { agent_label: keyLabel(rawScopes), toolkits: keyToolkits(rawScopes) } : {}),
    };
  } else {
    meter.key = { id: null, name: 'owner session', scopes: ['owner'], cap_usd_month: null, month_spend_usd: null };
  }
  return meter;
}

function compactSeo(seoCtx) {
  if (!seoCtx) return null;
  const s = seoCtx.seo || {};
  return {
    project: seoCtx.project || null,
    tracked_keywords: Array.isArray(s.tracked_keywords) ? s.tracked_keywords.slice(0, 10) : (s.tracked_keywords ?? null),
    google_connected: s.google?.connected ?? null,
    last_audit_score: s.last_audit_score ?? null,
    issues: Array.isArray(s.issues) ? s.issues.slice(0, 5) : [],
    trimmed: true,
  };
}

export async function assembleBrief({ workspaceId, projectId, auth = {} }) {
  const project = await one('SELECT id, name, domain, settings FROM projects WHERE id = ? AND workspace_id = ?', [Number(projectId), Number(workspaceId)]);
  if (!project) throw Object.assign(new Error('project not found in this workspace'), { code: 'not_found' });
  const workspace = await one('SELECT * FROM workspaces WHERE id = ?', [Number(workspaceId)]);
  const wsSettings = parseJson(workspace?.settings);
  const rawKeyScopes = auth?.apiKey?.scopes != null
    ? (typeof auth.apiKey.scopes === 'string' ? (() => { try { return JSON.parse(auth.apiKey.scopes); } catch { return []; } })() : auth.apiKey.scopes)
    : (auth?.scopes || []);
  // Harness Wave 8c (HARNESS_SEATS): the seat layer. The caller's seat is
  // resolved from the credential (a seat-bound key, or the session's own
  // user); its profile feeds the resolver between the key override and the
  // workspace default, its note rides in the brief as "your seat" context,
  // and its collection visibility filters the SOP index and Brain snapshot
  // below by absence. No seat profile → this block leaves no trace: the
  // brief is byte-identical to the Wave 7 shape.
  let seatProfile = null;
  if (config.harness?.seats) {
    try {
      const SEATS = await import('./seats.js');
      const seat = await SEATS.seatForAuth(workspaceId, auth || {});
      if (seat?.profile) seatProfile = seat.profile;
    } catch { seatProfile = null; }
  }
  const profile = resolveProfile({ keyScopes: rawKeyScopes, seatProfileName: seatProfile?.profile_name || null, workspaceSettings: wsSettings, clientHint: auth?.clientHint || '' });

  // Harness Wave 2 (HARNESS_WORKLOG): the brief gains "since you were last here" + the working-memory
  // digest, inside the same per-profile ceilings (the trim ladder below still applies). Flag off or
  // any read failure keeps Wave 1's honest empty states.
  let sinceLast = null, workMem = null;
  if (config.harness?.worklog) {
    try {
      const { sinceLastHere } = await import('./worklog.js');
      const { briefDigest } = await import('./memory.js');
      sinceLast = await sinceLastHere(workspaceId, projectId, 5);
      workMem = await briefDigest(workspaceId, projectId);
    } catch { sinceLast = null; workMem = null; }
  }
  // Harness Wave 5 (HARNESS_SOPS): the SOP index — names/descriptions of the project's
  // procedures only; bodies load on demand through harness/sop-get (§3.5 progressive
  // disclosure). Flag off or any read failure keeps Wave 1's honest empty state.
  let sopIndex = null;
  if (config.harness?.sops) {
    try {
      const { sopIndexForBrief } = await import('./sops.js');
      sopIndex = await sopIndexForBrief(workspaceId, projectId, 20, { collections: seatProfile?.sop_collections ?? null });
    } catch { sopIndex = null; }
  }
  // Harness Wave 6 (HARNESS_BRAIN): the Brain snapshot — status, collection counts,
  // pinned (authoritative) documents, recent changes, open conflicts. Titles/pointers
  // only, inside the same ceilings; flag off or any read failure keeps the honest
  // not_connected state.
  let brainSnap = null;
  if (config.harness?.brain) {
    try {
      const { brainStatus } = await import('./brain/search.js');
      const s = await brainStatus(workspaceId, { projectId, collections: seatProfile?.brain_collections ?? null });
      brainSnap = {
        status: s.status,
        collections: s.collections,
        pinned: (s.pinned || []).slice(0, 5).map((p) => ({ title: p.title, collection: p.collection })),
        recent_changes: (s.recent_changes || []).slice(0, 3).map((r) => ({ title: r.title, version: r.version, at: r.at })),
        open_conflicts: s.open_conflicts,
        note: s.open_conflicts > 0
          ? `${s.open_conflicts} knowledge conflict(s) are open — the owner pins the authoritative document in the Brain screens; do not silently prefer one side.`
          : s.status === 'empty'
            ? 'The workspace Brain is empty: no source is connected and no documents have been ingested, so there is nothing to search yet. Work from the constitution and state sections; do not invent facts they do not contain.'
            : 'The workspace Brain is connected. Search it (brain_search) before inventing facts it may hold.',
      };
    } catch { brainSnap = null; }
  }
  const constitution = await getConstitution(workspaceId, projectId);
  const ownerProfile = await getOwnerProfile(workspaceId);
  const state = await businessState(workspaceId, projectId);
  const policy_meter = await policyMeter(workspaceId, workspace, auth);
  let seo = null;
  try { seo = await projectContext(workspaceId, project); } catch { seo = null; }

  const b = constitution.record.business || {};
  const arDollars = Math.round(state.money.open_ar_cents / 100).toLocaleString('en-US');
  const header = `${b.name || project.name}${b.domain || project.domain ? ` (${b.domain || project.domain})` : ''} — constitution v${constitution.version}${constitution.source === 'seed' ? ' (seeded from the workspace settings; not yet owner-confirmed)' : ''}. `
    + `${state.open_jobs} open jobs, ${state.jobs_by_status['Needs Bid'] || 0} waiting on bids, $${arDollars} open A/R.`;

  const brief = {
    tool: 'harness_brief',
    header,
    snapshot: {
      constitution_version: constitution.version,
      constitution_source: constitution.source,
      profile: profile.name,
      profile_source: profile.source,
      // Wave 8c: present only when the caller resolved to a seat with a profile.
      ...(seatProfile ? { seat_user_id: seatProfile.user_id } : {}),
      assembled_at: new Date().toISOString(),
    },
    // Wave 8c: the seat's own context (its preference note + defaults). The
    // key exists only when a seat profile resolved — never an empty shell.
    ...(seatProfile ? { seat: { user_id: seatProfile.user_id, note: seatProfile.note || null, default_role_id: seatProfile.default_role_id ?? null, default_project_id: seatProfile.default_project_id ?? null } } : {}),
    profile: { name: profile.name, ceiling: profile.ceiling, guidance: profile.guidance, quirks: profile.quirks },
    constitution: {
      version: constitution.version,
      source: constitution.source,
      business: constitution.record.business,
      services: constitution.record.services,
      service_areas: constitution.record.service_areas,
      price_anchors: constitution.record.price_anchors,
      voice: constitution.record.voice,
      standing_rules: constitution.record.standing_rules,
    },
    state,
    policy_meter,
    owner_profile: ownerProfile,
    seo,
    brain: brainSnap || {
      status: 'not_connected',
      collections: [],
      note: 'The Brain (Harness Wave 6) is not connected for this workspace yet, so no knowledge collections are available. Work from the constitution and state sections; do not invent facts they do not contain.',
    },
    since_last_here: sinceLast ? { available: true, entries: sinceLast.map((e) => ({ sequence_no: e.sequence_no, tool: e.tool, state: e.state, summary: e.summary, cost_usd: e.cost_usd, role_id: e.role_id, created_at: e.created_at })) } : { available: false, reason: 'The AI work log lands in Harness Wave 2; nothing is recorded yet.', entries: [] },
    working_memory: workMem || { available: false, reason: 'Editable AI working memory lands in Harness Wave 2.', entries: [] },
    sop_index: sopIndex ? { available: true, items: sopIndex } : { available: false, reason: 'The SOP library lands in Harness Wave 5.', items: [] },
    truncated_sections: [],
    tokens_est: 0,
  };

  // Ceiling enforcement: trim in a fixed priority order and say what was trimmed.
  const trims = [
    () => { if (brief.seo && !brief.seo.trimmed) { brief.seo = compactSeo(brief.seo); return 'seo'; } return null; },
    () => {
      let did = false;
      if (brief.state.needs_attention.length > 3) { brief.state.needs_attention = brief.state.needs_attention.slice(0, 3); did = true; }
      if (brief.constitution.price_anchors.length > 3) { brief.constitution.price_anchors = brief.constitution.price_anchors.slice(0, 3); did = true; }
      if (brief.constitution.services.length > 8) { brief.constitution.services = brief.constitution.services.slice(0, 8); did = true; }
      return did ? 'lists' : null;
    },
    () => {
      let did = false;
      if (brief.constitution.services.length > 4) { brief.constitution.services = brief.constitution.services.slice(0, 4); did = true; }
      if (brief.constitution.standing_rules.length > 4) { brief.constitution.standing_rules = brief.constitution.standing_rules.slice(0, 4); did = true; }
      if (brief.constitution.service_areas.cities.length > 4) { brief.constitution.service_areas.cities = brief.constitution.service_areas.cities.slice(0, 4); did = true; }
      if (brief.state.needs_attention.length > 2) { brief.state.needs_attention = brief.state.needs_attention.slice(0, 2); did = true; }
      return did ? 'constitution' : null;
    },
    () => { if (brief.seo) { brief.seo = { available: true, note: 'SEO context trimmed out to fit the profile ceiling; call project_context for the full block.' }; return 'seo_dropped'; } return null; },
    () => {
      let did = false;
      if (brief.constitution.standing_rules.length > 2) { brief.constitution.standing_rules = brief.constitution.standing_rules.slice(0, 2); did = true; }
      if (brief.constitution.services.length > 3) { brief.constitution.services = brief.constitution.services.slice(0, 3); did = true; }
      if (brief.constitution.price_anchors.length > 2) { brief.constitution.price_anchors = brief.constitution.price_anchors.slice(0, 2); did = true; }
      return did ? 'constitution_deep' : null;
    },
    // Last resort (added with B2, Dec 20): the constitution trims to its
    // minimum before required state metadata (the B2 provenance stamps) is
    // ever touched — stamps are how an agent knows a figure's source, the
    // constitution's long tail is readable on demand via harness_constitution.
    () => {
      let did = false;
      if (brief.constitution.standing_rules.length > 1) { brief.constitution.standing_rules = brief.constitution.standing_rules.slice(0, 1); did = true; }
      if (brief.constitution.services.length > 2) { brief.constitution.services = brief.constitution.services.slice(0, 2); did = true; }
      if (brief.constitution.price_anchors.length > 1) { brief.constitution.price_anchors = brief.constitution.price_anchors.slice(0, 1); did = true; }
      if (brief.constitution.service_areas.cities.length > 2) { brief.constitution.service_areas.cities = brief.constitution.service_areas.cities.slice(0, 2); did = true; }
      return did ? 'constitution_min' : null;
    },
  ];
  brief.tokens_est = estimateTokens(brief);
  let i = 0;
  while (brief.tokens_est > profile.ceiling && i < trims.length) {
    const name = trims[i](); i += 1;
    if (name && !brief.truncated_sections.includes(name)) brief.truncated_sections.push(name);
    brief.tokens_est = estimateTokens(brief);
  }
  return brief;
}
