// Pack H — CRR 2048 Concepts (Migrations 705-709, all Ship Dark).

export const PACK_H_FLAGS = Object.freeze({
  CRR_2048_LIVE_ENABLED: false,
});

// 04 The Storm Receipt
export function buildStormReceipt({ propertyAddress = '', stormName = '', maxWindMph = null, hailInches = null, twinChanges = [], crewPhotos = [] } = {}) {
  return {
    concept: '04_storm_receipt',
    one_page: true,
    property_address: propertyAddress,
    storm_tested: { storm_name: stormName, max_wind_mph: maxWindMph, hail_inches: hailInches },
    what_changed: twinChanges,
    dated_crew_photos: crewPhotos,
    ship_dark: !PACK_H_FLAGS.CRR_2048_LIVE_ENABLED,
  };
}

// 05 The Roof Passport (belongs to house, transferable on sale)
export function buildRoofPassport({ propertyId, propertyAddress = '', repairs = [], photos = [], warranties = [], verdicts = [] } = {}) {
  return {
    concept: '05_roof_passport',
    property_id: Number(propertyId),
    property_address: propertyAddress,
    transferable_on_sale: true,
    repairs,
    photos,
    warranties,
    verdicts,
  };
}

// 07 Leak Detective (top 3 likely uphill entry points — explicitly labeled as likely causes, never certainty)
export function buildLeakDetectiveHypothesis({ stainLocation = '', roofSlopeFeatures = [] } = {}) {
  const top3 = roofSlopeFeatures.slice(0, 3).map((feat, idx) => ({
    rank: idx + 1,
    entry_point: feat,
    certainty_label: 'Likely cause — requires physical verification before repair',
  }));
  return {
    concept: '07_leak_detective',
    stain_location: stainLocation,
    disclaimer: 'Likely causes only — never a guarantee without on-roof inspection.',
    is_certainty: false,
    likely_entry_points: top3,
  };
}

// 08 The Verdict First (no marketing fluff — findings, evidence photos, if ignored, the fix)
export function buildVerdictFirstDoc({ findings = [], evidencePhotos = [], ifIgnored = '', theFix = '' } = {}) {
  return {
    concept: '08_verdict_first',
    marketing_sections: 0,
    findings,
    evidence_photos: evidencePhotos,
    what_happens_if_ignored: ifIgnored,
    the_fix: theFix,
  };
}

// 09 El Gemelo (bilingual EN/ES Roof Twin + Living Sky)
export function getElGemeloCopy(lang = 'es') {
  if (String(lang).toLowerCase() === 'es') {
    return {
      locale: 'es',
      title: 'El Gemelo del Techo',
      living_sky_label: 'Cielo Vivo — Estado del Clima en Tu Techo',
      verdict_cta: 'Ver el Veredicto',
      storm_receipt_label: 'Recibo de Tormenta',
    };
  }
  return {
    locale: 'en',
    title: 'The Roof Twin',
    living_sky_label: 'Living Sky — Weather Over Your Roof',
    verdict_cta: 'View the Verdict',
    storm_receipt_label: 'Storm Receipt',
  };
}
