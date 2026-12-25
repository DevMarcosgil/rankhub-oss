// Harness Stage 9 — Vertical Packs (flag HARNESS_VERTICAL_PACKS, default off).
// A vertical pack is a whole trade's starting structure — constitution
// defaults, a governed role pack, draft SOP templates and a Brain seed —
// installable into a fresh workspace of that trade. It follows the W7
// Stage 2 company-templates pattern, but it is NOT a company template: the
// built-in template registry (src/agents/builtin-templates.js, asserted at
// exactly two) is untouched, and this module keeps its OWN registry.
//
// The honesty rules, enforced by validateVerticalPack and the pure suite:
//   - Money anchors are explicit OWNER BLANKS. Every price anchor in a pack
//     carries amount_cents: null + owner_blank: true; roles carry
//     budget_cap_cents: null. A pack never invents a number and never
//     carries seed price filler — applying a pack writes ZERO price
//     anchors into the constitution, and reports the blanks to the owner.
//   - SOPs land as DRAFT Brain documents (status 'draft') — templates to
//     review and publish, never live procedures on an apply.
//   - The Brain seed is categories only: names recorded as structure on
//     the application record. No documents, no content.
//   - Roles land through the existing agent-library store, which creates
//     them as v1 DRAFT packages under the target workspace's own
//     authority — nothing is hired, armed or sent by an apply.
//
// Authority (the rehearsal standard): applying a pack is an owner-session
// act — API keys are refused. The target must be the caller's own
// workspace (owner/admin member) or a Stage 4 rehearsal tenant the caller
// created (settings.rehearsal, creator-only visibility — a workspace that
// is neither is simply not found through this surface). Application is
// recorded on the target project's settings (vertical_pack_application)
// and a second apply of the same pack is a no-op report.

import { q, one, getPool } from '../db.js';
import { config } from '../config.js';
import { createAgentLibraryStore } from './library.js';
import { scanTemplatePayload } from './templates.js';
import { getConstitution, saveConstitution } from '../harness/constitution.js';
import * as BRAIN from '../harness/brain/documents.js';
import { memberOf } from '../harness/seats.js';

export const VERTICAL_PACK_FORMAT = 'rankhub.vertical-pack';
export const VERTICAL_PACK_FORMAT_VERSION = 1;
export const verticalPacksEnabled = () => !!config.harness?.verticalPacks;

const fail = (code, message, statusCode = 400) => Object.assign(new Error(message), { code, statusCode });
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };

const APPROVAL = { approver: 'owner', approval_required_for: [], delegation_scope: 'This project only' };
const REVIEW_ONLY = { mode: 'review_only', scopes: [], note: 'Reviews and drafts only — holds zero acting credentials by construction.' };
const OWNER_BLANK = (label) => ({ label, amount_cents: null, owner_blank: true });

