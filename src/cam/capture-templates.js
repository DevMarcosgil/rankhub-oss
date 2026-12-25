/**
 * CompanyCam Pro — Guided Shot-Lists (Capture Templates) & Photo-Proof Enforcement
 */

export const SYSTEM_CAPTURE_TEMPLATES = [
  {
    template_key: 'roof_inspection_12',
    name: 'Roof Inspection — 12-Shot Standard',
    trade: 'roofing',
    description: 'Complete exterior & roof documentation from street view to ridge, valleys, penetrations, and attic.',
    enforce_completion: false,
    shots: [
      { key: 'front_elevation', label: 'Front Elevation (Street View)', required: true, hint: 'Frame full roofline + house number', tags: ['Before', 'Front Elevation'] },
      { key: 'right_elevation', label: 'Right Elevation & Eaves', required: true, hint: 'Capture fascia, soffit, and downspout', tags: ['Before', 'Right Elevation'] },
      { key: 'rear_elevation', label: 'Rear Elevation', required: true, hint: 'Full back slope and patio/deck perimeter', tags: ['Before', 'Rear Elevation'] },
      { key: 'left_elevation', label: 'Left Elevation', required: true, hint: 'Full left side and siding-to-roof transitions', tags: ['Before', 'Left Elevation'] },
      { key: 'drip_edge_eave', label: 'Drip Edge & Starter Course', required: true, hint: 'Close-up at ladder access point', tags: ['Eave', 'Detail'] },
      { key: 'pitch_gauge', label: 'Pitch Gauge / Slope Reading', required: false, hint: 'Place pitch gauge flat on main slope', tags: ['Measurement'] },
      { key: 'ridge_cap', label: 'Ridge Cap & Ridge Vent', required: true, hint: 'Shoot down length of primary ridge', tags: ['Ridge'] },
      { key: 'valleys', label: 'Valleys & Transitions', required: true, hint: 'Check valley metal or woven shingles', tags: ['Valley'] },
      { key: 'penetrations', label: 'Pipe Boots, Vents & Chimney Flashing', required: true, hint: 'Close-up of neoprene collars and counter-flashing', tags: ['Flashing', 'Penetration'] },
      { key: 'damage_overview', label: 'Primary Damage / Wear Overview', required: false, hint: 'Wide shot showing affected slope context', tags: ['Damage'] },
      { key: 'damage_closeup', label: 'Damage Close-Up (with Reference)', required: false, hint: 'Close-up of hail bruising, wind crease, or blister', tags: ['Damage', 'Detail'] },
      { key: 'attic_decking', label: 'Interior Attic / Decking Check', required: false, hint: 'Check for water staining or daylight around stacks', tags: ['Attic', 'Interior'] },
    ],
  },
  {
    template_key: 'commercial_flat_roof',
    name: 'Commercial Flat Roof Core Audit',
    trade: 'commercial_roofing',
    description: 'Membrane seams, parapet terminations, drains, scuppers, and RTU curbs.',
    enforce_completion: false,
    shots: [
      { key: 'building_access', label: 'Building Front & Roof Access', required: true, hint: 'Ladder/hatch access and safety tie-off', tags: ['Access', 'Safety'] },
      { key: 'field_overview', label: 'Wide Membrane Field Overview', required: true, hint: 'Stand at corner looking diagonally across roof', tags: ['Membrane', 'Overview'] },
      { key: 'seams_laps', label: 'Seams & T-Joints', required: true, hint: 'Probe and photograph suspect lap seams', tags: ['Seams'] },
      { key: 'parapet_walls', label: 'Parapet Walls & Coping Cap', required: true, hint: 'Check termination bar and sealant joints', tags: ['Parapet', 'Flashing'] },
      { key: 'drains_scuppers', label: 'Internal Drains & Scuppers', required: true, hint: 'Check debris, ponding rings, and clamping rings', tags: ['Drainage'] },
      { key: 'rtu_curbs', label: 'HVAC / RTU Curbs & Pitch Pans', required: true, hint: 'Photograph corners and pitch pocket fill', tags: ['Penetration'] },
    ],
  },
  {
    template_key: 'property_turnover',
    name: 'Property Turnover & Make-Ready',
    trade: 'property_maintenance',
    description: 'Room-by-room move-out / move-in condition documentation.',
    enforce_completion: true,
    shots: [
      { key: 'exterior_entry', label: 'Exterior Front & Entry Door', required: true, hint: 'Door condition, porch, and exterior lights', tags: ['Turnover', 'Exterior'] },
      { key: 'living_area', label: 'Living Room (2 Opposite Corners)', required: true, hint: 'Flooring, walls, blinds, ceiling fan', tags: ['Turnover', 'Interior'] },
      { key: 'kitchen_appliances', label: 'Kitchen Counters & Appliances', required: true, hint: 'Open fridge/oven + under-sink cabinet check', tags: ['Turnover', 'Kitchen'] },
      { key: 'bathrooms', label: 'Bathrooms & Caulk Lines', required: true, hint: 'Tub/shower surround, vanity, toilet base', tags: ['Turnover', 'Bath'] },
      { key: 'bedrooms', label: 'Bedrooms & Closets', required: true, hint: 'Carpet/flooring, doors, trim', tags: ['Turnover', 'Bedroom'] },
      { key: 'hvac_filter', label: 'HVAC Filter & Utility Closet', required: false, hint: 'Filter date stamp and water heater pan', tags: ['Turnover', 'Mechanical'] },
    ],
  },
  {
    template_key: 'facility_safety_audit',
    name: 'Facility Maintenance Safety & Walk',
    trade: 'facility',
    description: 'Card-only facility walkthrough capturing safety, HVAC, exterior, and any needs_bid findings.',
    enforce_completion: false,
    shots: [
      { key: 'site_arrival', label: 'Site Arrival & Safety Briefing', required: true, hint: 'PPE & work-area cone/barrier setup', tags: ['Safety', 'Facility'] },
      { key: 'work_area_before', label: 'Assigned Card Area — Before', required: true, hint: 'Before work begins on assigned card', tags: ['Before', 'Facility'] },
      { key: 'work_area_after', label: 'Assigned Card Area — After', required: true, hint: 'Clean finished state after card completion', tags: ['After', 'Facility'] },
      { key: 'extra_finding', label: 'Extra Finding (needs_bid Handoff)', required: false, hint: 'Document only — do not repair outside card', tags: ['Needs Bid', 'Facility'] },
    ],
  },
];

