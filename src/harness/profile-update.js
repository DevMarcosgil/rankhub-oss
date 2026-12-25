// Business profile updates (the constitution write path): the constitution module
// (src/harness/constitution.js) is the store; this module is the governed way an
// API/MCP caller changes it. The owner-maintained principle is unchanged — a key's
// write NEVER lands on its own: proposeProfileUpdate files it as a Tier 3 proposal
// in the owner approval queue (payload kind 'tool', the sop-propose pattern), and
// only the owner's approval — re-entering the harness/profile-update handler under
// the approval marker — or a direct owner session runs applyProfileUpdate.
//
// The patch language is deliberately small and strict, because the constitution is
// the business's identity record:
//   business:       partial object over the six identity fields (name, legal_name,
//                   trade_name, domain, phone, email). A null/empty value clears.
//   services:       upsert by name (case-insensitive): an existing name updates in
//                   place, a new name appends. Entries are names (a string, or an
//                   object carrying only `name`) — a price on a service entry is
//                   refused (price_not_allowed): priced offerings live in the CRM
//                   catalog / price anchors, never inside a service name.
//   services_remove: names to drop (absent names are a no-op).
//   service_areas:  { cities?, zips? } — each provided list replaces.
//   greeting / voice / hours: replacement strings.
//   standing_rules / price_anchors: replacement lists (anchors are {label,
//                   amount_cents} — the constitution's own priced reference points,
//                   a different thing from a price smuggled into a service entry).
// Anything else — an unknown top-level field, an unknown business key, an unknown
// key on a service/anchor entry — is refused (unknown_field) and writes nothing.
import { getConstitution, saveConstitution } from './constitution.js';
import { queueApproval } from './policy.js';

export const PROFILE_BUSINESS_FIELDS = ['name', 'legal_name', 'trade_name', 'domain', 'phone', 'email'];
export const PROFILE_PATCH_FIELDS = ['business', 'services', 'services_remove', 'service_areas', 'greeting', 'voice', 'standing_rules', 'hours', 'price_anchors'];
const PRICE_KEYS = ['price', 'price_cents', 'price_usd', 'amount', 'amount_cents', 'amount_usd', 'rate', 'cost', 'cost_cents', 'fee'];

const fail = (code, statusCode, message, extra = {}) => Object.assign(new Error(message), { code, statusCode, ...extra });
const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const nameKey = (s) => String(s || '').trim().toLowerCase();

function serviceName(entry) {
  if (typeof entry === 'string') return entry.trim();
  if (isPlainObject(entry)) {
    for (const k of Object.keys(entry)) {
      if (PRICE_KEYS.includes(k)) {
        throw fail('price_not_allowed', 422, `Service '${entry.name || ''}' carries '${k}': prices do not belong inside a service entry. Priced offerings live in the CRM catalog and the constitution's price_anchors.`);
      }
      if (k !== 'name') throw fail('unknown_field', 400, `Unknown service entry field '${k}'. A service entry is a name (plus nothing else).`, { field: k });
    }
    return String(entry.name || '').trim();
  }
  throw fail('invalid_patch', 400, 'Each service entry must be a name string or an object with only a name.');
}

function stringList(v, field, { maxItems = 120, maxLen = 300 } = {}) {
  if (!Array.isArray(v)) throw fail('invalid_patch', 400, `'${field}' must be an array.`);
  return v.map((s) => String(s ?? '').trim().slice(0, maxLen)).filter(Boolean).slice(0, maxItems);
}

