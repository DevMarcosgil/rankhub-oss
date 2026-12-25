// Community Facility Maintenance Pilot (configurable via FACILITY_* env vars)
// Guardrails:
// - Zero third-party logos or trademarks.
// - Zero invented prices: unverified jobs keep unit_price_cents: null until verified on site.
// - Strict card-only rule: extra findings always escalate to needs_bid.

export const BEATTYVILLE_FACILITY = Object.freeze({
  projectId: Number(process.env.FACILITY_PROJECT_ID) || 21,
  name: process.env.FACILITY_PILOT_NAME || 'Community Facility Maintenance',
  address: process.env.FACILITY_PILOT_ADDRESS || '',
  publicDomain: process.env.FACILITY_PUBLIC_DOMAIN || 'facility.example.com',
  sourceFolderId: process.env.FACILITY_SOURCE_FOLDER_ID || '',
  sourceFolderReadOnly: true,
  coordinatorPhone: process.env.FACILITY_COORDINATOR_PHONE || '',
  coordinatorEmail: process.env.FACILITY_COORDINATOR_EMAIL || '',
  rules: Object.freeze({
    cardOnlyStrict: true,
    escalationStatus: 'needs_bid',
    safetyGates: ['DC-82', 'DC-85'],
    neverWorkAlone: true,
    noJwMarks: true,
  }),
});

