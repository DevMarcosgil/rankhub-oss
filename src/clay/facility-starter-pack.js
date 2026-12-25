// src/clay/facility-starter-pack.js — Track 4: Brand-Neutral Facility / Church / HOA Starter Pack
// Generalizes the Beattyville pilot (SF1-SF7 preventive schedule, Safety Library slots,
// strict card-only -> needs_bid routing, and board/committee approval gates) with ZERO
// organization logos/marks and ZERO invented prices or due dates.

import { q } from '../db.js';
import { fail, str } from '../crm/store.js';

export const FACILITY_PRESETS = Object.freeze({
  church_assembly: {
    key: 'church_assembly',
    label: 'Church / Assembly Hall',
    approval_body: 'Maintenance Committee / Trustees',
    default_safety_docs: ['Working at Heights', 'Electrical Lockout/Tagout', 'Ladder Safety', 'Hazard Communication', 'Volunteer Orientation'],
  },
  hoa_common_area: {
    key: 'hoa_common_area',
    label: 'HOA / Common Area',
    approval_body: 'HOA Board of Directors',
    default_safety_docs: ['Grounds & Equipment Safety', 'Pool & Chemical Handling', 'Vendor COI Verification', 'Emergency Shutoff Map'],
  },
  commercial_building: {
    key: 'commercial_building',
    label: 'Commercial Building / Office',
    approval_body: 'Property Owner / Facility Manager',
    default_safety_docs: ['Fire & Life Safety Inspection', 'HVAC & Mechanical Safety', 'Roof Access Protocol', 'Vendor COI & W-9 Gate'],
  },
});

export const SF_SCHEDULE_SKELETON = Object.freeze([
  { code: 'SF1', category: 'Site & Grounds', task: 'Drainage, pavement, signage, and exterior lighting inspection' },
  { code: 'SF2', category: 'Building Envelope', task: 'Roof membrane, flashing, gutters, downspouts, and sealants' },
  { code: 'SF3', category: 'HVAC & Mechanical', task: 'Filters, belts, condensate drains, and seasonal tune-up' },
  { code: 'SF4', category: 'Plumbing & Water', task: 'Water heater, shutoff valves, sump/irrigation, and backflow' },
  { code: 'SF5', category: 'Electrical & Backup', task: 'Panel inspection, GFCI testing, and emergency lighting' },
  { code: 'SF6', category: 'Interior & Appliances', task: 'Doors, hardware, restrooms, flooring, and kitchen appliances' },
  { code: 'SF7', category: 'Life Safety & Fire', task: 'Extinguishers, alarms, AED batteries, and egress signage' },
]);

/**
 * Generates a clean, brand-neutral Facility Maintenance starter pack.
 * All prices, assignees, and due months start null so nothing is fabricated.
 */
export function generateFacilityStarterPack({
  preset = 'commercial_building',
  facilityName = '',
  address = '',
  approvalThresholdCents = null,
  strictCardOnlyNeedsBid = true,
  requireSafetyChecklist = true,
} = {}) {
  const meta = FACILITY_PRESETS[String(preset || '').toLowerCase()];
  if (!meta) fail(400, 'preset must be church_assembly, hoa_common_area, or commercial_building');
  const cleanName = str(facilityName || '', 160).trim();
  if (!cleanName) fail(400, 'facilityName is required');

  const threshold =
    approvalThresholdCents == null || approvalThresholdCents === ''
      ? null
      : Math.max(0, Math.round(Number(approvalThresholdCents)));

  const cards = SF_SCHEDULE_SKELETON.map((c) => ({
    ...c,
    assigned_to: null,
    due_month: null,
    unit_price_cents: null,
    routing_status: strictCardOnlyNeedsBid ? 'needs_bid' : 'open',
  }));

  return {
    preset: meta.key,
    preset_label: meta.label,
    facility_name: cleanName,
    address: str(address || '', 240).trim(),
    approval_body: meta.approval_body,
    approval_threshold_cents: threshold,
    strict_card_only_needs_bid: Boolean(strictCardOnlyNeedsBid),
    require_safety_checklist: Boolean(requireSafetyChecklist),
    cards,
    safety_library_slots: meta.default_safety_docs.map((title) => ({ title, verified: false })),
  };
}

export async function saveFacilityStarterPack(scope, input = {}) {
  const { workspaceId, projectId, userId = null } = scope || {};
  if (!workspaceId || !projectId) fail(400, 'Workspace and project scope are required');
  const pack = generateFacilityStarterPack(input);

  await q(
    `INSERT INTO clay_facility_pack_instances
      (workspace_id, project_id, preset, facility_name, address_line, approval_threshold_cents, strict_card_only_needs_bid, require_safety_checklist, pack_json, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      workspaceId, projectId, pack.preset, pack.facility_name, pack.address,
      pack.approval_threshold_cents, pack.strict_card_only_needs_bid ? 1 : 0,
      pack.require_safety_checklist ? 1 : 0, JSON.stringify(pack), userId,
    ],
  );
  return pack;
}
