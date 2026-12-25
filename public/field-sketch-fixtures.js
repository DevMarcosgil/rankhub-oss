// Unified sketch fixtures: the Sketch Pro fixture catalog + scope assemblies,
// ported onto the original sketch document model. A fixture is a room block
// ({ id, fixture, fixture_key, name, h_ft, from_floor_ft, lf_ft?, pts }) — the
// same shape the room-scan import already writes into attrs.blocks, so fixtures
// persist through the one sketch-save path and are counted by the quantities
// panel. Pure module: no DOM, unit-testable.
//
// Placement never defaults to a fixed point. Click-place scans the room's
// perimeter for the first free wall-adjacent slot (collision-checked against
// existing blocks); drag-place centres on the drop point, snapped to the 6"
// grid, and falls back to the perimeter scan when the drop would overlap.

export const FIXTURE_GROUPS = Object.freeze([
  { key: 'plumbing', label: 'Plumbing & Bath' },
  { key: 'kitchen', label: 'Kitchen & Millwork' },
  { key: 'structural', label: 'Structural' },
  { key: 'mep', label: 'MEP (HVAC / Electrical)' },
  { key: 'mold', label: 'Mold & Mitigation' },
]);

const F = (key, label, category, trade, wIn, dIn, unit, icon) =>
  ({ key, label, category, trade, wFt: wIn / 12, dFt: dIn / 12, unit, icon });