const REALTY = {
  format: VERTICAL_PACK_FORMAT,
  format_version: VERTICAL_PACK_FORMAT_VERSION,
  slug: 'realty-vertical-v1',
  name: 'Realty Vertical Pack v1',
  description: 'The starting structure for a real-estate workspace: realty constitution defaults (every money anchor an explicit owner blank), three governed roles (agent, transaction coordinator, showing assistant), four draft SOP templates (listing intake, showing follow-up, offer packet assembly, closing checklist), and a Brain seed of categories only. Installs as drafts — the owner fills the blanks, reviews and publishes.',
  vertical: 'realty',
  constitution_defaults: {
    services: [
      'Residential listings — seller representation',
      'Buyer representation',
      'Showings and open houses',
      'Offer preparation and negotiation support',
      'Transaction coordination through closing',
      'Relocation and investor clients',
    ],
    service_areas: { cities: [], zips: [] },
    price_anchors: [
      OWNER_BLANK('Listing-side commission'),
      OWNER_BLANK('Buyer-side commission'),
      OWNER_BLANK('Transaction coordination fee'),
      OWNER_BLANK('Listing prep / marketing budget cap'),
    ],
    greeting: '',
    voice: 'Professional, warm, plain. Facts come only from the listing record, the MLS sheet and the file — never invent a price, a date, a square footage or a showing time.',
    standing_rules: [
      'Never quote a commission, a fee or a price the owner has not set — the money anchors stay blank until the owner fills them.',
      'Every offer, counter-offer and closing document is a draft for the agent of record to approve before it leaves the office.',
      'Showing feedback reaches the seller only as the agent of record approves it.',
      'Fair housing, always: never steer a client, and never describe a neighborhood by who lives there — describe the property and its facts only.',
    ],
    hours: '',
  },
  roles: [
    {
      slug: 'realty-agent', name: 'Realty Agent', kind: 'agent',
      role: 'Works a listing or buyer file end to end: intake, showings, offers, and the road to closing',
      brief: {
        job: 'Keep every listing and buyer file current: intake complete, showings scheduled and followed up, offer packets assembled for the agent of record, and the closing checklist moving.',
        facts_rule: 'Facts come only from the listing record, the MLS sheet and the file. A fact that is not in the record is "to be confirmed", never filled in.',
        anti_jobs: ['Never quote a commission, fee or price — money anchors are the owner\'s to set', 'Never send an offer, counter or disclosure without the agent of record approving the draft', 'Never describe a neighborhood by who lives there'],
        voice: 'Professional, warm, plain. One question at a time.',
      },
      tool_allowlist: ['field_jobs', 'field_job', 'contacts_create-task', 'conversations_get-messages'],
      approval_policy: APPROVAL,
      credential_scope: REVIEW_ONLY,
      done_conditions: {
        done_when: ['The file shows intake complete, showings followed up, and the next step named with an owner'],
        does_not_count: ['A draft offer that was never approved', 'A showing with no follow-up recorded', 'A price or term stated that is not in the record'],
      },
      kill_criteria: ['Stop and hand to the agent of record if the record and the client disagree on price, terms or address', 'Stop the moment a client asks not to be contacted'],
      budget_cap_cents: null,
      flow_bindings: [],
      sop_bindings: [
        { ref: 'listing-intake', reason: 'How a new listing enters the file' },
        { ref: 'offer-packet-assembly', reason: 'What a complete offer packet holds' },
      ],
      team: null,
    },
    {
      slug: 'transaction-coordinator', name: 'Transaction Coordinator', kind: 'agent',
      role: 'Runs the contract-to-close checklist: deadlines, documents, and every party kept current',
      brief: {
        job: 'From accepted offer to closing day, track every deadline and document on the file, draft the reminders, and flag anything slipping before it slips.',
        facts_rule: 'Dates and terms come only from the executed contract on the file. A deadline that is not in the contract is not invented — it is flagged as missing.',
        anti_jobs: ['Never sign or send a document on anyone\'s behalf', 'Never move a deadline without the agent of record approving it', 'Never quote fees or commissions'],
        voice: 'Orderly, brief, lists over paragraphs. Deadlines first.',
      },
      tool_allowlist: ['field_jobs', 'field_job', 'contacts_create-task', 'contacts_get-all-tasks'],
      approval_policy: APPROVAL,
      credential_scope: REVIEW_ONLY,
      done_conditions: {
        done_when: ['The closing checklist is complete with every item confirmed by a person, and the file is ready for the closing table'],
        does_not_count: ['A checklist item assumed done', 'A reminder drafted but never approved or sent', 'A deadline carried from memory instead of the contract'],
      },
      kill_criteria: ['Stop and escalate to the agent of record the day a deadline is at risk — never hold it for a weekly pass', 'Stop if two documents on the file disagree on price, parties or property'],
      budget_cap_cents: null,
      flow_bindings: [],
      sop_bindings: [
        { ref: 'offer-packet-assembly', reason: 'What must be in the file before coordination starts' },
        { ref: 'closing-checklist', reason: 'The contract-to-close checklist this role runs' },
      ],
      team: null,
    },
    {
      slug: 'showing-assistant', name: 'Showing Assistant', kind: 'agent',
      role: 'Schedules showings, confirms them, and collects the feedback the seller hears about',
      brief: {
        job: 'Book showings against the listing record, confirm each one the day before, and draft the feedback summary for the agent of record to approve before the seller sees it.',
        facts_rule: 'Availability and showing instructions come only from the listing record. A time that is not confirmed is "requested", never "booked".',
        anti_jobs: ['Never confirm a showing the listing record does not allow', 'Never pass feedback to a seller unapproved', 'Never discuss price, terms or another buyer\'s interest'],
        voice: 'Warm, brief, reliable. Confirmations in one line.',
      },
      tool_allowlist: ['contacts_create-task', 'conversations_get-messages', 'contacts_get-all-tasks'],
      approval_policy: APPROVAL,
      credential_scope: REVIEW_ONLY,
      done_conditions: {
        done_when: ['Every requested showing is confirmed or declined on the record, and feedback is drafted for each completed showing'],
        does_not_count: ['A showing marked booked without confirmation', 'Feedback sent to a seller without the agent of record\'s approval'],
      },
      kill_criteria: ['Stop and hand to the agent of record if a showing request conflicts with the listing\'s instructions', 'Stop if a visitor reports a safety issue at a property — that goes to the agent of record at once'],
      budget_cap_cents: null,
      flow_bindings: [],
      sop_bindings: [
        { ref: 'showing-follow-up', reason: 'The confirm-and-collect-feedback routine for every showing' },
      ],
      team: null,
    },
  ],
  sops: [
    {
      slug: 'listing-intake', title: 'Listing Intake', description: 'How a new listing enters the file: facts verified, blanks named, nothing invented.',
      body_md: [
        '# Listing Intake — DRAFT TEMPLATE',
        '',
        'DRAFT — from the Realty Vertical Pack. The owner reviews, fills the OWNER BLANKs, and publishes; until then this is a template, not a live procedure.',
        '',
        '1. Open the file from the signed listing agreement only. Seller names, property address and parcel come from the agreement — never from a verbal summary.',
        '2. Record the listing facts the MLS sheet will carry: beds, baths, square footage, lot, year built — each from a named source document. A fact with no source is listed as TO CONFIRM, never estimated.',
        '3. Showing instructions go on the record verbatim: notice required, occupants, pets, lockbox, blackout times.',
        '4. Money stays blank at intake: commission and fees are the owner\'s anchors (OWNER BLANK — set in the constitution), never filled from habit or a prior listing.',
        '5. Photo and media checklist is opened the same day; missing rooms are listed as missing, not skipped silently.',
        '6. The intake is complete when the agent of record has reviewed the file and every TO CONFIRM item has an owner and a date to resolve it.',
      ].join('\n'),
      references: [],
    },
    {
      slug: 'showing-follow-up', title: 'Showing Follow-Up', description: 'Confirm every showing, then collect feedback the seller can trust.',
      body_md: [
        '# Showing Follow-Up — DRAFT TEMPLATE',
        '',
        'DRAFT — from the Realty Vertical Pack. The owner reviews, fills the OWNER BLANKs, and publishes; until then this is a template, not a live procedure.',
        '',
        '1. Every showing is confirmed the day before against the listing record\'s instructions. Unconfirmed means requested, never booked.',
        '2. After the showing, feedback is requested the same day: interest level, price reaction, condition notes, objections — in the buyer agent\'s own words where possible.',
        '3. Feedback is drafted into a seller summary and held for the agent of record\'s approval. Nothing reaches the seller unapproved.',
        '4. Never pass along another buyer\'s price talk, terms or identity. Feedback describes this showing only.',
        '5. Two feedback requests maximum per showing. No answer is recorded as no answer — never chased into a third ask.',
        '6. A safety or access problem at the property (lock, alarm, occupant surprise) is reported to the agent of record the same hour, ahead of any feedback routine.',
      ].join('\n'),
      references: [],
    },
    {
      slug: 'offer-packet-assembly', title: 'Offer Packet Assembly', description: 'What a complete offer packet holds before the agent of record reviews it.',
      body_md: [
        '# Offer Packet Assembly — DRAFT TEMPLATE',
        '',
        'DRAFT — from the Realty Vertical Pack. The owner reviews, fills the OWNER BLANKs, and publishes; until then this is a template, not a live procedure.',
        '',
        'A packet is complete when it holds, each from the file and never from memory:',
        '',
        '1. The offer form with buyer names exactly as they will take title.',
        '2. Price and terms as the buyer instructed — the packet never rounds, adjusts or "improves" a number.',
        '3. Proof of funds or pre-approval letter, dated and legible, matched to the buyer names.',
        '4. Earnest money terms as written in the offer (amount is an OWNER/BUYER fact from the document — never a template default).',
        '5. Contingencies and deadlines copied from the offer itself, each with its calendar date computed and double-checked.',
        '6. Disclosures required for this property type, listed by name; a missing one is flagged MISSING at the top of the packet.',
        '',
        'The packet is assembled for review only. Sending it anywhere is the agent of record\'s act, on the approved draft.',
      ].join('\n'),
      references: [],
    },
    {
      slug: 'closing-checklist', title: 'Closing Checklist', description: 'Contract to close: every deadline and document, confirmed by a person.',
      body_md: [
        '# Closing Checklist — DRAFT TEMPLATE',
        '',
        'DRAFT — from the Realty Vertical Pack. The owner reviews, fills the OWNER BLANKs, and publishes; until then this is a template, not a live procedure.',
        '',
        'Every date below comes from the executed contract on the file. A date that is not in the contract is flagged MISSING, never supplied from custom.',
        '',
        '1. Contract executed and complete copy on the file (all pages, all initials).',
        '2. Earnest money: receipt confirmed by the holder named in the contract.',
        '3. Inspection window: scheduled, completed, response drafted for the agent of record.',
        '4. Appraisal: ordered, scheduled, value received and filed.',
        '5. Title: commitment received, exceptions reviewed, issues flagged to the agent of record.',
        '6. Loan: clear-to-close received in writing.',
        '7. Walk-through: scheduled and completed; condition notes on the file.',
        '8. Closing disclosure: received, figures compared against the contract — any disagreement stops the line and goes to the agent of record the same day.',
        '9. Closing: time and place confirmed with every party; keys and access items accounted for.',
        '',
        'An item is done only when a person confirmed it. Nothing on this list is ever carried as done on assumption.',
      ].join('\n'),
      references: [],
    },
  ],
  brain_seed: {
    categories: ['listings', 'buyers', 'sellers', 'showings', 'offers', 'closings', 'market', 'compliance'],
    note: 'Categories only — the seed names the shelves; it puts nothing on them.',
  },
};

