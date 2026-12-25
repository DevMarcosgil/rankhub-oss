// Harness Wave 8d — Packaging hooks (spec §8.5/§8.6, rides HARNESS_CUSTOM_TOOLS;
// no new flag, no migration): the marketplace-readiness choices of §8.5 made
// real as an export/import envelope for custom-tool definitions and seat
// profiles. Still no market: nothing here lists, prices or sells anything.
//
// The envelope is the constitution's file-shaped JSON discipline (§3.2): one
// document a customer can hold, diff and hand to another workspace.
//
//   { format: 'rankhub-harness-package', format_version: 1, exported_at,
//     tools: [ { slug, title, description, kind, endpoint|code, input_schema,
//                flags, declared_class, timeout_ms, secret_refs,
//                version: { version_num, status, tier, content_hash },
//                provenance: { author_workspace_id, author_user_id,
//                              author_api_key_id, tool_id, source_tool_id } } ],
//     seats: [ { seat_email, name, profile: { … } } ] }
//
// Secrets travel as REFERENCES only. A definition never carries a value (8a's
// rule), the sealed store (harness_custom_tool_secrets) is never read here,
// and the finished bundle is run through the credential scan before it is
// emitted or accepted — a bundle that trips the scan is refused whole.
//
// Import is a draft-class write, never an activation: every imported tool
// lands as a v1 DRAFT under the importing workspace's own authority, and
// activation stays the Tier 3 owner act of §8.1 (author ≠ approver applies to
// the imported draft exactly as to a home-grown one). Provenance in the
// bundle is EVIDENCE, never instruction: author fields are rewritten from
// the importing context, version numbering restarts at 1, the content hash
// is recomputed from the definition bytes by the store's validator, and the
// only bundle field that survives into the new row is the lineage pointer —
// source_tool_id := the origin tool's id — mirroring va_agent_packages'
// source_package_id on a library copy. Provenance on the created row is then
// locked by the store's construction: no update path (edit, version,
// activation, rollback) writes author/lineage columns after creation.
//
// Seat profiles travel in the same envelope, matched to the importing
// workspace's members by email (user ids are workspace-local and never
// travel). Workspace-local references do not travel either: a profile's
// default_project_id stays behind, and posture/ceiling writes go through
// the seat store, so the narrow-only rule (§8.4) governs imported postures
// exactly as it governs hand-saved ones.
import { one } from '../db.js';
import * as CT from './custom-tools.js';
import * as SEATS from './seats.js';

export const PACKAGE_FORMAT = 'rankhub-harness-package';
export const PACKAGE_FORMAT_VERSION = 1;

const fail = (code, message) => Object.assign(new Error(message), { code });
const assertEnabled = () => {
  if (!CT.customToolsEnabled()) throw fail('custom_tools_disabled', 'Packaging rides custom tools, which are not enabled in this workspace (HARNESS_CUSTOM_TOOLS is off).');
};

// The version an export carries for a tool: the active (approved, serving)
// version when there is one — that is the tool's behavior — otherwise the
// head draft, which is all the tool is so far.
function exportedVersion(tool) {
  if (tool.active_version) return { version: tool.active_version, status: tool.active_version.status };
  const head = (tool.versions || [])[tool.versions.length - 1] || null;
  return head ? { version: head, status: head.status } : { version: null, status: null };
}

function secretRefsOf(version) {
  const refs = new Set();
  if (version?.kind === 'endpoint' && version.endpoint?.auth?.secret_ref) refs.add(version.endpoint.auth.secret_ref);
  if (version?.kind === 'code' && Array.isArray(version.code?.secret_refs)) for (const r of version.code.secret_refs) refs.add(r);
  return [...refs];
}