// Pure: validate + normalize a raw patch. Returns { patch, facts } where patch is
// the canonical shape applyProfilePatch consumes and facts are the owner-facing
// summary lines for the approval queue. Throws a coded error on any refusal.
export function normalizeProfilePatch(raw) {
  if (!isPlainObject(raw)) throw fail('invalid_patch', 400, 'A profile update needs a patch object (business / services / service_areas / …).');
  for (const k of Object.keys(raw)) {
    if (!PROFILE_PATCH_FIELDS.includes(k)) {
      throw fail('unknown_field', 400, `Unknown profile field '${k}'. Writable fields: ${PROFILE_PATCH_FIELDS.join(', ')}.`, { field: k });
    }
  }
  const patch = {};
  const facts = [];
  if (raw.business !== undefined) {
    if (!isPlainObject(raw.business)) throw fail('invalid_patch', 400, "'business' must be an object of identity fields.");
    const business = {};
    for (const [k, v] of Object.entries(raw.business)) {
      if (!PROFILE_BUSINESS_FIELDS.includes(k)) {
        throw fail('unknown_field', 400, `Unknown business field '${k}'. Writable business fields: ${PROFILE_BUSINESS_FIELDS.join(', ')}.`, { field: k });
      }
      business[k] = v == null ? null : String(v).trim().slice(0, 300) || null;
      facts.push(`Business ${k} → ${business[k] ?? '(cleared)'}`);
    }
    if (Object.keys(business).length) patch.business = business;
  }
  if (raw.services !== undefined) {
    if (!Array.isArray(raw.services)) throw fail('invalid_patch', 400, "'services' must be an array of service names.");
    const names = raw.services.map(serviceName).filter(Boolean).slice(0, 60);
    patch.services = names;
    if (names.length) facts.push(`Services upsert: ${names.join('; ')}`);
  }
  if (raw.services_remove !== undefined) {
    const names = stringList(raw.services_remove, 'services_remove', { maxLen: 200 });
    patch.services_remove = names;
    if (names.length) facts.push(`Services remove: ${names.join('; ')}`);
  }
  if (raw.service_areas !== undefined) {
    if (!isPlainObject(raw.service_areas)) throw fail('invalid_patch', 400, "'service_areas' must be an object ({ cities, zips }).");
    const areas = {};
    for (const [k, v] of Object.entries(raw.service_areas)) {
      if (!['cities', 'zips'].includes(k)) throw fail('unknown_field', 400, `Unknown service_areas field '${k}'. Writable: cities, zips.`, { field: k });
      areas[k] = stringList(v, `service_areas.${k}`, { maxItems: k === 'zips' ? 120 : 60, maxLen: k === 'zips' ? 12 : 80 });
      facts.push(`Service area ${k} → ${areas[k].join(', ') || '(cleared)'}`);
    }
    if (Object.keys(areas).length) patch.service_areas = areas;
  }
  for (const k of ['greeting', 'voice', 'hours']) {
    if (raw[k] !== undefined) {
      patch[k] = raw[k] == null ? '' : String(raw[k]).slice(0, 1000);
      facts.push(`${k[0].toUpperCase() + k.slice(1)} → ${patch[k] || '(cleared)'}`);
    }
  }
  if (raw.standing_rules !== undefined) {
    patch.standing_rules = stringList(raw.standing_rules, 'standing_rules', { maxItems: 40, maxLen: 500 });
    facts.push(`Standing rules → ${patch.standing_rules.length} rule(s)`);
  }
  if (raw.price_anchors !== undefined) {
    if (!Array.isArray(raw.price_anchors)) throw fail('invalid_patch', 400, "'price_anchors' must be an array of { label, amount_cents }.");
    patch.price_anchors = raw.price_anchors.map((a) => {
      if (!isPlainObject(a)) throw fail('invalid_patch', 400, 'Each price anchor must be an object { label, amount_cents }.');
      for (const k of Object.keys(a)) {
        if (!['label', 'amount_cents'].includes(k)) throw fail('unknown_field', 400, `Unknown price anchor field '${k}'. Writable: label, amount_cents.`, { field: k });
      }
      const amount = Number(a.amount_cents);
      if (!String(a.label || '').trim() || !Number.isFinite(amount) || amount < 0) {
        throw fail('invalid_patch', 400, 'Each price anchor needs a label and a non-negative amount_cents.');
      }
      return { label: String(a.label).slice(0, 120), amount_cents: Math.round(amount) };
    }).slice(0, 20);
    facts.push(`Price anchors → ${patch.price_anchors.map((a) => `${a.label} $${(a.amount_cents / 100).toLocaleString('en-US')}`).join('; ') || '(cleared)'}`);
  }
  if (!Object.keys(patch).length) throw fail('invalid_patch', 400, 'The patch is empty: nothing to update.');
  return { patch, facts };
}