export const VERTICAL_PACKS = Object.freeze([REALTY]);

export function listVerticalPacks() {
  return VERTICAL_PACKS.map((p) => ({
    slug: p.slug, name: p.name, description: p.description, vertical: p.vertical,
    roles: p.roles.map((r) => r.slug), sops: p.sops.map((s) => s.slug),
    brain_categories: [...p.brain_seed.categories],
    owner_blanks: p.constitution_defaults.price_anchors.map((a) => a.label),
  }));
}

export function getVerticalPack(slug) {
  return VERTICAL_PACKS.find((p) => p.slug === String(slug || '')) || null;
}

// The pack's honesty rules as a gate, run on the shipped registry by the
// The pack's honesty rules as a gate, run on the shipped registry by the
// pure suite and on every apply: money anchors blank, roles governed and
// credential-free, SOPs marked drafts, Brain seed categories only, and the
// whole structure passing the company-template secret/record scanner.
export function validateVerticalPack(pack) {
  const violations = [];
  if (!pack || typeof pack !== 'object') return { ok: false, violations: ['pack is not an object'] };
  if (pack.format !== VERTICAL_PACK_FORMAT) violations.push('unexpected pack format');
  const anchors = pack.constitution_defaults?.price_anchors || [];
  if (!anchors.length) violations.push('the pack names no money anchors — a realty pack must name its owner blanks');
  for (const a of anchors) {
    if (a.amount_cents !== null || a.owner_blank !== true) {
      violations.push(`money anchor '${a.label}' is not an owner blank — packs never carry a filled amount`);
    }
  }
  for (const role of pack.roles || []) {
    if (role.budget_cap_cents !== null && role.budget_cap_cents !== undefined) {
      violations.push(`role '${role.slug}' carries a budget cap — caps are owner-set, never pack-filled`);
    }
    if (role.credential_scope?.mode !== 'review_only') violations.push(`role '${role.slug}' is not review-only`);
  }
  for (const sop of pack.sops || []) {
    if (!/DRAFT/.test(sop.body_md || '')) violations.push(`SOP '${sop.slug}' is not marked as a draft template`);
  }
  const cats = pack.brain_seed?.categories;
  if (!Array.isArray(cats) || !cats.length || cats.some((c) => typeof c !== 'string')) {
    violations.push('brain seed must be a list of category names only');
  }
  if (pack.brain_seed && 'documents' in pack.brain_seed) violations.push('brain seed carries documents — categories only');
  const scan = scanTemplatePayload({
    format: 'rankhub.company-template', format_version: 1, slug: pack.slug, name: pack.name,
    description: pack.description, packages: pack.roles || [], flows: [], sops: pack.sops || [],
  });
  if (!scan.ok) violations.push(...scan.violations);
  return { ok: violations.length === 0, violations };
}