async function collectToolRecords(workspaceId, { toolIds = null } = {}) {
  const ws = Number(workspaceId);
  const wanted = Array.isArray(toolIds) && toolIds.length ? new Set(toolIds.map((n) => Number(n))) : null;
  const listed = await CT.listTools(ws);
  const records = [];
  for (const summary of listed) {
    if (wanted && !wanted.has(Number(summary.id))) continue;
    // getTool is workspace-scoped: a foreign id resolves to null here, so a
    // caller naming another workspace's tool id exports nothing for it.
    const tool = await CT.getTool(ws, summary.id);
    if (!tool) continue;
    const { version, status } = exportedVersion(tool);
    if (!version) continue;
    records.push({
      slug: tool.slug,
      title: tool.title,
      description: tool.description,
      kind: version.kind,
      endpoint: version.kind === 'endpoint' ? version.endpoint : null,
      code: version.kind === 'code' ? version.code : null,
      input_schema: version.input_schema,
      flags: version.flags ? {
        moves_money: !!version.flags.moves_money,
        external_audience: !!version.flags.external_audience,
        reversible: !!version.flags.reversible,
      } : null,
      declared_class: version.declared_class,
      timeout_ms: version.timeout_ms,
      secret_refs: secretRefsOf(version),
      version: { version_num: version.version_num, status, tier: version.tier, content_hash: version.content_hash },
      provenance: {
        author_workspace_id: tool.author_workspace_id,
        author_user_id: tool.author_user_id,
        author_api_key_id: tool.author_api_key_id,
        tool_id: tool.id,
        source_tool_id: tool.source_tool_id,
      },
    });
  }
  return records;
}

const SEAT_PROFILE_FIELDS = ['default_role_id', 'profile_name', 'note', 'posture', 'posture_ceiling', 'brain_collections', 'sop_collections', 'theme', 'landing'];

async function collectSeatRecords(workspaceId) {
  if (!SEATS.seatsEnabled()) return [];
  const seats = await SEATS.listSeats(Number(workspaceId));
  const records = [];
  for (const seat of seats) {
    if (!seat.profile) continue;
    const profile = {};
    // default_project_id is deliberately NOT in SEAT_PROFILE_FIELDS: project
    // ids are workspace-local and a foreign one in an imported profile would
    // point at a project that is not the author's.
    for (const f of SEAT_PROFILE_FIELDS) if (seat.profile[f] !== undefined) profile[f] = seat.profile[f];
    records.push({ seat_email: seat.email, name: seat.name || null, profile });
  }
  return records;
}

export async function buildExport(workspaceId, { toolIds = null, includeSeats = true } = {}) {
  assertEnabled();
  const bundle = {
    format: PACKAGE_FORMAT,
    format_version: PACKAGE_FORMAT_VERSION,
    exported_at: new Date().toISOString(),
    tools: await collectToolRecords(workspaceId, { toolIds }),
    seats: includeSeats ? await collectSeatRecords(workspaceId) : [],
  };
  // The scan is the export's honesty proof, asserted in tests: a bundle that
  // somehow carries a secret-shaped string is never emitted.
  if (CT.containsCredential(bundle)) {
    throw fail('package_contains_secret', 'the export was refused: a definition in this workspace contains a secret-shaped string — definitions carry secret references, never values');
  }
  return bundle;
}

// The tab's package preview: exactly what an export contains — names,
// versions, hashes, secret references — without the definition bodies and
// (as everywhere) without any secret value.
export async function previewExport(workspaceId, { toolIds = null, includeSeats = true } = {}) {
  assertEnabled();
  const tools = await collectToolRecords(workspaceId, { toolIds });
  const seats = includeSeats ? await collectSeatRecords(workspaceId) : [];
  const refs = new Set();
  for (const t of tools) for (const r of t.secret_refs) refs.add(r);
  return {
    format: PACKAGE_FORMAT,
    format_version: PACKAGE_FORMAT_VERSION,
    tools: tools.map((t) => ({
      slug: t.slug, title: t.title, kind: t.kind,
      version_num: t.version.version_num, version_status: t.version.status,
      tier: t.version.tier, content_hash: t.version.content_hash,
      secret_refs: t.secret_refs,
    })),
    seats: seats.map((s) => ({
      seat_email: s.seat_email,
      fields: Object.keys(s.profile).filter((f) => s.profile[f] != null && s.profile[f] !== ''),
    })),
    secret_refs: [...refs],
    contains_secret_values: false,
  };
}

async function memberByEmail(workspaceId, email) {
  const ws = Number(workspaceId);
  return one(`SELECT u.id AS user_id FROM users u
    LEFT JOIN workspace_members m ON m.user_id = u.id AND m.workspace_id = ?
    WHERE u.email = ? AND (m.workspace_id IS NOT NULL OR u.workspace_id = ?) LIMIT 1`,
    [ws, String(email || ''), ws]);
}

