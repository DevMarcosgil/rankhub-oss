// Pack F — Proposal Covers System (Migrations 695-699).
// Cover 3 (dark premium navy & amber) is the house style.
// Four blocking owner settings (margin, terms wording, catalog costs, display mode) default NULL/placeholder.

export const PACK_F_FLAGS = Object.freeze({
  PROPOSAL_NUDGE_SEND_ENABLED: false,
  PROPOSAL_LIVE_SEND_ENABLED: false,
});

export const PROPOSAL_COVERS = Object.freeze({
  cover_1_clean_light: { key: 'cover_1_clean_light', label: 'Cover 1 — Clean Light' },
  cover_2_editorial_split: { key: 'cover_2_editorial_split', label: 'Cover 2 — Editorial Split' },
  cover_3_dark_navy_amber: { key: 'cover_3_dark_navy_amber', label: 'Cover 3 — Dark Premium (Navy & Amber House Style)', is_house_style: true },
});

export const INTERIOR_LINE_LIBRARY_15 = Object.freeze([
  { sort_order: 1, item_key: 'demo_prep', label: 'Demolition & prep', unit: 'SF', supports_both_sides: false, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 1 },
  { sort_order: 2, item_key: 'framing_stud_walls', label: 'Framing — stud walls', unit: 'LF', supports_both_sides: false, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 1 },
  { sort_order: 3, item_key: 'drywall_hang', label: 'Drywall — hang', unit: 'SF', supports_both_sides: true, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 32 },
  { sort_order: 4, item_key: 'tape_mud_finish', label: 'Tape/mud/finish', unit: 'SF', supports_both_sides: true, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 32 },
  { sort_order: 5, item_key: 'doors_preserve_reinstall', label: 'Doors — preserve & reinstall', unit: 'EA', supports_both_sides: false, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 1 },
  { sort_order: 6, item_key: 'trim_baseboard', label: 'Trim — baseboard', unit: 'LF', supports_both_sides: false, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 12 },
  { sort_order: 7, item_key: 'trim_casing', label: 'Trim — casing', unit: 'LF', supports_both_sides: false, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 14 },
  { sort_order: 8, item_key: 'trim_crown_molding', label: 'Trim — crown molding', unit: 'LF', supports_both_sides: false, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 12 },
  { sort_order: 9, item_key: 'paint_walls_ceiling', label: 'Paint — walls & ceiling', unit: 'SF', supports_both_sides: true, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 350 },
  { sort_order: 10, item_key: 'flooring_carpet_touchup', label: 'Flooring touch-up — carpet', unit: 'SF', supports_both_sides: false, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 1 },
  { sort_order: 11, item_key: 'flooring_tile_touchup', label: 'Flooring touch-up — tile', unit: 'SF', supports_both_sides: false, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 15 },
  { sort_order: 12, item_key: 'ceiling_grid_tiles_tiein', label: 'Ceiling grid & tiles — tie-in', unit: 'SF', supports_both_sides: false, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 64 },
  { sort_order: 13, item_key: 'hardware', label: 'Hardware', unit: 'PR/EA', supports_both_sides: false, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 1 },
  { sort_order: 14, item_key: 'disposal_dump_haul', label: 'Disposal — dump & haul', unit: 'EA per load', supports_both_sides: false, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 1 },
  { sort_order: 15, item_key: 'accessibility_detail', label: 'Accessibility detail', unit: 'EA', supports_both_sides: false, manual_tape_measurement: true, unit_cost_cents: null, pack_size: 1 },
]);

export const PHOTO_ROUTINE_SIX_SHOTS = Object.freeze([
  { shot_type: 'wide_in', label: 'Wide shot entering room', target_section: 'proposal_photos' },
  { shot_type: 'wide_out', label: 'Wide shot looking back', target_section: 'proposal_photos' },
  { shot_type: 'ceiling_grid', label: 'Ceiling grid & lighting', target_section: 'proposal_photos' },
  { shot_type: 'floor_transition', label: 'Floor transition & threshold', target_section: 'proposal_photos' },
  { shot_type: 'each_door', label: 'Each door & hardware', target_section: 'proposal_photos' },
  { shot_type: 'damage_closeup', label: 'Damage close-up', target_section: 'report' },
]);

export function compileScopeChecklistToQuantities(checklistInputs = [], photoCount = 0) {
  const inputMap = new Map(checklistInputs.map((i) => [i.item_key, i]));
  const lines = INTERIOR_LINE_LIBRARY_15.map((base) => {
    const entry = inputMap.get(base.item_key) || {};
    const rawQty = Number(entry.quantity || 0);
    const bothSides = Boolean(base.supports_both_sides && entry.both_sides);
    const effectiveQty = bothSides ? rawQty * 2 : rawQty;
    return {
      sort_order: base.sort_order,
      item_key: base.item_key,
      label: base.label,
      unit: base.unit,
      typed_quantity: rawQty,
      both_sides: bothSides,
      effective_quantity: effectiveQty,
      provisional: Boolean(entry.provisional),
      manual_tape_measurement: true,
      unit_cost_cents: entry.unit_cost_cents ?? null,
      pack_size: base.pack_size,
    };
  });
  return {
    lines,
    photo_count: Math.max(0, Number(photoCount || 0)),
  };
}