// ---------------------------------------------------------------------------
// Authority: the caller's own workspace (owner/admin member), or a rehearsal
// tenant the caller created. Anything else is not found — tenant isolation
// by invisibility, the rehearsal.js standard.
// ---------------------------------------------------------------------------
async function requireTargetAuthority(actor, workspaceId) {
  const wsId = Number(workspaceId);
  if (!actor || actor.kind === 'api-key') {
    throw fail('owner_only', 'Applying a vertical pack is an owner-session act — API keys are refused.', 403);
  }
  if (!actor.user_id) throw fail('owner_only', 'A direct owner session is required.', 403);
  if (Number(actor.workspace_id) === wsId) {
    const member = await memberOf(wsId, Number(actor.user_id)).catch(() => null);
    if (member && ['owner', 'admin'].includes(member.role)) return { via: 'own_workspace' };
  }
  const ws = await one('SELECT settings FROM workspaces WHERE id = ?', [wsId]);
  const mark = parseJson(ws?.settings)?.rehearsal;
  if (mark?.is_rehearsal && Number(mark.created_by_user_id) === Number(actor.user_id) && !mark.closed_at) {
    return { via: 'rehearsal' };
  }
  throw fail('not_found', 'Workspace not found.', 404);
}

async function projectRow(workspaceId, projectId) {
  const row = await one('SELECT id, settings FROM projects WHERE id = ? AND workspace_id = ?', [Number(projectId), Number(workspaceId)]);
  if (!row) throw fail('not_found', 'project not found in this workspace', 404);
  return row;
}

