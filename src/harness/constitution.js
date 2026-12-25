// The Constitution (spec §3.2): the durable, versioned record of what a business is and how it
// wants AI to work — assembled once, read by every AI that connects, and edited ONLY by the owner:
// directly in the RankHub settings UI, or through the governed API/MCP write path
// (src/harness/profile-update.js), where an AI key's change files as a Tier 3 proposal and this
// module's save/restore runs only on the owner's approval (or an owner session's own call). The
// read tools (harness/brief, harness/constitution) stay read-only by construction.
//
// Storage: projects.settings.harness_constitution = { version, record, updated_at, updated_by },
// with the prior versions in projects.settings.harness_constitution_history (capped). Before the
// owner's first save, the record is SEEDED live from the stores that already hold the facts —
// workspace settings, crm_workspace_settings (doc-brand identity), the project's
// settings.service_areas, the onboarding wizard steps, and the CRM product list — and reported
// honestly as source 'seed', version 0. Absent facts stay null/empty; nothing is invented.
//
// Size budget (Appendix B, Hermes' memory-cap discipline adapted): a hard token cap enforced at
// save. Over budget is refused — the owner tightens, never appends. The owner profile (per
// workspace, separate from the per-project constitution) carries the same discipline.

import { q, one } from '../db.js';
import { estimateTokens } from './profile.js';

export const CONSTITUTION_MAX_TOKENS = 900;
export const OWNER_PROFILE_MAX_TOKENS = 300;
const HISTORY_CAP = 10;

function parseJson(v) {
  if (v == null) return {};
  if (typeof v === 'object') return v;
  try { return JSON.parse(v) || {}; } catch { return {}; }
}
const str = (v, max = 300) => (v == null ? null : String(v).trim().slice(0, max) || null);
const strList = (v, maxItems = 60, maxLen = 200) => (Array.isArray(v) ? v : [])
  .map((s) => String(s ?? '').trim().slice(0, maxLen)).filter(Boolean).slice(0, maxItems);

async function projectRow(workspaceId, projectId) {
  const row = await one('SELECT * FROM projects WHERE id = ? AND workspace_id = ?', [Number(projectId), Number(workspaceId)]);
  if (!row) throw Object.assign(new Error('project not found in this workspace'), { code: 'not_found' });
  return row;
}

// ---- the seed: what the existing stores already know about this business ----
async function seedRecord(workspaceId, project) {
  const settings = parseJson(project.settings);
  const ws = await one('SELECT id, name FROM workspaces WHERE id = ?', [Number(workspaceId)]).catch(() => null);
  const crm = await one('SELECT * FROM crm_workspace_settings WHERE workspace_id = ?', [Number(workspaceId)]).catch(() => null);
  const wizardRow = await one('SELECT steps_json FROM onboarding_wizard WHERE workspace_id = ? AND project_id = ? ORDER BY id DESC LIMIT 1',
    [Number(workspaceId), Number(project.id)]).catch(() => null);
  const steps = parseJson(wizardRow?.steps_json);
  const bizData = steps?.business?.data || {};
  const svcData = steps?.services?.data || {};
  const products = await q('SELECT name, price_cents FROM crm_products WHERE workspace_id = ? AND project_id = ? AND archived_at IS NULL ORDER BY price_cents DESC LIMIT 5',
    [Number(workspaceId), Number(project.id)]).catch(() => []);

  const areas = settings.service_areas && typeof settings.service_areas === 'object' ? settings.service_areas : {};
  const services = String(svcData.services || '').split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 40);
  return {
    version: 0,
    business: {
      name: str(crm?.business_name || bizData.business_name || bizData.name || project.name || ws?.name, 160),
      legal_name: str(crm?.legal_name),
      trade_name: str(crm?.trade_name),
      domain: str(project.domain || bizData.domain, 160),
      phone: str(crm?.business_phone || bizData.phone, 60),
      email: str(crm?.business_email || bizData.email, 160),
    },
    services,
    service_areas: {
      cities: strList(areas.cities || areas.towns, 60, 80),
      zips: strList(areas.zips || areas.postal_codes, 120, 12),
    },
    price_anchors: products.map((p) => ({ label: String(p.name).slice(0, 120), amount_cents: Number(p.price_cents) || 0 })),
    greeting: str(svcData.greeting, 500) || '',
    voice: '',
    standing_rules: [],
    hours: '',
    updated_at: null,
  };
}