export const FIXTURE_CATALOG = Object.freeze([
  F('toilet', 'Toilet', 'plumbing', 'Plumbing', 18, 28, 'EA', 'WC'),
  F('vanity_24', 'Vanity 24"', 'plumbing', 'Plumbing', 24, 21, 'EA', 'VN'),
  F('vanity_36', 'Vanity 36"', 'plumbing', 'Plumbing', 36, 21, 'EA', 'VN'),
  F('vanity_48', 'Vanity 48"', 'plumbing', 'Plumbing', 48, 21, 'EA', 'VN'),
  F('vanity_60', 'Double Vanity 60"', 'plumbing', 'Plumbing', 60, 21, 'EA', 'DV'),
  F('bathtub_60', 'Bathtub 60"x30"', 'plumbing', 'Plumbing', 60, 30, 'EA', 'TB'),
  F('shower_36', 'Shower Stall 36"x36"', 'plumbing', 'Plumbing', 36, 36, 'EA', 'SH'),
  F('shower_48', 'Walk-in Shower 48"x36"', 'plumbing', 'Plumbing', 48, 36, 'EA', 'SH'),
  F('washer', 'Washer', 'plumbing', 'Plumbing', 27, 30, 'EA', 'W'),
  F('dryer', 'Dryer', 'plumbing', 'Plumbing', 27, 30, 'EA', 'D'),
  F('water_heater', 'Water Heater', 'plumbing', 'Plumbing', 24, 24, 'EA', 'WH'),
  F('floor_drain', 'Floor Drain', 'plumbing', 'Plumbing', 6, 6, 'EA', 'FD'),
  F('water_shutoff', 'Main Water Shutoff', 'plumbing', 'Plumbing', 8, 8, 'EA', 'WS'),
  F('base_cabinet_lf', 'Base Cabinet Run', 'kitchen', 'Cabinetry', 36, 24, 'LF', 'BC'),
  F('upper_cabinet_lf', 'Upper Cabinet Run', 'kitchen', 'Cabinetry', 36, 12, 'LF', 'UC'),
  F('kitchen_island', 'Kitchen Island', 'kitchen', 'Cabinetry', 72, 36, 'EA', 'IS'),
  F('refrigerator', 'Refrigerator', 'kitchen', 'Appliances', 36, 32, 'EA', 'RF'),
  F('range_stove', 'Range / Stove', 'kitchen', 'Appliances', 30, 28, 'EA', 'RG'),
  F('dishwasher', 'Dishwasher', 'kitchen', 'Appliances', 24, 24, 'EA', 'DW'),
  F('kitchen_sink', 'Kitchen Sink', 'kitchen', 'Plumbing', 33, 22, 'EA', 'KS'),
  F('pantry', 'Pantry Cabinet', 'kitchen', 'Cabinetry', 30, 24, 'EA', 'PT'),
  F('structural_column', 'Load-Bearing Column', 'structural', 'Structural', 12, 12, 'EA', 'COL'),
  F('structural_beam', 'Structural Beam (Span)', 'structural', 'Structural', 144, 10, 'LF', 'BM'),
  F('air_handler', 'Air Handler / Furnace', 'mep', 'HVAC', 24, 28, 'EA', 'AHU'),
  F('condenser', 'AC Condenser (Exterior)', 'mep', 'HVAC', 32, 32, 'EA', 'AC'),
  F('supply_register', 'HVAC Supply Register', 'mep', 'HVAC', 12, 6, 'EA', 'SUP'),
  F('return_grille', 'HVAC Return Grille', 'mep', 'HVAC', 20, 12, 'EA', 'RET'),
  F('elec_panel_200a', 'Electrical Panel (200A)', 'mep', 'Electrical', 16, 6, 'EA', 'EP'),
  F('gfci_outlet', 'GFCI Outlet', 'mep', 'Electrical', 6, 4, 'EA', 'GF'),
  F('smoke_co', 'Smoke / CO Detector', 'mep', 'Electrical', 6, 6, 'EA', 'SD'),
  F('containment_barrier', 'Poly Containment Wall', 'mold', 'Mold & Mitigation', 96, 4, 'LF', 'CON'),
  F('zipper_door', 'Containment Zipper Door', 'mold', 'Mold & Mitigation', 36, 4, 'EA', 'ZIP'),
  F('neg_air_hepa', 'Negative Air / HEPA Scrubber', 'mold', 'Mold & Mitigation', 24, 20, 'DAY', 'HEPA'),
  F('dehumidifier_lgr', 'LGR Dehumidifier', 'mold', 'Mold & Mitigation', 20, 20, 'DAY', 'DEH'),
  F('air_mover', 'Air Mover / Axial Fan', 'mold', 'Mold & Mitigation', 18, 18, 'DAY', 'FAN'),
  F('moisture_reading', 'Moisture Pin Reading (% MC)', 'mold', 'Mold & Mitigation', 8, 8, 'EA', 'MC%'),
  F('flood_cut_2ft', 'Flood Cut Drywall (2 ft)', 'mold', 'Mold & Mitigation', 96, 4, 'LF', 'FC2'),
  F('flood_cut_4ft', 'Flood Cut Drywall (4 ft)', 'mold', 'Mold & Mitigation', 96, 4, 'LF', 'FC4'),
  F('hepa_vac_zone', 'HEPA Vacuum / Wipe Zone', 'mold', 'Mold & Mitigation', 60, 60, 'SF', 'HV'),
  F('wet_zone', 'Wet Zone', 'mold', 'Mold & Mitigation', 72, 72, 'SF', 'WZ'),
]);

export const fixtureDef = (key) => FIXTURE_CATALOG.find((f) => f.key === key) || null;

// The countable fixture kind the quantities/roomscan summary understands.
const KIND_MAP = {
  toilet: 'toilet', bathtub_60: 'tub', kitchen_sink: 'sink',
  vanity_24: 'sink', vanity_36: 'sink', vanity_48: 'sink', vanity_60: 'sink',
  base_cabinet_lf: 'cabinet', upper_cabinet_lf: 'cabinet', pantry: 'cabinet', kitchen_island: 'cabinet',
  refrigerator: 'appliance', range_stove: 'appliance', dishwasher: 'appliance', washer: 'appliance', dryer: 'appliance',
};
export const fixtureKind = (key) => KIND_MAP[key] || key;

const r6 = (n) => Math.round(n * 1e6) / 1e6;
export const snapHalf = (n) => Math.round(n * 2) / 2; // 6" grid

