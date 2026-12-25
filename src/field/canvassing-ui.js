// Field Territory Canvassing UI helper (Migration 637)
// Lands directly inside the shipped RankHub spine: lead -> bid -> job -> invoice -> paid.
// Ship Dark: enabled = false by default; zero invented prices; zero inline JS handlers.

export const CANVASSING_FLAG_KEY = 'wave637.field_territory_canvassing.enabled';

export const CANVASSING_DISPOSITIONS = Object.freeze([
  { key: 'not_home', label: 'Not Home', nextStage: null, followUpDays: 3 },
  { key: 'left_hanger', label: 'Left Door Hanger', nextStage: null, followUpDays: 5 },
  { key: 'interested', label: 'Interested — Book Inspection', nextStage: 'lead', followUpDays: 1 },
  { key: 'estimate_requested', label: 'Estimate Requested', nextStage: 'bid', followUpDays: 0 },
  { key: 'do_not_knock', label: 'Do Not Knock', nextStage: null, followUpDays: null },
]);

export function defaultCanvassingConfig() {
  return {
    flagKey: CANVASSING_FLAG_KEY,
    enabled: false,
    maxPinsPerSession: 150,
    requirePhotoOnInterested: false,
    autoCreateLeadOnInterested: true,
  };
}

export function buildLeadPayloadFromPin(pin = {}) {
  const disposition = CANVASSING_DISPOSITIONS.find((d) => d.key === pin.disposition);
  if (!disposition || !disposition.nextStage) {
    return null;
  }
  return {
    workspace_id: Number(pin.workspace_id) || 0,
    project_id: Number(pin.project_id) || 0,
    source: 'field_territory_canvassing',
    lifecycle_stage: disposition.nextStage,
    address: String(pin.address || '').trim(),
    contact_name: String(pin.contact_name || '').trim() || 'Property Owner',
    phone: String(pin.phone || '').trim() || null,
    notes: String(pin.notes || '').trim(),
    estimated_value_cents: null,
    canvassing_pin_id: pin.id || null,
  };
}

export function summarizeCanvassingSession(pins = []) {
  const counts = {};
  for (const d of CANVASSING_DISPOSITIONS) counts[d.key] = 0;
  let leadsCreated = 0;
  for (const pin of pins) {
    if (pin && Object.prototype.hasOwnProperty.call(counts, pin.disposition)) {
      counts[pin.disposition] += 1;
      if (pin.disposition === 'interested' || pin.disposition === 'estimate_requested') {
        leadsCreated += 1;
      }
    }
  }
  return {
    totalDoors: pins.length,
    leadsCreated,
    counts,
  };
}