function normalizeRecord(input, version) {
  const b = input?.business || {};
  const areas = input?.service_areas || {};
  return {
    version,
    business: {
      name: str(b.name, 160),
      legal_name: str(b.legal_name),
      trade_name: str(b.trade_name),
      domain: str(b.domain, 160),
      phone: str(b.phone, 60),
      email: str(b.email, 160),
    },
    services: strList(input?.services, 60),
    service_areas: { cities: strList(areas.cities, 60, 80), zips: strList(areas.zips, 120, 12) },
    price_anchors: (Array.isArray(input?.price_anchors) ? input.price_anchors : []).slice(0, 20)
      .map((a) => ({ label: String(a?.label || '').slice(0, 120), amount_cents: Math.round(Number(a?.amount_cents) || 0) }))
      .filter((a) => a.label),
    greeting: str(input?.greeting, 500) || '',
    voice: str(input?.voice, 1000) || '',
    standing_rules: strList(input?.standing_rules, 40, 500),
    hours: str(input?.hours, 200) || '',
    updated_at: new Date().toISOString(),
  };
}

export async function getConstitution(workspaceId, projectId) {
  const project = await projectRow(workspaceId, projectId);
  const settings = parseJson(project.settings);
  const stored = settings.harness_constitution;
  if (stored && stored.record) {
    return { record: stored.record, version: Number(stored.version) || 0, source: 'owner', updated_at: stored.updated_at || null, updated_by: stored.updated_by || null };
  }
  const record = await seedRecord(workspaceId, project);
  return { record, version: 0, source: 'seed', updated_at: null, updated_by: null };
}

async function writeSettings(workspaceId, project, settings) {
  await q('UPDATE projects SET settings = ? WHERE id = ? AND workspace_id = ?', [JSON.stringify(settings), Number(project.id), Number(workspaceId)]);
}

export async function saveConstitution(workspaceId, projectId, input, { userId = null } = {}) {
  const project = await projectRow(workspaceId, projectId);
  const settings = parseJson(project.settings);
  const current = settings.harness_constitution?.record
    ? { record: settings.harness_constitution.record, version: Number(settings.harness_constitution.version) || 0, source: 'owner' }
    : { record: await seedRecord(workspaceId, project), version: 0, source: 'seed' };
  const version = current.version + 1;
  const record = normalizeRecord(input, version);
  const tokens = estimateTokens(record);
  if (tokens > CONSTITUTION_MAX_TOKENS) {
    throw Object.assign(new Error(`Constitution is ${tokens} tokens; the budget is ${CONSTITUTION_MAX_TOKENS}. Tighten the wording instead of appending.`),
      { code: 'constitution_over_budget', tokens, max: CONSTITUTION_MAX_TOKENS });
  }
  const history = Array.isArray(settings.harness_constitution_history) ? settings.harness_constitution_history : [];
  if (current.version >= 1) history.push({ version: current.version, record: current.record });
  settings.harness_constitution_history = history.slice(-HISTORY_CAP);
  settings.harness_constitution = { version, record, updated_at: record.updated_at, updated_by: userId };
  await writeSettings(workspaceId, project, settings);
  return record;
}

export async function restoreConstitution(workspaceId, projectId, version, { userId = null } = {}) {
  const project = await projectRow(workspaceId, projectId);
  const settings = parseJson(project.settings);
  const history = Array.isArray(settings.harness_constitution_history) ? settings.harness_constitution_history : [];
  const found = history.find((h) => Number(h.version) === Number(version));
  if (!found) throw Object.assign(new Error(`constitution version ${version} is not in the history`), { code: 'version_not_found' });
  return saveConstitution(workspaceId, projectId, found.record, { userId });
}