export function boxOfPts(pts) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of pts) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
  return { minX, minY, maxX, maxY, w: maxX - minX, d: maxY - minY, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2 };
}

export function boxesOverlap(a, b, pad = 0) {
  return a.minX < b.maxX - pad && a.maxX > b.minX + pad && a.minY < b.maxY - pad && a.maxY > b.minY + pad;
}

export function pointInPolygon(pt, verts) {
  const [x, y] = pt;
  // On an edge counts as inside.
  for (let i = 0; i < verts.length; i++) {
    const [x1, y1] = verts[i]; const [x2, y2] = verts[(i + 1) % verts.length];
    const cross = (x - x1) * (y2 - y1) - (y - y1) * (x2 - x1);
    if (Math.abs(cross) < 1e-9 && x >= Math.min(x1, x2) - 1e-9 && x <= Math.max(x1, x2) + 1e-9 && y >= Math.min(y1, y2) - 1e-9 && y <= Math.max(y1, y2) + 1e-9) return true;
  }
  let hit = false;
  for (let i = 0; i < verts.length; i++) {
    const [x1, y1] = verts[i]; const [x2, y2] = verts[(i + 1) % verts.length];
    if ((y1 > y) !== (y2 > y) && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1) hit = !hit;
  }
  return hit;
}

const rectPts = (minX, minY, w, d) => [
  [r6(minX), r6(minY)], [r6(minX + w), r6(minY)], [r6(minX + w), r6(minY + d)], [r6(minX), r6(minY + d)],
];

function fitsInside(pts, roomVerts) {
  return pts.every((p) => pointInPolygon(p, roomVerts));
}
function collides(pts, existingBoxes) {
  const box = boxOfPts(pts);
  return existingBoxes.some((b) => boxesOverlap(box, b, 0.01));
}

// Scan the room perimeter for the first free wall-adjacent slot.
// Returns { pts, wall, rotationDeg } or null when the room has no free slot.
export function autoPlaceFixture(roomVerts, existingBlocks, def) {
  if (!Array.isArray(roomVerts) || roomVerts.length < 3 || !def) return null;
  const room = boxOfPts(roomVerts);
  const existing = (existingBlocks || []).map((b) => boxOfPts(b.pts));
  const walls = [
    { wall: 'top', rot: 0 }, { wall: 'bottom', rot: 180 }, { wall: 'left', rot: 90 }, { wall: 'right', rot: 270 },
  ];
  for (const { wall, rot } of walls) {
    const side = wall === 'left' || wall === 'right';
    const w = side ? def.dFt : def.wFt;
    const d = side ? def.wFt : def.dFt;
    const span = side ? room.d - d : room.w - w;
    if (span < -1e-9) continue;
    for (let off = 0; off <= span + 1e-9; off += 0.5) {
      let minX, minY;
      if (wall === 'top') { minX = room.minX + off; minY = room.minY; }
      else if (wall === 'bottom') { minX = room.minX + off; minY = room.maxY - d; }
      else if (wall === 'left') { minX = room.minX; minY = room.minY + off; }
      else { minX = room.maxX - w; minY = room.minY + off; }
      const pts = rectPts(minX, minY, w, d);
      if (!fitsInside(pts, roomVerts)) continue;
      if (collides(pts, existing)) continue;
      return { pts, wall, rotationDeg: rot };
    }
  }
  return null;
}

// Drag-drop: centre the fixture on the drop point (feet, already converted
// from screen), snapped to the 6" grid and clamped inside the room bbox.
// Falls back to the perimeter scan when the drop point would overlap.
export function dropPlaceFixture(roomVerts, existingBlocks, def, dropPt) {
  if (!def || !Array.isArray(dropPt)) return null;
  const room = boxOfPts(roomVerts);
  const existing = (existingBlocks || []).map((b) => boxOfPts(b.pts));
  const cx = Math.min(Math.max(snapHalf(dropPt[0]), room.minX + def.wFt / 2), room.maxX - def.wFt / 2);
  const cy = Math.min(Math.max(snapHalf(dropPt[1]), room.minY + def.dFt / 2), room.maxY - def.dFt / 2);
  const pts = rectPts(cx - def.wFt / 2, cy - def.dFt / 2, def.wFt, def.dFt);
  if (fitsInside(pts, roomVerts) && !collides(pts, existing)) return { pts, wall: null, rotationDeg: 0 };
  return autoPlaceFixture(roomVerts, existingBlocks, def);
}

