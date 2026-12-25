// src/memberships/strings.js - the member portal's wording (GHL parity W8.4 S-093, Batch P).
// The words live in data/member-strings.json (English + Spanish to start). The portal language setting picks the pack;
// a language with no pack, and a key a pack does not carry, fall back to English. Read only with
// CRM_MEMBERS_PORTAL_STRINGS on - with it off the pages keep their built-in English text.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
let cache = null;
export const stringPacks = () => (cache ||= JSON.parse(fs.readFileSync(path.join(here, '../../data/member-strings.json'), 'utf8')));
// The pack for a language tag ('es-MX' tries 'es-mx', then 'es', then English).
export function stringsFor(lang) {
  const packs = stringPacks();
  const want = String(lang || 'en').toLowerCase();
  const pack = packs[want] || packs[want.split('-')[0]] || {};
  return { ...packs.en, ...pack };
}