// The write itself: merge the normalized patch onto the CURRENT record (seed or
// owner-saved) and save through the constitution module, so the token budget,
// version history and normalization all apply exactly as the owner's UI saves do.
// Returns the profile as re-read from the store after the save (verify-by-effect).
export async function applyProfilePatch(workspaceId, projectId, patch, { userId = null } = {}) {
  const ws = Number(workspaceId);
  const pid = Number(projectId);
  const { record } = await getConstitution(ws, pid); // throws not_found outside the workspace
  const merged = {
    ...record,
    business: { ...(record.business || {}) },
    services: [...(record.services || [])],
    service_areas: { cities: [...(record.service_areas?.cities || [])], zips: [...(record.service_areas?.zips || [])] },
    price_anchors: [...(record.price_anchors || [])],
    standing_rules: [...(record.standing_rules || [])],
  };
  if (patch.business) Object.assign(merged.business, patch.business);
  if (patch.services_remove?.length) {
    const drop = new Set(patch.services_remove.map(nameKey));
    merged.services = merged.services.filter((s) => !drop.has(nameKey(s)));
  }
  if (patch.services?.length) {
    for (const name of patch.services) {
      const idx = merged.services.findIndex((s) => nameKey(s) === nameKey(name));
      if (idx >= 0) merged.services[idx] = name; // update by name: identity kept, casing normalized
      else merged.services.push(name);
    }
  }
  if (patch.service_areas) {
    if (patch.service_areas.cities !== undefined) merged.service_areas.cities = patch.service_areas.cities;
    if (patch.service_areas.zips !== undefined) merged.service_areas.zips = patch.service_areas.zips;
  }
  for (const k of ['greeting', 'voice', 'hours']) if (patch[k] !== undefined) merged[k] = patch[k];
  if (patch.standing_rules !== undefined) merged.standing_rules = patch.standing_rules;
  if (patch.price_anchors !== undefined) merged.price_anchors = patch.price_anchors;
  await saveConstitution(ws, pid, merged, { userId });
  const stored = await getConstitution(ws, pid);
  return { record: stored.record, version: stored.version, source: stored.source, updated_at: stored.updated_at };
}

// The proposal path (gateway off, or a module-level caller): file the patch in the
// owner approval queue exactly like proposeSop — payload kind 'tool', so the owner's
// approval re-enters the same dispatch and applies through the profile-update
// handler under the approval marker. The raw (pre-normalization) patch is stored so
// execution re-validates what the owner actually approved.
export async function proposeProfileUpdate(workspaceId, projectId, rawPatch, { requester = {}, facts = [] } = {}) {
  const ws = Number(workspaceId);
  const pid = Number(projectId);
  await getConstitution(ws, pid); // the project must resolve in this workspace before anything queues
  return queueApproval(ws, {
    projectId: pid,
    tool: 'harness/profile-update',
    action: 'update',
    entityRef: `profile:${pid}`,
    payload: {
      kind: 'tool', toolkit: 'harness', slug: 'profile-update',
      args: { project: pid, run: true, action: 'update', params: rawPatch },
    },
    requester,
    tier: 3,
    reason: 'An AI-proposed change to the business profile (constitution) — the profile changes only on the owner\u2019s approval',
    facts: facts.length ? facts : ['Profile update proposed'],
  });
}