// Build the block stored on the room (roomscan-compatible shape).
export function fixtureBlock(def, placement, id) {
  const size = boxOfPts(placement.pts);
  const block = {
    id,
    fixture: fixtureKind(def.key),
    fixture_key: def.key,
    name: def.label,
    h_ft: 3,
    from_floor_ft: 0,
    pts: placement.pts,
  };
  if (def.unit === 'LF') block.lf_ft = Math.round(size.w * 100) / 100;
  return block;
}

// Rotate a block 90° about its own centre (fixture Rotate action).
export function rotateBlock(block) {
  const b = boxOfPts(block.pts);
  return { ...block, pts: rectPts(b.cx - b.d / 2, b.cy - b.w / 2, b.d, b.w) };
}

// ---- Scope assemblies (ported from Sketch Pro; zero invented prices) ----
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function roomGeom(roomVerts, { ceilingFt = 8, openings = [] } = {}) {
  let area = 0;
  for (let i = 0; i < roomVerts.length; i++) {
    const [x1, y1] = roomVerts[i]; const [x2, y2] = roomVerts[(i + 1) % roomVerts.length];
    area += x1 * y2 - x2 * y1;
  }
  const floorSF = round2(Math.abs(area) / 2);
  let perimeterLF = 0;
  for (let i = 0; i < roomVerts.length; i++) {
    const [x1, y1] = roomVerts[i]; const [x2, y2] = roomVerts[(i + 1) % roomVerts.length];
    perimeterLF += Math.hypot(x2 - x1, y2 - y1);
  }
  perimeterLF = round2(perimeterLF);
  const openingSF = round2((openings || []).reduce((n, o) => n + (Number(o.w_ft) || 0) * (Number(o.h_ft) || 0), 0));
  const grossWallSF = round2(perimeterLF * ceilingFt);
  return {
    floorSF, ceilingSF: floorSF, perimeterLF, baseboardLF: perimeterLF,
    grossWallSF, netWallSF: round2(Math.max(0, grossWallSF - openingSF)), openingSF,
  };
}