export async function constitutionHistory(workspaceId, projectId) {
  const project = await projectRow(workspaceId, projectId);
  const settings = parseJson(project.settings);
  const history = Array.isArray(settings.harness_constitution_history) ? settings.harness_constitution_history : [];
  return history.map((h) => ({ version: Number(h.version), updated_at: h.record?.updated_at || null }));
}

// ---- owner profile: per workspace, separate from the per-project constitution ----
async function workspaceSettings(workspaceId) {
  const ws = await one('SELECT settings FROM workspaces WHERE id = ?', [Number(workspaceId)]);
  if (!ws) throw Object.assign(new Error('workspace not found'), { code: 'not_found' });
  return parseJson(ws.settings);
}

export async function getOwnerProfile(workspaceId) {
  const settings = await workspaceSettings(workspaceId);
  const p = settings.harness_owner_profile || null;
  return {
    approver_name: p?.approver_name ?? null,
    approver_email: p?.approver_email ?? null,
    decision_style: p?.decision_style ?? '',
    quiet_hours: p?.quiet_hours ?? '',
    contact_preferences: p?.contact_preferences ?? '',
    filled: !!p,
    updated_at: p?.updated_at ?? null,
  };
}

export async function saveOwnerProfile(workspaceId, input = {}) {
  const settings = await workspaceSettings(workspaceId);
  // The budget is measured on what the owner submitted (trimmed, safety-capped), BEFORE the
  // per-field storage slices — otherwise a long field would be silently truncated and the
  // tighten-don't-append rule would never actually bite.
  const submitted = {
    approver_name: str(input.approver_name, 4000),
    approver_email: str(input.approver_email, 4000),
    decision_style: str(input.decision_style, 4000) || '',
    quiet_hours: str(input.quiet_hours, 4000) || '',
    contact_preferences: str(input.contact_preferences, 4000) || '',
  };
  const tokens = estimateTokens(submitted);
  if (tokens > OWNER_PROFILE_MAX_TOKENS) {
    throw Object.assign(new Error(`Owner profile is ${tokens} tokens; the budget is ${OWNER_PROFILE_MAX_TOKENS}. Tighten it.`),
      { code: 'owner_profile_over_budget', tokens, max: OWNER_PROFILE_MAX_TOKENS });
  }
  const record = {
    approver_name: str(input.approver_name, 120),
    approver_email: str(input.approver_email, 160),
    decision_style: str(input.decision_style, 500) || '',
    quiet_hours: str(input.quiet_hours, 120) || '',
    contact_preferences: str(input.contact_preferences, 500) || '',
    updated_at: new Date().toISOString(),
  };
  settings.harness_owner_profile = record;
  await q('UPDATE workspaces SET settings = ? WHERE id = ?', [JSON.stringify(settings), Number(workspaceId)]);
  return getOwnerProfile(workspaceId);
}

const money = (cents) => `$${(Number(cents || 0) / 100).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;

export function renderConstitutionMarkdown(record) {
  const b = record.business || {};
  const lines = [`# ${b.name || 'This business'} — Constitution v${record.version ?? 0}`, ''];
  const facts = [
    b.legal_name && `Legal name: ${b.legal_name}`,
    b.trade_name && `Trade name: ${b.trade_name}`,
    b.domain && `Website: ${b.domain}`,
    b.phone && `Phone: ${b.phone}`,
    b.email && `Email: ${b.email}`,
    record.hours && `Hours: ${record.hours}`,
  ].filter(Boolean);
  if (facts.length) lines.push(...facts, '');
  if (record.services?.length) lines.push('## Services', ...record.services.map((s) => `- ${s}`), '');
  const areas = [...(record.service_areas?.cities || []), ...(record.service_areas?.zips || [])];
  if (areas.length) lines.push(`Service area: ${areas.join(', ')}`, '');
  if (record.price_anchors?.length) lines.push('## Price anchors', ...record.price_anchors.map((a) => `- ${a.label}: ${money(a.amount_cents)}`), '');
  if (record.voice) lines.push('## Voice', record.voice, '');
  if (record.standing_rules?.length) lines.push('## Standing rules', ...record.standing_rules.map((r, i) => `${i + 1}. ${r}`), '');
  return lines.join('\n').trim();
}
