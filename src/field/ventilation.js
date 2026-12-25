// src/field/ventilation.js - Roofr lane 4: the optional attic ventilation page of the measure report. Pure: facets in, numbers out.
// Rule (IRC section R806.2, "Ventilation required"): the minimum net free ventilating area is
// 1/150 of the area of the vented space. The 1/300 exception applies when (1) in climate zones 6, 7 and 8 a Class I or II vapor
// retarder is on the warm-in-winter side of the ceiling, or (2) 40 to 50 percent of the required area is provided by ventilators
// in the upper portion of the attic (no more than 3 ft below the ridge, measured vertically) with the balance at the eave or
// cornice. The code edition the county enforces is Marcos's to confirm, so the page says "check it" instead of naming one.
// No product, brand, rate or price appears here on purpose.
import { round2 } from './geometry.js';

export const VENT_RULE = 'IRC R806.2: the minimum net free ventilating area is 1/150 of the area of the vented space.';
export const VENT_EXCEPTIONS = 'The 1/300 exception applies when a Class I or II vapor retarder is installed on the warm-in-winter side of the ceiling in climate zones 6, 7 and 8, or when 40 to 50 percent of the required area is provided by ventilators in the upper portion of the attic (no more than 3 ft below the ridge, measured vertically) and the balance by eave or cornice vents.';
export const VENT_CAUTION = 'Estimate from the measured roof plan area. Check it against the code edition your jurisdiction enforces and against the real attic floor area before ordering. Net free area is the opening the vent allows for air, as marked on the vent, not its size.';
const SQIN = 144;

// Attic floor area is taken as the plan area (seen from above) of every pitched facet. A flat facet (0/12) has no attic space
// to size, so it is left out. A roof drawn with overhangs reads a little larger than the attic floor; the caution line says so.
export function ventilationOf(facets = []) {
  const attic = (facets || []).filter(f => Number(f.pitch ?? 0) > 0).reduce((a, f) => a + Number(f.area_plan_sqft || 0), 0);
  const n150 = attic / 150, n300 = attic / 300;
  return {
    attic_sqft: round2(attic),
    nfa_150_sqft: round2(n150), nfa_150_sqin: round2(n150 * SQIN),
    nfa_300_sqft: round2(n300), nfa_300_sqin: round2(n300 * SQIN),
    upper_min_sqin: round2(n300 * SQIN * 0.4), upper_max_sqin: round2(n300 * SQIN * 0.5),
    lower_min_sqin: round2(n300 * SQIN * 0.5), lower_max_sqin: round2(n300 * SQIN * 0.6),
    rule: VENT_RULE, exceptions: VENT_EXCEPTIONS, caution: VENT_CAUTION,
  };
}