export function listSystemCaptureTemplates(trade = null) {
  if (!trade) return SYSTEM_CAPTURE_TEMPLATES.map((t) => ({ ...t, is_system: true }));
  const norm = String(trade).trim().toLowerCase();
  return SYSTEM_CAPTURE_TEMPLATES.filter((t) => t.trade === norm).map((t) => ({ ...t, is_system: true }));
}

export function normalizeCaptureTemplate(input = {}) {
  const name = String(input.name || '').trim().slice(0, 160);
  if (!name) throw new Error('Template name is required');
  const template_key =
    String(input.template_key || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .slice(0, 80) ||
    name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 80);

  const rawShots = Array.isArray(input.shots) ? input.shots : [];
  if (rawShots.length === 0) throw new Error('Capture template requires at least 1 shot');

  const shots = rawShots.slice(0, 60).map((s, idx) => ({
    key: String(s.key || `shot_${idx + 1}`).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '_').slice(0, 64),
    label: String(s.label || `Shot ${idx + 1}`).trim().slice(0, 120),
    required: Boolean(s.required),
    hint: s.hint ? String(s.hint).trim().slice(0, 200) : '',
    tags: Array.isArray(s.tags) ? s.tags.map((t) => String(t).trim().slice(0, 48)).filter(Boolean) : [],
  }));

  return {
    template_key,
    name,
    trade: String(input.trade || 'general').trim().toLowerCase().slice(0, 64),
    description: input.description ? String(input.description).trim().slice(0, 255) : null,
    enforce_completion: Boolean(input.enforce_completion),
    shots,
  };
}

export function evaluateTemplateProgress(template, photos = []) {
  const shots = Array.isArray(template?.shots) ? template.shots : [];
  const list = Array.isArray(photos) ? photos : [];

  const shotResults = shots.map((shot) => {
    const matched = list.filter((p) => {
      if (p.shot_key && p.shot_key === shot.key) return true;
      const pTags = new Set((p.tags || []).map((t) => String(t).toLowerCase()));
      return shot.tags && shot.tags.length > 0 && shot.tags.every((t) => pTags.has(String(t).toLowerCase()));
    });
    return {
      key: shot.key,
      label: shot.label,
      required: Boolean(shot.required),
      hint: shot.hint || '',
      completed: matched.length > 0,
      photo_count: matched.length,
      photo_ids: matched.map((p) => p.id),
    };
  });

  const requiredShots = shotResults.filter((s) => s.required);
  const completedRequired = requiredShots.filter((s) => s.completed);
  const completedTotal = shotResults.filter((s) => s.completed);
  const missingRequired = requiredShots.filter((s) => !s.completed);

  const requiredPct = requiredShots.length === 0 ? 100 : Math.round((completedRequired.length / requiredShots.length) * 100);
  const totalPct = shotResults.length === 0 ? 100 : Math.round((completedTotal.length / shotResults.length) * 100);

  return {
    template_key: template.template_key,
    name: template.name,
    enforce_completion: Boolean(template.enforce_completion),
    total_shots: shotResults.length,
    completed_shots: completedTotal.length,
    required_shots: requiredShots.length,
    completed_required: completedRequired.length,
    required_pct: requiredPct,
    total_pct: totalPct,
    can_complete_job: !template.enforce_completion || missingRequired.length === 0,
    missing_required: missingRequired.map((m) => ({ key: m.key, label: m.label })),
    shots: shotResults,
  };
}