export const BEATTYVILLE_BACKLOG_JOBS = Object.freeze([
  {
    jobId: 373,
    code: '26-01',
    estimateId: 22,
    title: 'Property Walkthrough & Coordination',
    status: 'priced',
    materialsTotalCents: 0,
    planningAllowanceCents: null,
    notes: 'Confirm fixture counts, filter sizes, curb measurements, and mower model on site before purchase.',
    safetyControls: 'Slips/trips awareness; active lot awareness; never work alone.',
    lines: [
      { description: 'Materials determined after property walkthrough (placeholder)', qty: 1, unit: 'LS', unit_price_cents: 0 },
    ],
  },
  {
    jobId: 374,
    code: '26-02',
    estimateId: 23,
    title: 'Concrete Curb Replacement',
    status: 'priced',
    materialsTotalCents: 28736,
    planningAllowanceCents: null,
    notes: 'Remove damaged curb section, form, reinforce with rebar, pour, and seal.',
    safetyControls: 'Silica dust protection (DC-82 / #53), eye protection (#52), gloves/boots (#54), team lift for 80 lb bags.',
    lines: [
      { description: 'Concrete mix, 80 lb bag', qty: 14, unit: 'EA', unit_price_cents: 648 },
      { description: 'Form boards 2x4x8 ft', qty: 4, unit: 'EA', unit_price_cents: 896 },
      { description: 'Rebar 1/2 in x 10 ft', qty: 4, unit: 'EA', unit_price_cents: 1150 },
      { description: 'Gravel base, 0.5 cu ft bag', qty: 10, unit: 'EA', unit_price_cents: 548 },
      { description: 'Form stakes and screws set', qty: 1, unit: 'EA', unit_price_cents: 1800 },
      { description: 'Concrete curing/sealing compound, 1 gal', qty: 1, unit: 'EA', unit_price_cents: 2800 },
      { description: 'Expansion joint material', qty: 1, unit: 'EA', unit_price_cents: 1400 },
    ],
  },
  {
    jobId: 375,
    code: '26-03',
    estimateId: 24,
    title: 'Parking Lot Line Painting',
    status: 'priced',
    materialsTotalCents: 37000,
    planningAllowanceCents: null,
    notes: 'Schedule AFTER 26-06 pressure washing so stripes adhere to clean pavement.',
    safetyControls: 'Active lot traffic cones/control; outdoor ventilation for fumes; eye/skin PPE.',
    lines: [
      { description: 'Traffic striping paint, white, 5 gal', qty: 1, unit: 'EA', unit_price_cents: 18900 },
      { description: 'Traffic striping paint, handicap blue, 1 gal', qty: 1, unit: 'EA', unit_price_cents: 5200 },
      { description: 'Striping machine spray tips', qty: 2, unit: 'EA', unit_price_cents: 1400 },
      { description: "Painter's tape, roll", qty: 3, unit: 'EA', unit_price_cents: 700 },
      { description: 'ADA handicap stencil kit', qty: 1, unit: 'EA', unit_price_cents: 6400 },
      { description: 'Chalk line and marking paint set', qty: 1, unit: 'EA', unit_price_cents: 1600 },
    ],
  },
  {
    jobId: 376,
    code: '26-04',
    estimateId: 25,
    title: 'Shed Algae Removal',
    status: 'priced',
    materialsTotalCents: 8800,
    planningAllowanceCents: null,
    notes: 'Treat algae growth on shed siding and trim, rinse clean.',
    safetyControls: 'Eye/face splash protection (#52), chemical gloves (#54), slip awareness on wet ground, ladder safety (#46).',
    lines: [
      { description: 'Algae and mold remover concentrate, 1 gal', qty: 2, unit: 'EA', unit_price_cents: 2200 },
      { description: 'Pump sprayer, 2 gal', qty: 1, unit: 'EA', unit_price_cents: 1900 },
      { description: 'Scrub brush', qty: 2, unit: 'EA', unit_price_cents: 800 },
      { description: 'Rinse nozzle and hose fittings', qty: 1, unit: 'EA', unit_price_cents: 900 },
    ],
  },
  {
    jobId: 377,
    code: '26-05',
    estimateId: 26,
    title: 'Auditorium Carpet Repair',
    status: 'priced',
    materialsTotalCents: 16200,
    planningAllowanceCents: null,
    notes: 'Cut out damaged sections, patch with matching remnant, seam-seal and roll.',
    safetyControls: 'Cut-resistant handling around carpet knife; adhesive ventilation; knee protection.',
    lines: [
      { description: 'Carpet seam tape, roll', qty: 1, unit: 'EA', unit_price_cents: 1400 },
      { description: 'Carpet adhesive, 1 qt', qty: 1, unit: 'EA', unit_price_cents: 1600 },
      { description: 'Carpet seam sealer', qty: 1, unit: 'EA', unit_price_cents: 1200 },
      { description: 'Carpet patch material allowance (matching remnant)', qty: 1, unit: 'EA', unit_price_cents: 8500 },
      { description: 'Tack strips, pack', qty: 1, unit: 'EA', unit_price_cents: 1100 },
      { description: 'Carpet seam roller', qty: 1, unit: 'EA', unit_price_cents: 2400 },
    ],
  },
  {
    jobId: 378,
    code: '26-06',
    estimateId: 27,
    title: 'Parking Lot Pressure Washing',
    status: 'priced',
    materialsTotalCents: 10200,
    planningAllowanceCents: null,
    notes: 'Complete BEFORE 26-03 line painting. Clear vehicles and pre-treat oil stains.',
    safetyControls: 'High-pressure wand injection hazard; eye/hearing/boot PPE (#51/#52/#54); wet slip hazard.',
    lines: [
      { description: 'Pressure washer detergent, 1 gal', qty: 2, unit: 'EA', unit_price_cents: 1500 },
      { description: 'Surface cleaner wear parts and tip set', qty: 1, unit: 'EA', unit_price_cents: 2200 },
      { description: 'Fuel, gasoline, 5 gal', qty: 1, unit: 'EA', unit_price_cents: 2000 },
      { description: 'Degreaser concentrate', qty: 1, unit: 'EA', unit_price_cents: 1800 },
      { description: 'Replacement wand tip set', qty: 1, unit: 'EA', unit_price_cents: 1200 },
    ],
  },
  {
    jobId: 379,
    code: '26-07',
    estimateId: 28,
    title: 'Water Meter Cap Adjustment',
    status: 'priced',
    materialsTotalCents: 6896,
    planningAllowanceCents: null,
    notes: 'Raise and level meter box cap flush with grade; pair on same visit with 26-08.',
    safetyControls: 'Hand-digging only near meter/water line; lifting strain awareness; gloves/boots (#54).',
    lines: [
      { description: 'Meter box lid/cap replacement', qty: 1, unit: 'EA', unit_price_cents: 3800 },
      { description: 'Bedding sand, bag', qty: 2, unit: 'EA', unit_price_cents: 550 },
      { description: 'Gravel, 0.5 cu ft bag', qty: 2, unit: 'EA', unit_price_cents: 548 },
      { description: 'Leveling shims and hardware', qty: 1, unit: 'EA', unit_price_cents: 900 },
    ],
  },
  {
    jobId: 380,
    code: '26-08',
    estimateId: 29,
    title: 'Water Meter Erosion Repair',
    status: 'walkthrough_pending_pricing',
    materialsTotalCents: null,
    planningAllowanceCents: 24000,
    notes: 'Stabilize eroded soil around water meter box; pair on same visit with 26-07. Exact material quantities confirmed during 26-01 walkthrough.',
    safetyControls: 'Hand-digging ONLY near water meter/utility line; gloves & boots (#54); DC-82 review.',
    lines: [
      { description: 'Crushed gravel / rip-rap stabilization stone (qty confirmed at walkthrough)', qty: null, unit: 'BAG', unit_price_cents: null },
      { description: 'Landscape / geotextile fabric', qty: null, unit: 'ROLL', unit_price_cents: null },
      { description: 'Topsoil fill & grass seed / straw blanket', qty: null, unit: 'LOT', unit_price_cents: null },
    ],
  },
  {
    jobId: 381,
    code: '26-09',
    estimateId: null,
    title: 'Auditorium Light Replacement',
    status: 'walkthrough_pending_pricing',
    materialsTotalCents: null,
    planningAllowanceCents: 40900,
    notes: 'Replace failed auditorium light fixtures/lamps. Exact fixture count and spec confirmed during 26-01 walkthrough.',
    safetyControls: 'MANDATORY Electrical Lockout/Tagout (#56), DC-85 JHA, qualified volunteers only, stepladder/lift safety (#46).',
    lines: [
      { description: 'Matching auditorium LED fixtures / lamps (count confirmed at walkthrough)', qty: null, unit: 'EA', unit_price_cents: null },
      { description: 'Wire connectors and mounting hardware', qty: null, unit: 'LOT', unit_price_cents: null },
    ],
  },
  {
    jobId: 382,
    code: '26-10',
    estimateId: null,
    title: 'HVAC Filter Replacement',
    status: 'walkthrough_pending_pricing',
    materialsTotalCents: null,
    planningAllowanceCents: 13300,
    notes: 'Replace HVAC air filters across all air handlers. Exact filter sizes and MERV rating confirmed during 26-01 walkthrough.',
    safetyControls: 'Power unit down before opening filter cabinet (#56); dust/lung PPE (#53); stepladder safety (#46) if overhead return.',
    lines: [
      { description: 'Pleated HVAC air filters (sizes & count confirmed at walkthrough)', qty: null, unit: 'EA', unit_price_cents: null },
      { description: 'Filter date labels / permanent marker', qty: 1, unit: 'LOT', unit_price_cents: null },
    ],
  },
  {
    jobId: 383,
    code: '26-11',
    estimateId: null,
    title: 'Lawn Mower Repair & Service',
    status: 'walkthrough_pending_pricing',
    materialsTotalCents: null,
    planningAllowanceCents: 9700,
    notes: 'Seasonal tune-up and repair. Exact mower make/model confirmed during 26-01 walkthrough.',
    safetyControls: 'Disconnect spark plug before blade/deck work (#57 Lawn Maintenance); cut-resistant gloves (#54); fuel handling outdoors.',
    lines: [
      { description: 'Engine oil, oil filter, air filter, spark plug (matched to mower model)', qty: 1, unit: 'KIT', unit_price_cents: null },
      { description: 'Replacement mower blade(s) / belt if worn (confirmed at walkthrough)', qty: null, unit: 'EA', unit_price_cents: null },
    ],
  },
]);