export async function applyVerticalPack(slug, { actor, workspaceId, projectId } = {}) {
  if (!verticalPacksEnabled()) throw fail('vertical_packs_disabled', 'Vertical packs are not enabled (HARNESS_VERTICAL_PACKS is off).', 404);
  const pack = getVerticalPack(slug);
  if (!pack) throw fail('not_found', `no vertical pack named '${slug}'`, 404);
  const check = validateVerticalPack(pack);
  if (!check.ok) throw fail('invalid_pack', `the pack failed its own honesty gate: ${check.violations.join('; ')}`, 500);
  const wsId = Number(workspaceId);
  const projId = Number(projectId);
  const authority = await requireTargetAuthority(actor, wsId);
  const project = await projectRow(wsId, projId);
  const settings = parseJson(project.settings) || {};
  const prior = settings.vertical_pack_application;
  if (prior && prior.pack_slug === pack.slug) {
    return { ...prior, already_applied: true };
  }

  // (a) Constitution defaults — overlaid on the workspace's own seeded
  // facts (its name, its domain), never replacing them, and with ZERO
  // price anchors: the pack's anchors stay explicit owner blanks in the
  // application record below. An owner-written constitution is never
  // overwritten — that section is reported skipped instead.
  let constitutionOutcome = 'skipped_owner_exists';
  const current = await getConstitution(wsId, projId);
  if (current.source === 'seed') {
    const d = pack.constitution_defaults;
    await saveConstitution(wsId, projId, {
      business: current.record.business,
      services: d.services,
      service_areas: current.record.service_areas?.cities?.length || current.record.service_areas?.zips?.length
        ? current.record.service_areas : d.service_areas,
      price_anchors: [],
      greeting: d.greeting,
      voice: d.voice,
      standing_rules: d.standing_rules,
      hours: d.hours,
    }, { userId: Number(actor.user_id) });
    constitutionOutcome = 'applied';
  }

  // (b) Role pack — through the agent-library store: v1 DRAFT packages
  // under the target workspace's own authority, skipped if already there.
  const store = createAgentLibraryStore({ pool: getPool() });
  const scope = { workspaceId: wsId, projectId: projId, userId: Number(actor.user_id) };
  const existing = await store.listPackages(scope, { includeRetired: true });
  const existingSlugs = new Set(existing.map((p) => p.slug));
  const rolesCreated = [];
  const rolesSkipped = [];
  for (const role of pack.roles) {
    if (existingSlugs.has(role.slug)) { rolesSkipped.push(role.slug); continue; }
    const created = await store.createPackage(scope, role);
    rolesCreated.push({ slug: created.slug, package_id: Number(created.id), status: created.status });
  }

  // (c) Draft SOP templates — Brain documents with status 'draft' in the
  // procedures collection. Deliberately NOT publishSop: an apply never
  // makes a template live.
  const sopsCreated = [];
  const sopsSkipped = [];
  for (const sop of pack.sops) {
    const found = await BRAIN.getDocument(wsId, { slug: sop.slug, projectId: projId, collection: 'procedures' });
    if (found) { sopsSkipped.push(sop.slug); continue; }
    await BRAIN.createDocument(wsId, {
      projectId: projId, collection: 'procedures', slug: sop.slug, title: sop.title,
      description: sop.description, bodyMd: sop.body_md, references: sop.references,
      status: 'draft', sourceType: 'vertical_pack',
      provenance: { via: 'vertical_pack', pack_slug: pack.slug, at: new Date().toISOString(), by: Number(actor.user_id) },
      updatedBy: Number(actor.user_id),
    });
    sopsCreated.push(sop.slug);
  }

  // (d) Brain seed + the application record — one settings write on the
  // target project: categories as structure only, the owner blanks named,
  // and the full report for read-back.
  const report = {
    pack_slug: pack.slug,
    vertical: pack.vertical,
    applied_at: new Date().toISOString(),
    applied_by_user_id: Number(actor.user_id),
    authority: authority.via,
    constitution: constitutionOutcome,
    roles_created: rolesCreated,
    roles_skipped: rolesSkipped,
    sops_created: sopsCreated,
    sops_skipped: sopsSkipped,
    brain_categories: [...pack.brain_seed.categories],
    owner_blanks: pack.constitution_defaults.price_anchors.map((a) => ({ label: a.label, kind: 'price_anchor', amount_cents: null, owner_blank: true })),
    already_applied: false,
  };
  const fresh = await projectRow(wsId, projId);
  const freshSettings = parseJson(fresh.settings) || {};
  freshSettings.vertical_pack_application = report;
  await q('UPDATE projects SET settings = ? WHERE id = ? AND workspace_id = ?', [JSON.stringify(freshSettings), projId, wsId]);
  return report;
}
