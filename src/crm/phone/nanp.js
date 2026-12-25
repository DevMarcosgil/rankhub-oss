// GoHighLevel parity lane C (2026-11-13), D-A2-068: the +1 area codes of the Caribbean and Atlantic countries that share the North
// American Numbering Plan with the US and Canada. With CRM_PHONE_NANP_SPLIT on, a +1 number with one of these area codes counts as that
// country in the allowed calling countries (w92.js), so a US-only list holds a call to, say, Jamaica. US territories (Puerto Rico 787
// and 939, US Virgin Islands 340, Guam 671, Northern Mariana Islands 670, American Samoa 684) stay under US, and US and Canada are
// still not told apart from each other. Pure: no database, no network.
// Source: the country and territory tables of "List of North American Numbering Plan area codes", en.wikipedia.org, read 2026-11-13
// (NANPA assigns the codes). Area codes are public facts, not RankHub data.
import { config } from '../../config.js';

export const nanpSplitOn = () => config.crm?.phoneNanpSplit === true;
export const NANP_AREA_CODES = Object.freeze({
  AG: ['268'], AI: ['264'], BB: ['246'], BM: ['441'], BS: ['242'], DM: ['767'], DO: ['809', '829', '849'], GD: ['473'], JM: ['658', '876'],
  KN: ['869'], KY: ['345'], LC: ['758'], MS: ['664'], SX: ['721'], TC: ['649'], TT: ['868'], VC: ['784'], VG: ['284'],
});
export const NANP_NAMES = Object.freeze({
  AG: 'Antigua and Barbuda', AI: 'Anguilla', BB: 'Barbados', BM: 'Bermuda', BS: 'Bahamas', DM: 'Dominica', DO: 'Dominican Republic', GD: 'Grenada',
  JM: 'Jamaica', KN: 'Saint Kitts and Nevis', KY: 'Cayman Islands', LC: 'Saint Lucia', MS: 'Montserrat', SX: 'Sint Maarten', TC: 'Turks and Caicos Islands',
  TT: 'Trinidad and Tobago', VC: 'Saint Vincent and the Grenadines', VG: 'British Virgin Islands',
});
const BY_AREA = new Map(Object.entries(NANP_AREA_CODES).flatMap(([iso, codes]) => codes.map((c) => [c, iso])));

// The Caribbean or Atlantic country of a +1 number, or null (a US or Canadian number, or not +1 at all).
export function nanpCountry(e164) {
  const digits = String(e164 || '').replace(/^\+/, '');
  if (!/^1\d{10}$/.test(digits)) return null;
  return BY_AREA.get(digits.slice(1, 4)) || null;
}