export const SCOPE_ASSEMBLIES = Object.freeze({
  flood_cut_2ft_pkg: {
    key: 'flood_cut_2ft_pkg', label: "2' Flood Cut & Dry-Out", trade: 'Mold & Mitigation',
    buildLines(roomName, geom, extras = {}) {
      const wallLF = Number(extras.affectedWallLF) || geom.baseboardLF;
      const cutSF = round2(wallLF * 2);
      return [
        { trade: 'Mold & Mitigation', description: `${roomName} — Remove wet drywall (2' flood cut)`, qty: cutSF, unit: 'SF', unit_price_cents: null },
        { trade: 'Mold & Mitigation', description: `${roomName} — Remove & bag wet insulation (2' height)`, qty: cutSF, unit: 'SF', unit_price_cents: null },
        { trade: 'Mold & Mitigation', description: `${roomName} — Detach / dispose affected baseboard`, qty: wallLF, unit: 'LF', unit_price_cents: null },
        { trade: 'Mold & Mitigation', description: `${roomName} — Apply antimicrobial to framing & floor`, qty: round2(cutSF + geom.floorSF), unit: 'SF', unit_price_cents: null },
        { trade: 'Drywall & Paint', description: `${roomName} — Hang, tape & finish replacement drywall (2' patch)`, qty: round2(cutSF * 1.12), unit: 'SF', unit_price_cents: null },
        { trade: 'Trim & Carpentry', description: `${roomName} — Install replacement baseboard (+10% waste)`, qty: round2(wallLF * 1.1), unit: 'LF', unit_price_cents: null },
        { trade: 'Drywall & Paint', description: `${roomName} — Prime & paint repaired walls`, qty: geom.netWallSF, unit: 'SF', unit_price_cents: null },
      ];
    },
  },
  tub_to_shower_pkg: {
    key: 'tub_to_shower_pkg', label: 'Tub-to-Shower Conversion', trade: 'Remodel',
    buildLines(roomName, geom) {
      return [
        { trade: 'Demo', description: `${roomName} — Demo existing bathtub & surround`, qty: 1, unit: 'EA', unit_price_cents: null },
        { trade: 'Plumbing', description: `${roomName} — Convert drain & rough-in shower valve`, qty: 1, unit: 'EA', unit_price_cents: null },
        { trade: 'Tile & Waterproofing', description: `${roomName} — Waterproof shower walls & pan`, qty: 85, unit: 'SF', unit_price_cents: null },
        { trade: 'Flooring', description: `${roomName} — Bathroom floor tile (+15% waste)`, qty: round2(geom.floorSF * 1.15), unit: 'SF', unit_price_cents: null },
        { trade: 'Glass & Trim', description: `${roomName} — Frameless shower glass door install`, qty: 1, unit: 'EA', unit_price_cents: null },
      ];
    },
  },
  kitchen_refresh_pkg: {
    key: 'kitchen_refresh_pkg', label: 'Kitchen Refresh', trade: 'Remodel',
    buildLines(roomName, geom, extras = {}) {
      const cabLF = Number(extras.cabinetLF) || round2(geom.perimeterLF * 0.45);
      return [
        { trade: 'Cabinetry', description: `${roomName} — Remove & replace base + upper cabinets`, qty: cabLF, unit: 'LF', unit_price_cents: null },
        { trade: 'Countertops', description: `${roomName} — Countertop fabrication & install (2' depth)`, qty: round2(cabLF * 2), unit: 'SF', unit_price_cents: null },
        { trade: 'Tile & Backsplash', description: `${roomName} — Tile backsplash (18" height + 15% waste)`, qty: round2(cabLF * 1.5 * 1.15), unit: 'SF', unit_price_cents: null },
        { trade: 'Flooring', description: `${roomName} — Kitchen flooring (+10% waste)`, qty: round2(geom.floorSF * 1.1), unit: 'SF', unit_price_cents: null },
        { trade: 'Drywall & Paint', description: `${roomName} — Paint kitchen walls & ceiling`, qty: round2(geom.netWallSF + geom.ceilingSF), unit: 'SF', unit_price_cents: null },
      ];
    },
  },
  mold_remediation_full_pkg: {
    key: 'mold_remediation_full_pkg', label: 'Mold Remediation (S520)', trade: 'Mold & Mitigation',
    buildLines(roomName, geom, extras = {}) {
      const days = Number(extras.days) || 3;
      return [
        { trade: 'Mold & Mitigation', description: `${roomName} — 6-mil poly containment barrier w/ zipper`, qty: round2(geom.perimeterLF * 0.35), unit: 'LF', unit_price_cents: null },
        { trade: 'Mold & Mitigation', description: `${roomName} — Negative air / HEPA air scrubber (${days} days)`, qty: days, unit: 'DAY', unit_price_cents: null },
        { trade: 'Mold & Mitigation', description: `${roomName} — Commercial LGR dehumidifier (${days} days)`, qty: days, unit: 'DAY', unit_price_cents: null },
        { trade: 'Mold & Mitigation', description: `${roomName} — HEPA vacuum & damp wipe affected surfaces`, qty: round2(geom.floorSF + geom.netWallSF), unit: 'SF', unit_price_cents: null },
        { trade: 'Mold & Mitigation', description: `${roomName} — Antimicrobial botanical treatment`, qty: round2(geom.floorSF + geom.netWallSF), unit: 'SF', unit_price_cents: null },
      ];
    },
  },
  interior_repaint_pkg: {
    key: 'interior_repaint_pkg', label: 'Room Repaint', trade: 'Drywall & Paint',
    buildLines(roomName, geom) {
      return [
        { trade: 'Drywall & Paint', description: `${roomName} — Mask floors & prep walls`, qty: geom.floorSF, unit: 'SF', unit_price_cents: null },
        { trade: 'Drywall & Paint', description: `${roomName} — Paint walls (2 coats, minus openings)`, qty: geom.netWallSF, unit: 'SF', unit_price_cents: null },
        { trade: 'Drywall & Paint', description: `${roomName} — Paint ceiling`, qty: geom.ceilingSF, unit: 'SF', unit_price_cents: null },
        { trade: 'Drywall & Paint', description: `${roomName} — Paint baseboard trim`, qty: geom.baseboardLF, unit: 'LF', unit_price_cents: null },
      ];
    },
  },
});

