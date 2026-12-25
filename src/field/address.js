// src/field/address.js — the one city parser for free-text job addresses (Map "by city", smart-group city rules,
// public share pages). Live check 10/12: three copies had drifted; the calendar copy turned
// "452 Dirksen Hill Road, Beattyville, KY, 41311" into "KY", "537 Market St., Suite 400 Chattanooga, TN 37402" into
// "Suite 400 Chattanooga", "2140 Lantern Ridge Drive Richmond, KY 40475" into "KY 40475" and "…, Lexington Ky" into
// its own bucket. A heuristic, not a geocoder: it never returns a street, and an address with no comma has no city
// unless it reads "... Drive Richmond KY" (a state or ZIP after the city; cityByKnown below matches the rest against
// cities the project already has). Review 10/12: a spelled-out state ("Richmond, Kentucky") is a state, not the city.
const STATES = new Set(('AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY PR').split(' '));
const STATE_NAMES = new Set(['alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut', 'delaware', 'district of columbia', 'florida', 'georgia', 'hawaii', 'idaho', 'illinois', 'indiana', 'iowa', 'kansas', 'kentucky', 'louisiana', 'maine', 'maryland', 'massachusetts', 'michigan', 'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada', 'new hampshire', 'new jersey', 'new mexico', 'new york', 'north carolina', 'north dakota', 'ohio', 'oklahoma', 'oregon', 'pennsylvania', 'rhode island', 'south carolina', 'south dakota', 'tennessee', 'texas', 'utah', 'vermont', 'virginia', 'washington', 'west virginia', 'wisconsin', 'wyoming', 'puerto rico']);
const isState = (w) => STATES.has(String(w || '').replace(/\.$/, '').toUpperCase());
// "KY", "Kentucky", "kentucky", "New York": a state code or a spelled-out state name, as the whole text.
const isStateText = (t) => isState(t) || STATE_NAMES.has(String(t || '').replace(/\.$/, '').toLowerCase());
// How many trailing words of w spell a state (a code or a 1-3 word name); 0 when none. Keeps at least one word.
function stateWords(w) {
  for (let n = Math.min(3, w.length - 1); n >= 1; n--) if (isStateText(w.slice(-n).join(' '))) return n;
  return 0;
}
const ZIP = /^\d{5}(?:-\d{4})?$/;
const STREET_END = /\b(?:st|street|rd|road|ave|avenue|ln|lane|dr|drive|pike|hwy|highway|blvd|boulevard|ct|court|way|pl|place|cir|circle|trl|trail|pkwy|parkway|ter|terrace)\.?$/i;
const UNIT = /^(?:suite|ste|unit|apt|bldg|#)\.?\s*#?[\w-]+\s+/i;

// A segment that is only a state, a ZIP, or "ST 12345" / "Kentucky 40475". Names only while no state was seen yet,
// so "Washington, DC" keeps Washington as the city.
function stateZipOnly(seg, stateSeen) {
  const w = seg.split(' ');
  const body = ZIP.test(w[w.length - 1]) ? w.slice(0, -1) : w;
  if (!body.length) return w.length === 1;
  const t = body.join(' ');
  return stateSeen ? isState(t) && body.length === 1 && !STATE_NAMES.has(t.toLowerCase()) && t.length <= 3 : isStateText(t);
}
// Drop a trailing " ST 12345", " ST", " Kentucky" or " 12345" from inside one segment. found = a state or ZIP went.
function stripStateZip(seg, stateSeen) {
  let w = seg.split(' ');
  let found = false;
  if (w.length > 1 && ZIP.test(w[w.length - 1])) { w = w.slice(0, -1); found = true; }
  const n = stateSeen ? (w.length > 1 && isState(w[w.length - 1]) && w[w.length - 1].replace(/\.$/, '').length === 2 ? 1 : 0) : stateWords(w);
  if (n) { w = w.slice(0, -n); found = true; }
  return { text: w.join(' '), found };
}
const tidy = (s) => (s === s.toLowerCase() || s === s.toUpperCase() ? s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()) : s);

// "2140 Lantern Ridge Drive Richmond" -> "Richmond": the words after the last street suffix, when they hold no digit,
// unit or compass direction. '' otherwise.
const DIRECTION = /^(?:n|s|e|w|ne|nw|se|sw|north|south|east|west)\.?$/i;
function afterStreet(seg) {
  const w = seg.split(' ');
  let i = -1;
  for (let k = 1; k < w.length; k++) if (STREET_END.test(w[k])) i = k;
  const rest = i < 0 ? [] : w.slice(i + 1);
  if (!rest.length || rest.some((x) => /\d/.test(x)) || DIRECTION.test(rest[0]) || /^(?:apt|suite|ste|unit|bldg|#)/i.test(rest[0])) return '';
  return tidy(rest.join(' '));
}

export function cityOf(address) {
  const parts = String(address ?? '').split(',').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
  let tail = 0; let stateSeen = false;
  while (parts.length && stateZipOnly(parts[parts.length - 1], stateSeen)) {
    const last = parts.pop(); tail += 1;
    if (!ZIP.test(last)) stateSeen = true;
  }
  if (!parts.length) return '';
  const stripped = stripStateZip(parts[parts.length - 1], stateSeen);
  const seg = stripped.text.replace(UNIT, '').trim();
  // No comma tail and no state/ZIP at the end: "135 Court Street Plaza" names no city (review 10/12), only
  // "... Drive Richmond KY" does.
  const lone = parts.length < 2 && !tail;
  if (lone && !stripped.found) return '';
  if (!lone && seg && !/\d/.test(seg) && !STREET_END.test(seg) && !isState(seg)) return tidy(seg); // a spelled-out state was already popped above
  return afterStreet(seg);
}

// For an address with no usable comma tail ("2721 Old Rosebud Lexington KY"): the longest of the known cities the
// address ends with (after a trailing state / ZIP), matched on whole words, case-insensitive. '' when none match.
export function cityByKnown(address, known) {
  const words = String(address ?? '').replace(/,/g, ' ').replace(/\s+/g, ' ').trim().split(' ');
  while (words.length > 1 && ZIP.test(words[words.length - 1])) words.pop();
  words.splice(words.length - stateWords(words));
  while (words.length > 1 && ZIP.test(words[words.length - 1])) words.pop();
  const tailText = ` ${words.join(' ').toLowerCase()}`;
  let best = '';
  for (const c of known) { if (c.length > best.length && tailText.endsWith(` ${c.toLowerCase()}`)) best = c; }
  return best;
}