export function routePhotoRoutine(shots = []) {
  const proposalPhotos = [];
  const reportDamagePhotos = [];
  for (const shot of shots) {
    const def = PHOTO_ROUTINE_SIX_SHOTS.find((s) => s.shot_type === shot.shot_type);
    const target = def ? def.target_section : 'proposal_photos';
    const record = {
      shot_type: shot.shot_type,
      phase: shot.phase === 'after' ? 'after' : 'before',
      pair_group: shot.pair_group || null,
      photo_ref: shot.photo_ref,
      target_section: target,
    };
    if (target === 'report') reportDamagePhotos.push(record);
    else proposalPhotos.push(record);
  }
  return { proposal_photos: proposalPhotos, report_damage_photos: reportDamagePhotos };
}

export function renderProposalTemplate({
  customer = '',
  address = '',
  today = '',
  coverStyle = 'cover_3_dark_navy_amber',
  termsWording = null,
} = {}) {
  const headerTemplate = 'Interior Repair/Remodel Proposal for {{customer}} at {{address}} — {{today}}';
  const renderedHeader = headerTemplate
    .replaceAll('{{customer}}', String(customer || '[NEEDS YOUR WORDING]'))
    .replaceAll('{{address}}', String(address || '[NEEDS YOUR WORDING]'))
    .replaceAll('{{today}}', String(today || new Date().toISOString().slice(0, 10)));
  return {
    template_key: 'interior_26_149_starter',
    cover_style: PROPOSAL_COVERS[coverStyle] ? coverStyle : 'cover_3_dark_navy_amber',
    rendered_header: renderedHeader,
    terms_and_warranty_text: termsWording ? String(termsWording) : '[NEEDS YOUR WORDING]',
    takes_deposit: false,
  };
}

export function priceProposalLines(lines = [], marginRate = null) {
  const hasValidMargin = typeof marginRate === 'number' && marginRate > 0 && marginRate < 0.95;
  let pricedSubtotalCents = 0;
  let unpricedCount = 0;

  const pricedLines = lines.map((line) => {
    const qty = Number(line.effective_quantity || 0);
    const cost = typeof line.unit_cost_cents === 'number' ? line.unit_cost_cents : null;
    if (qty > 0 && cost !== null && hasValidMargin) {
      const unitPriceCents = Math.round(cost / (1 - marginRate));
      const lineTotalCents = Math.round(unitPriceCents * qty);
      pricedSubtotalCents += lineTotalCents;
      return { ...line, unit_price_cents: unitPriceCents, line_total_cents: lineTotalCents };
    }
    if (qty > 0) unpricedCount += 1;
    return { ...line, unit_price_cents: null, line_total_cents: null };
  });

  return {
    editor_view: {
      lines: pricedLines,
      priced_subtotal_cents: pricedSubtotalCents,
      pricing_incomplete: unpricedCount > 0 || !hasValidMargin,
      unpriced_line_count: unpricedCount,
    },
    customer_view: {
      lines: pricedLines.map(({ unit_cost_cents, ...pub }) => pub),
      total_cents: pricedSubtotalCents,
      takes_deposit: false,
    },
  };
}

export function evaluateUnopenedNudge({ sentAtIso, firstOpenedAtIso = null, nowIso = new Date().toISOString() } = {}) {
  if (firstOpenedAtIso) return { needs_draft_nudge: false, auto_sent: false };
  const elapsedHours = (new Date(nowIso).getTime() - new Date(sentAtIso).getTime()) / 3600000;
  return {
    needs_draft_nudge: elapsedHours >= 48,
    auto_sent: false,
    send_enabled: PACK_F_FLAGS.PROPOSAL_NUDGE_SEND_ENABLED,
    draft_message: elapsedHours >= 48 ? 'Checking in to make sure our proposal link came through cleanly.' : null,
  };
}

export function executeProposalSignoff({ workspaceId, projectId = 0, jobId, proposalId, tier = 'better', signedTotalCents = null, signerName = '', lines = [] } = {}) {
  const validTier = ['good', 'better', 'best'].includes(String(tier).toLowerCase()) ? String(tier).toLowerCase() : 'better';
  const lowesBuyList = lines
    .filter((l) => Number(l.effective_quantity || 0) > 0)
    .map((l) => {
      const packSize = Math.max(1, Number(l.pack_size || 1));
      const packsNeeded = Math.ceil(Number(l.effective_quantity) / packSize);
      return {
        item_key: l.item_key,
        label: l.label,
        effective_quantity: Number(l.effective_quantity),
        unit: l.unit,
        pack_size: packSize,
        packs_to_buy: packsNeeded,
      };
    });

  return {
    job_status: 'Sold',
    signed_tier: validTier,
    signed_total_cents: signedTotalCents,
    signed_by_name: String(signerName || '').trim(),
    takes_deposit: false,
    work_order: {
      workspace_id: Number(workspaceId),
      project_id: Number(projectId || 0),
      job_id: Number(jobId),
      proposal_id: Number(proposalId),
      signed_tier: validTier,
      schedule_hold_status: 'hold_requested',
    },
    lowes_buy_list: {
      vendor: 'Lowes',
      items: lowesBuyList,
    },
  };
}
