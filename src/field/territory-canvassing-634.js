// Wave 634 v2: Territory Map & Door-to-Door Canvassing Engine (Extends /field/map)
// Extends shipped spines: crm_contacts, field_jobs, field_measures (Mig 091), building_digital_twins
// Ship Dark: WAVE_634_ENABLED, territory_property_enrich_enabled, territory_hail_feed_enabled default OFF (0)

export function assertWave634Enabled(env = process.env) {
  if (String(env?.WAVE_634_ENABLED ?? '0') !== '1') {
    const err = new Error('wave_634_disabled');
    err.code = 'WAVE_634_DISABLED';
    throw err;
  }
}

const VALID_DISPOSITIONS = new Set([
  'unvisited',
  'not_home',
  'callback',
  'interested',
  'appointment_set',
  'customer',
  'do_not_knock',
]);

// Strict coordinate guard: rejects null, undefined, empty string, booleans, NaN, and out-of-range values
export function hasValidCoords(lat, lng) {
  if (lat == null || lng == null || lat === '' || lng === '' || typeof lat === 'boolean' || typeof lng === 'boolean') {
    return false;
  }
  const nLat = Number(lat);
  const nLng = Number(lng);
  if (!Number.isFinite(nLat) || !Number.isFinite(nLng)) return false;
  if (nLat < -90 || nLat > 90 || nLng < -180 || nLng > 180) return false;
  return true;
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// 2D GeoJSON Polygon overlap detection (point-in-polygon + edge intersection)
function extractOuterRing(geojson) {
  if (!geojson) return null;
  const obj = typeof geojson === 'string' ? JSON.parse(geojson) : geojson;
  const geom = obj?.type === 'Feature' ? obj.geometry : obj;
  if (geom?.type === 'Polygon' && Array.isArray(geom.coordinates?.[0])) {
    return geom.coordinates[0];
  }
  return null;
}

function pointOnSegment(p, a, b) {
  const [px, py] = p;
  const [ax, ay] = a;
  const [bx, by] = b;
  const cross = (py - ay) * (bx - ax) - (px - ax) * (by - ay);
  if (Math.abs(cross) > 1e-9) return false;
  const dot = (px - ax) * (bx - ax) + (py - ay) * (by - ay);
  if (dot < -1e-9) return false;
  const sqLen = (bx - ax) ** 2 + (by - ay) ** 2;
  if (sqLen < 1e-18) return Math.hypot(px - ax, py - ay) < 1e-9;
  if (dot > sqLen + 1e-9) return false;
  return true;
}

function pointStrictlyInRing(pt, ring) {
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    if (pointOnSegment(pt, ring[j], ring[i])) return false;
  }
  const [x, y] = pt;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersect = (yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function segmentsIntersect(p1, p2, p3, p4) {
  const orient = (a, b, c) => {
    const v = (b[1] - a[1]) * (c[0] - b[0]) - (b[0] - a[0]) * (c[1] - b[1]);
    if (Math.abs(v) <= 1e-9) return 0;
    return v > 0 ? 1 : 2;
  };
  const o1 = orient(p1, p2, p3);
  const o2 = orient(p1, p2, p4);
  const o3 = orient(p3, p4, p1);
  const o4 = orient(p3, p4, p2);
  return o1 !== 0 && o2 !== 0 && o3 !== 0 && o4 !== 0 && o1 !== o2 && o3 !== o4;
}

export function ringsOverlap(ringA, ringB) {
  if (!Array.isArray(ringA) || !Array.isArray(ringB) || ringA.length < 3 || ringB.length < 3) return false;
  for (const pt of ringA) {
    if (pointStrictlyInRing(pt, ringB)) return true;
  }
  for (const pt of ringB) {
    if (pointStrictlyInRing(pt, ringA)) return true;
  }
  for (let i = 0; i < ringA.length - 1; i += 1) {
    for (let j = 0; j < ringB.length - 1; j += 1) {
      if (segmentsIntersect(ringA[i], ringA[i + 1], ringB[j], ringB[j + 1])) return true;
    }
  }
  const calcCentroid = (ring) => {
    const pts = ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1] ? ring.slice(0, -1) : ring;
    const sum = pts.reduce((acc, p) => [acc[0] + p[0], acc[1] + p[1]], [0, 0]);
    return [sum[0] / pts.length, sum[1] / pts.length];
  };
  const cA = calcCentroid(ringA);
  const cB = calcCentroid(ringB);
  if (Math.abs(cA[0] - cB[0]) <= 1e-9 && Math.abs(cA[1] - cB[1]) <= 1e-9) {
    if (pointStrictlyInRing(cA, ringA) && pointStrictlyInRing(cB, ringB)) return true;
  }
  return false;
}

export function detectTerritoryOverlaps(candidateGeojson, existingTerritories = []) {
  const candidateRing = extractOuterRing(candidateGeojson);
  if (!candidateRing) return { has_overlap: false, overlapping_territories: [] };
  const overlapping = [];
  for (const t of existingTerritories) {
    try {
      const ring = extractOuterRing(t.boundary_geojson);
      if (ring && ringsOverlap(candidateRing, ring)) {
        overlapping.push({ id: t.id ?? null, name: t.name });
      }
    } catch {
      // ignore malformed stored geojson
    }
  }
  return { has_overlap: overlapping.length > 0, overlapping_territories: overlapping };
}

export async function createTerritory(db, ctx, input, env = process.env) {
  assertWave634Enabled(env);
  if (!ctx?.workspace_id || !ctx?.project_id) {
    throw new Error('workspace_and_project_required');
  }
  if (!input?.name || !String(input.name).trim()) {
    throw new Error('territory_name_required');
  }
  const kind = input.territory_kind || 'polygon';
  const boundaryJson = input.boundary_geojson ? JSON.stringify(input.boundary_geojson) : null;

  const [existingRows] = await db.execute(
    `SELECT id, name, boundary_geojson FROM field_territories WHERE workspace_id = ? AND project_id = ? AND status = 'active'`,
    [ctx.workspace_id, ctx.project_id]
  );
  const overlapCheck = detectTerritoryOverlaps(input.boundary_geojson, existingRows || []);
  if (overlapCheck.has_overlap && !input.allow_overlap) {
    const err = new Error(`territory_overlap_detected:${overlapCheck.overlapping_territories.map((t) => t.name).join(',')}`);
    err.code = 'TERRITORY_OVERLAP';
    err.overlapping_territories = overlapCheck.overlapping_territories;
    throw err;
  }

  const res = await db.execute(
    `INSERT INTO field_territories
      (workspace_id, project_id, name, territory_kind, boundary_geojson, assigned_user_id, color_hex, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'active')`,
    [
      ctx.workspace_id,
      ctx.project_id,
      String(input.name).trim(),
      kind,
      boundaryJson,
      input.assigned_user_id ?? null,
      input.color_hex || '#1E3A8A',
    ]
  );
  return {
    territory_id: res.insertId ?? res.id ?? null,
    name: String(input.name).trim(),
    territory_kind: kind,
    overlap_warnings: overlapCheck.overlapping_territories,
  };
}

export async function logHouseKnock(db, ctx, pin, knockInput, env = process.env) {
  assertWave634Enabled(env);
  if (!ctx?.workspace_id || !ctx?.project_id) {
    throw new Error('workspace_and_project_required');
  }
  if (!ctx?.user_id) {
    throw new Error('user_id_required');
  }
  if (!pin?.id || !VALID_DISPOSITIONS.has(knockInput?.disposition) || knockInput.disposition === 'unvisited') {
    throw new Error('valid_pin_and_knock_disposition_required');
  }

  let gpsVerified = 0;
  if (hasValidCoords(pin.lat, pin.lng) && hasValidCoords(knockInput.gps_lat, knockInput.gps_lng)) {
    const dist = haversineMeters(Number(pin.lat), Number(pin.lng), Number(knockInput.gps_lat), Number(knockInput.gps_lng));
    if (dist <= 75) gpsVerified = 1;
  }

  await db.execute(
    `INSERT INTO field_canvass_knocks
      (workspace_id, project_id, pin_id, user_id, disposition, gps_lat, gps_lng, gps_verified, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      ctx.workspace_id,
      ctx.project_id,
      pin.id,
      ctx.user_id,
      knockInput.disposition,
      hasValidCoords(knockInput.gps_lat, knockInput.gps_lng) ? Number(knockInput.gps_lat) : null,
      hasValidCoords(knockInput.gps_lat, knockInput.gps_lng) ? Number(knockInput.gps_lng) : null,
      gpsVerified,
      knockInput.notes ?? null,
    ]
  );

  await db.execute(
    `UPDATE field_canvass_pins
     SET disposition = ?,
         next_follow_up_at = ?,
         last_knocked_at = CURRENT_TIMESTAMP,
         knock_count = knock_count + 1,
         notes = COALESCE(?, notes)
     WHERE id = ? AND workspace_id = ? AND project_id = ?`,
    [
      knockInput.disposition,
      knockInput.next_follow_up_at ?? null,
      knockInput.notes ?? null,
      pin.id,
      ctx.workspace_id,
      ctx.project_id,
    ]
  );

  return {
    pin_id: pin.id,
    disposition: knockInput.disposition,
    gps_verified: gpsVerified === 1,
  };
}

// Validates existence in workspace/project and links IDs WITHOUT overwriting pin disposition (protects do_not_knock)
export async function linkHousePinToCustomerAndWork(
  db,
  ctx,
  pinId,
  { contact_id = null, job_id = null, twin_id = null, roof_measure_id = null },
  env = process.env
) {
  assertWave634Enabled(env);
  if (!ctx?.workspace_id || !ctx?.project_id) throw new Error('workspace_and_project_required');
  if (!pinId) throw new Error('pin_id_required');

  const [pinRows] = await db.execute(
    `SELECT id, disposition FROM field_canvass_pins WHERE id = ? AND workspace_id = ? AND project_id = ?`,
    [pinId, ctx.workspace_id, ctx.project_id]
  );
  if (!pinRows?.length) throw new Error('pin_not_found_in_workspace');

  const checks = [
    ['crm_contacts', contact_id, 'contact_not_found_in_workspace'],
    ['field_jobs', job_id, 'job_not_found_in_workspace'],
    ['field_measures', roof_measure_id, 'measure_not_found_in_workspace'],
    ['building_digital_twins', twin_id, 'twin_not_found_in_workspace'],
  ];
  for (const [table, idVal, errMsg] of checks) {
    if (idVal != null) {
      const [rows] = await db.execute(
        `SELECT id FROM ${table} WHERE id = ? AND workspace_id = ? AND project_id = ?`,
        [idVal, ctx.workspace_id, ctx.project_id]
      );
      if (!rows?.length) throw new Error(errMsg);
    }
  }

  await db.execute(
    `UPDATE field_canvass_pins
     SET contact_id = COALESCE(?, contact_id),
         job_id = COALESCE(?, job_id),
         twin_id = COALESCE(?, twin_id),
         roof_measure_id = COALESCE(?, roof_measure_id)
     WHERE id = ? AND workspace_id = ? AND project_id = ?`,
    [contact_id, job_id, twin_id, roof_measure_id, pinId, ctx.workspace_id, ctx.project_id]
  );

  return {
    pin_id: pinId,
    contact_id,
    job_id,
    twin_id,
    roof_measure_id,
    preserved_disposition: pinRows[0].disposition,
  };
}

// Nearest-neighbor route optimizer: strictly skips null/invalid coordinates and do_not_knock pins
export function buildOptimizedCanvassRoute(pins = [], startLat = null, startLng = null, { excludeDoNotKnock = true } = {}) {
  let excludedMissingCoordsCount = 0;
  let excludedDoNotKnockCount = 0;

  const remaining = [];
  for (const p of pins) {
    if (excludeDoNotKnock && p.disposition === 'do_not_knock') {
      excludedDoNotKnockCount += 1;
      continue;
    }
    if (!hasValidCoords(p.lat, p.lng)) {
      excludedMissingCoordsCount += 1;
      continue;
    }
    remaining.push(p);
  }

  if (remaining.length === 0) {
    return {
      stop_count: 0,
      total_distance_miles: 0,
      excluded_missing_coords_count: excludedMissingCoordsCount,
      excluded_do_not_knock_count: excludedDoNotKnockCount,
      stops: [],
    };
  }

  const hasExplicitStart = hasValidCoords(startLat, startLng);
  let curLat = hasExplicitStart ? Number(startLat) : Number(remaining[0].lat);
  let curLng = hasExplicitStart ? Number(startLng) : Number(remaining[0].lng);
  let totalMeters = 0;
  const ordered = [];

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < remaining.length; i += 1) {
      const d = haversineMeters(curLat, curLng, Number(remaining[i].lat), Number(remaining[i].lng));
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const [next] = remaining.splice(bestIdx, 1);
    const legMeters = ordered.length === 0 && !hasExplicitStart ? 0 : bestDist;
    totalMeters += legMeters;
    ordered.push({ ...next, leg_meters: Math.round(legMeters) });
    curLat = Number(next.lat);
    curLng = Number(next.lng);
  }

  return {
    stop_count: ordered.length,
    total_distance_miles: Number((totalMeters / 1609.344).toFixed(2)),
    excluded_missing_coords_count: excludedMissingCoordsCount,
    excluded_do_not_knock_count: excludedDoNotKnockCount,
    stops: ordered,
  };
}

// Dark-gated external parcel/hail enrichment seam (honest spec_only when flag=1 without providerFn)
export async function enrichTerritoryParcelsDarkSeam(territoryId, providerFn = null, env = process.env) {
  assertWave634Enabled(env);
  if (String(env?.territory_property_enrich_enabled ?? '0') !== '1') {
    return { status: 'dark_disabled', enriched_count: 0 };
  }
  if (typeof providerFn !== 'function') {
    return { status: 'spec_only_pending_provider_adapter', enriched_count: 0 };
  }
  return providerFn(territoryId);
}

// D3/D4 View-Model Builder for /field/map territory canvassing screen
export function buildTerritoryMapViewModel({ territory = null, pins = [], brandKey = 'default' } = {}) {
  const counts = {
    total_pins: pins.length,
    unvisited: 0,
    callbacks: 0,
    appointments: 0,
    customers: 0,
    do_not_knock: 0,
  };

  for (const p of pins) {
    if (p.disposition === 'unvisited') counts.unvisited += 1;
    else if (p.disposition === 'callback' || p.disposition === 'interested') counts.callbacks += 1;
    else if (p.disposition === 'appointment_set') counts.appointments += 1;
    else if (p.disposition === 'customer') counts.customers += 1;
    else if (p.disposition === 'do_not_knock') counts.do_not_knock += 1;
  }

  return {
    brand_key: brandKey,
    territory_name: territory?.name || 'All Territories',
    counts,
    pins: pins.map((p) => ({
      id: p.id,
      address_line: p.address_line,
      disposition: p.disposition,
      disposition_label: String(p.disposition || 'unvisited').replace(/_/g, ' '),
      owner_name: p.owner_name || 'Owner not set',
      roof_age_display: Number.isInteger(p.roof_age_years) ? `${p.roof_age_years} yrs` : '—',
      contact_id: p.contact_id ?? null,
      job_id: p.job_id ?? null,
      twin_id: p.twin_id ?? null,
      roof_measure_id: p.roof_measure_id ?? null,
      knock_count: p.knock_count ?? 0,
    })),
  };
}