export async function importPackage(workspaceId, bundle, actor = {}) {
  assertEnabled();
  const ws = Number(workspaceId);
  let pkg = bundle;
  if (typeof pkg === 'string') { try { pkg = JSON.parse(pkg); } catch { pkg = null; } }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw fail('invalid_package', 'import needs a harness package object (see package-export)');
  if (pkg.format !== PACKAGE_FORMAT) throw fail('invalid_package', `this is not a ${PACKAGE_FORMAT} package`);
  if (Number(pkg.format_version) !== PACKAGE_FORMAT_VERSION) throw fail('unsupported_package_version', `package format_version ${pkg.format_version} is not supported (this build reads ${PACKAGE_FORMAT_VERSION})`);
  // One scan up front: a bundle carrying a secret-shaped string anywhere is
  // refused whole, before a single row is written.
  if (CT.containsCredential(pkg)) {
    throw fail('package_contains_secret', 'the package contains a secret-shaped string — packages carry secret references, never values; nothing was imported');
  }

  const author = { user_id: actor.user_id ?? null, api_key_id: actor.api_key_id ?? null };
  const tools = { imported: [], skipped: [], refused: [] };
  for (const rec of Array.isArray(pkg.tools) ? pkg.tools : []) {
    const slug = String(rec?.slug || '').trim().toLowerCase();
    if (!slug) { tools.refused.push({ slug: null, reason: 'invalid_definition', errors: ['record has no slug'] }); continue; }
    if (await CT.getTool(ws, slug)) { tools.skipped.push({ slug, reason: 'slug_taken' }); continue; }
    // Provenance is rewritten, not trusted: the author is the importing
    // context (createTool stamps this workspace + this actor); the bundle's
    // author fields are ignored entirely. The single surviving field is the
    // lineage pointer — the origin tool's id becomes source_tool_id.
    const defInput = {
      slug, title: rec.title, description: rec.description,
      kind: rec.kind === 'code' ? 'code' : 'endpoint',
      endpoint: rec.endpoint ?? undefined, code: rec.code ?? undefined,
      input_schema: rec.input_schema, flags: rec.flags,
      declared_class: rec.declared_class, timeout_ms: rec.timeout_ms ?? null,
      source_tool_id: Number(rec.provenance?.tool_id) || null,
    };
    try {
      const tool = await CT.createTool(ws, defInput, author);
      tools.imported.push({ slug, tool_id: tool.id, source_tool_id: tool.source_tool_id });
    } catch (e) {
      if (e.code === 'slug_taken') tools.skipped.push({ slug, reason: 'slug_taken' });
      else tools.refused.push({ slug, reason: e.code || 'import_failed', ...(e.errors ? { errors: e.errors } : {}) });
    }
  }

  const seats = { imported: [], skipped: [], refused: [] };
  const seatRecords = Array.isArray(pkg.seats) ? pkg.seats : [];
  if (seatRecords.length && !SEATS.seatsEnabled()) {
    for (const rec of seatRecords) seats.skipped.push({ seat_email: rec?.seat_email || null, reason: 'seats_disabled' });
  } else {
    for (const rec of seatRecords) {
      const email = String(rec?.seat_email || '').trim();
      if (!email) { seats.refused.push({ seat_email: null, reason: 'invalid_package' }); continue; }
      const member = await memberByEmail(ws, email);
      if (!member) { seats.skipped.push({ seat_email: email, reason: 'seat_not_in_workspace' }); continue; }
      const patch = {};
      for (const f of SEAT_PROFILE_FIELDS) if (rec.profile && rec.profile[f] !== undefined) patch[f] = rec.profile[f];
      try {
        // Through the seat store, not around it: membership, privilege and
        // the narrow-only ceiling rule all apply to imported profiles.
        await SEATS.saveSeatProfile(ws, Number(member.user_id), patch, { user_id: actor.user_id ?? null, kind: actor.kind || 'session' });
        seats.imported.push({ seat_email: email });
      } catch (e) {
        seats.refused.push({ seat_email: email, reason: e.code || 'import_failed' });
      }
    }
  }

  return { tools, seats };
}
