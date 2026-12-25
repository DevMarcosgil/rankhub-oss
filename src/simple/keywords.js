// Service x town keyword generation for Simple setup. Spec 2026-10-04-simple-mode §3.3.
export const SERVICES = {
  roofing: ['roof repair', 'roof replacement', 'gutters', 'storm damage roof', 'metal roof', 'flat roof'],
  repair: ['bathroom remodel', 'kitchen remodel', 'handyman', 'drywall repair', 'painting', 'deck repair'],
  realty: ['sell my house', 'homes for sale', 'land for sale', 'investment property', 'home value'],
};
// Only codes verified in src/data/locations.js. Never guess a code.
// Keys are lowercase for lookup; the brief's display form is { Richmond: 1017874, ... }.
export const TOWNS = { richmond: 1017874, lexington: 1017818, louisville: 1017825 };
export const SUGGESTED_TOWNS = ['Richmond', 'Berea', 'Lexington', 'Nicholasville', 'Winchester', 'Georgetown'];
const MODIFIERS = [(s, t) => `${s} ${t} ky`, (s) => `${s} near me`, (s) => `${s} cost`];

export function townCode(name, fallback) {
  const k = String(name || '').trim().toLowerCase();
  return TOWNS[k] || Number(fallback);
}

export function buildKeywordSet({ services = [], towns = [], fallbackCode = 2840, cap = 60 } = {}) {
  const svc = [...new Set(services.map((s) => String(s).trim().toLowerCase()).filter(Boolean))];
  const twn = [...new Set(towns.map((t) => String(t).trim()).filter(Boolean))];
  const unknownTowns = twn.filter((t) => !TOWNS[t.toLowerCase()]);
  const perTown = svc.length * MODIFIERS.length;
  const rows = []; const seen = new Set(); const dropped = [];
  for (const t of twn) {
    if (perTown && rows.length + perTown > cap) { dropped.push(t); continue; }
    const code = townCode(t, fallbackCode);
    for (const s of svc) for (const m of MODIFIERS) {
      const keyword = m(s, t.toLowerCase());
      const key = `${keyword}|${code}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ keyword, location_code: code, device: 'mobile', tags: 'core' });
    }
  }
  return { rows: rows.slice(0, cap), dropped, unknownTowns };
}