export const SUPPORT_DOCUMENT_TEMPLATES = Object.freeze([
  { key: 'local_volunteer_list', title: 'Local Volunteer List', status: 'blank_template', purpose: 'Volunteer names, contact info, and verified trade/safety skills.' },
  { key: 'facility_operations_manual', title: 'Facility Operations Manual', status: 'blank_template', purpose: 'Building systems inventory (HVAC, electrical panels, shutoffs, septic, AV).' },
  { key: 'work_history_card', title: 'Work History Card', status: 'blank_template', purpose: 'Log of major upgrades, replacements, and significant repairs.' },
  { key: 'supply_list', title: 'Supply List', status: 'blank_template', purpose: 'Frequently used consumables, supplier, and exact part numbers.' },
  { key: 'care_cleaning_list', title: 'Recommended Care & Cleaning List', status: 'blank_template', purpose: 'After-every-meeting and weekly facility care checklist.' },
]);

export function computeBacklogTotals() {
  let pricedCents = 0;
  let planningAllowanceCents = 0;
  let pricedCount = 0;
  let pendingPricingCount = 0;
  for (const job of BEATTYVILLE_BACKLOG_JOBS) {
    if (job.status === 'priced' && typeof job.materialsTotalCents === 'number') {
      pricedCents += job.materialsTotalCents;
      pricedCount += 1;
    } else {
      pendingPricingCount += 1;
      if (typeof job.planningAllowanceCents === 'number') {
        planningAllowanceCents += job.planningAllowanceCents;
      }
    }
  }
  return {
    totalJobs: BEATTYVILLE_BACKLOG_JOBS.length,
    pricedCount,
    pendingPricingCount,
    pricedCents,
    planningAllowanceCents,
  };
}
