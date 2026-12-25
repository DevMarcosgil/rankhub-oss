// src/field/address-suggest.js — address suggestions for the typed address boxes (new-job dialog, contact address, public
// Instant Estimator). Pure: turns the geocoder's raw answer into { label, address, city, state, postal, lat, lng } rows.
// The fetching, queue and cache live next to geocodeAddress in src/field/jobs-org.js (suggestAddresses), so a suggestion costs
// the same one geocoder call, under the same provider, 1 req/s queue and cache, as the measure page's address box.
export const SUGGEST_MIN_CHARS = 3;
export const SUGGEST_MAX_CHARS = 200;
export const SUGGEST_LIMIT = 5;

// The text a request carries: trimmed, whitespace collapsed, capped. Under the minimum it is not looked up at all.
export const cleanQuery = (q) => String(q ?? '').replace(/\s+/g, ' ').trim().slice(0, SUGGEST_MAX_CHARS);
export const queryOk = (q) => cleanQuery(q).length >= SUGGEST_MIN_CHARS;

const round6 = (n) => Math.round(Number(n) * 1e6) / 1e6;
const finite = (n) => Number.isFinite(Number(n));
const compact = (street, city, state, postal) => [street, city, [state, postal].filter(Boolean).join(' ')].filter(Boolean).join(', ');

// Google Geocoding results -> rows. A result with no street (a city, a county) is not an address and is dropped.
export function fromGoogle(results, limit = SUGGEST_LIMIT) {
  const out = [];
  for (const r of Array.isArray(results) ? results : []) {
    const part = (type, short) => { const c = (r.address_components || []).find((x) => (x.types || []).includes(type)); return c ? String(short ? c.short_name : c.long_name) : ''; };
    const street = [part('street_number'), part('route')].filter(Boolean).join(' ');
    if (!street) continue;
    const city = part('locality') || part('postal_town') || part('sublocality') || part('administrative_area_level_3');
    const state = part('administrative_area_level_1', true); const postal = part('postal_code');
    const loc = r.geometry?.location;
    out.push({ label: compact(street, city, state, postal), address: street, city, state, postal, lat: loc && finite(loc.lat) ? round6(loc.lat) : null, lng: loc && finite(loc.lng) ? round6(loc.lng) : null });
    if (out.length >= limit) break;
  }
  return out;
}

// Nominatim (addressdetails=1) rows -> rows. The state comes as a full name; the ISO code (US-KY) gives the two letters.
export function fromNominatim(rows, limit = SUGGEST_LIMIT) {
  const out = [];
  for (const r of Array.isArray(rows) ? rows : []) {
    const a = r.address || {};
    if (!a.road) continue;
    const street = [a.house_number, a.road].filter(Boolean).join(' ');
    const city = a.city || a.town || a.village || a.hamlet || a.municipality || '';
    const iso = String(a['ISO3166-2-lvl4'] || '');
    const state = /^[A-Z]{2}-[A-Z0-9]{1,3}$/.test(iso) ? iso.slice(3) : String(a.state || '');
    const postal = String(a.postcode || '').split(';')[0].trim();
    out.push({ label: compact(street, city, state, postal), address: street, city, state, postal, lat: finite(r.lat) ? round6(r.lat) : null, lng: finite(r.lon) ? round6(r.lon) : null });
    if (out.length >= limit) break;
  }
  return out;
}
