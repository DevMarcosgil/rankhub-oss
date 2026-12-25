// Locale prompt set for AI Brand Performance (lane 8, HANDOFF gap 1). Built from the project's cities, ZIPs and
// counties (settings.service_areas, else the built-in Central Kentucky list in engines/keywords.js) and its
// service terms (settings.service_terms, else a vertical guessed from the domain/name, else tracked keywords).
// The list is a suggestion: the owner edits it before it is saved, and nothing runs until Run is confirmed.
import { localModifiers } from './keywords.js';

export const MAX_LOCAL_PROMPTS = 30;

const VERTICALS = {
  realty: {
    test: /realt|real-?estate|homes|realtor|properties|land/i,
    terms: ['real estate agent', 'realtor'],
    templates: [
      (c) => `best real estate agent in ${c}`,
      (c) => `who sells land in ${c}`,
      (c) => `top realtor to sell my house in ${c}`,
      (c) => `who should I call to buy a home in ${c}`,
    ],
    county: [(k) => `who sells land in ${k}`, (k) => `best real estate agent in ${k}`],
    zip: [(z) => `real estate agent near ${z}`],
  },
  roofing: {
    test: /roof/i,
    terms: ['roofer', 'roofing company'],
    templates: [
      (c) => `best roofer in ${c}`,
      (c) => `who does flat roof repair in ${c}`,
      (c) => `roof replacement company in ${c}`,
      (c) => `who fixes roof leaks fast in ${c}`,
    ],
    county: [(k) => `best roofing company in ${k}`],
    zip: [(z) => `roofer near ${z}`],
  },
};

function settingsOf(project) {
  const s = project?.settings;
  if (!s) return {};
  if (typeof s === 'object') return s;
  try { return JSON.parse(s) || {}; } catch { return {}; }
}

// "Richmond KY" -> "Richmond KY" and "Richmond Kentucky" alternate, so both spellings get asked.
const kentucky = (c) => String(c).replace(/\bKY\b/, 'Kentucky');

export function verticalOf(project) {
  const hay = `${project?.domain || ''} ${project?.name || ''}`;
  for (const k of ['roofing', 'realty']) if (VERTICALS[k].test.test(hay)) return k;
  return null;
}

export function localPromptSet(project, { trackedKeywords = [], max = MAX_LOCAL_PROMPTS } = {}) {
  const settings = settingsOf(project);
  const mods = localModifiers(project);
  const counties = (settings.service_areas?.counties || []).map(String).filter(Boolean);
  const cities = mods.cities.slice(0, 4);
  const zips = mods.zips.slice(0, 3);
  const vertical = verticalOf(project);
  const customTerms = (settings.service_terms || []).map(String).filter(Boolean);
  const out = [];
  const push = (p) => { const x = String(p).replace(/\s+/g, ' ').trim(); if (x && !out.some((o) => o.toLowerCase() === x.toLowerCase())) out.push(x); };
  if (customTerms.length || !vertical) {
    const terms = customTerms.length ? customTerms : trackedKeywords.map((k) => String(k).replace(/\b(in|near)\b.*$/i, '').trim()).filter(Boolean).slice(0, 3);
    for (const t of terms.slice(0, 4)) {
      cities.forEach((c, i) => push(i % 2 ? `who is the best ${t} in ${kentucky(c)}` : `best ${t} in ${c}`));
      counties.forEach((k) => push(`best ${t} in ${k}`));
      zips.slice(0, 1).forEach((z) => push(`${t} near ${z}`));
    }
  } else {
    const v = VERTICALS[vertical];
    cities.forEach((c, i) => v.templates.forEach((tpl, j) => push(tpl((i + j) % 2 ? kentucky(c) : c))));
    counties.forEach((k) => v.county.forEach((tpl) => push(tpl(k))));
    zips.forEach((z) => v.zip.forEach((tpl) => push(tpl(z))));
  }
  return {
    prompts: out.slice(0, max),
    basis: {
      vertical: customTerms.length ? 'settings.service_terms' : vertical || (trackedKeywords.length ? 'tracked keywords' : 'none'),
      cities, zips, counties, custom: mods.custom,
    },
  };
}