export function applyAssembly(assemblyKey, roomName, geom, extras) {
  const def = SCOPE_ASSEMBLIES[assemblyKey];
  if (!def) throw new Error(`Unknown scope assembly: ${assemblyKey}`);
  return { key: def.key, label: def.label, lines: def.buildLines(roomName, geom, extras) };
}

// Arrow-key nudge: move a placed fixture by (dxFt, dyFt) only if the whole
// fixture stays inside the room and clears every other fixture.
export function nudgeBlock(block, dxFt, dyFt, roomVerts, existingBlocks) {
  if (!block || !Array.isArray(block.pts)) return null;
  const pts = block.pts.map(([x, y]) => [Math.round((x + dxFt) * 48) / 48, Math.round((y + dyFt) * 48) / 48]);
  if (!fitsInside(pts, roomVerts)) return null;
  const others = (existingBlocks || []).filter((b) => b.id !== block.id).map((b) => boxOfPts(b.pts));
  if (collides(pts, others)) return null;
  return { ...block, pts };
}

// Snap a placed fixture flush to the nearest room wall (keeping its position
// along the wall), if that spot is inside the room and free.
export function snapBlockToWall(roomVerts, block, existingBlocks) {
  if (!block || !Array.isArray(block.pts) || !Array.isArray(roomVerts) || roomVerts.length < 3) return null;
  const room = boxOfPts(roomVerts); const box = boxOfPts(block.pts);
  const w = box.maxX - box.minX, d = box.maxY - box.minY;
  const cands = [
    { minX: box.minX, minY: room.minY }, { minX: box.minX, minY: room.maxY - d },
    { minX: room.minX, minY: box.minY }, { minX: room.maxX - w, minY: box.minY },
  ];
  let best = null;
  for (const c of cands) {
    const dist = Math.abs(c.minX - box.minX) + Math.abs(c.minY - box.minY);
    if (best && dist >= best.dist) continue;
    const pts = rectPts(c.minX, c.minY, w, d);
    if (!fitsInside(pts, roomVerts)) continue;
    const others = (existingBlocks || []).filter((b) => b.id !== block.id).map((b) => boxOfPts(b.pts));
    if (collides(pts, others)) continue;
    best = { pts, dist };
  }
  return best ? { ...block, pts: best.pts } : null;
}

// Copy every rail fixture from one room into another: each is auto-placed in
// the target (first free wall slot); ones that do not fit, or are not rail
// fixtures, are counted as skipped.
export function copyFixturesTo(sourceBlocks, targetVerts, targetBlocks, newId) {
  const placed = [];
  const existing = [...(targetBlocks || [])];
  let skipped = 0;
  for (const b of sourceBlocks || []) {
    const def = b.fixture_key ? fixtureDef(b.fixture_key) : null;
    if (!def) { skipped += 1; continue; }
    const p = autoPlaceFixture(targetVerts, existing, def);
    if (!p) { skipped += 1; continue; }
    const nb = fixtureBlock(def, p, newId());
    placed.push(nb); existing.push(nb);
  }
  return { placed, skipped };
}
