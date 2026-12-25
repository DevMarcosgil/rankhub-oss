// Area-code time zones for intake consent. A recipient's zone comes from a stated IANA zone or from
// the phone's area code. An unknown code stays unconfirmed. There is no office-wide default.
import { validZone } from './comm-rules.js';

const EASTERN = [
  '216', '220', '234', '260', '276', '304', '317', '326', '330', '380', '419', '423', '434', '440',
  '463', '502', '513', '540', '567', '571', '574', '606', '614', '681', '703', '740', '757', '765',
  '804', '859', '865', '937',
];
const CENTRAL = [
  '217', '219', '224', '270', '309', '312', '331', '364', '615', '618', '629', '630', '708', '731',
  '773', '779', '815', '847', '872', '901', '931',
];
const MOUNTAIN = ['303', '385', '480', '505', '602', '623', '719', '720', '801'];
const PACIFIC = ['206', '213', '253', '310', '323', '424', '425', '503', '971'];

const ZONES = new Map();
for (const code of EASTERN) ZONES.set(code, 'America/New_York');
for (const code of CENTRAL) ZONES.set(code, 'America/Chicago');
for (const code of MOUNTAIN) ZONES.set(code, 'America/Denver');
for (const code of PACIFIC) ZONES.set(code, 'America/Los_Angeles');

// Mixed or uncovered codes (812 and 930 in Indiana, most of the NANP) are absent on purpose.
export function areaCodeOf(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  return ten.length === 10 ? ten.slice(0, 3) : '';
}

export function zoneForAreaCode(code) {
  return ZONES.get(String(code || '')) || null;
}

// stated: a zone the payload already carried. phone: the number this consent attaches to.
// Returns { tz, source }. source is stated, area_code, or unconfirmed. tz is null when unconfirmed.
export function recipientZone({ stated = '', phone = '' } = {}) {
  const named = String(stated || '').trim();
  if (named && validZone(named)) return { tz: named, source: 'stated' };
  const fromArea = zoneForAreaCode(areaCodeOf(phone));
  if (fromArea) return { tz: fromArea, source: 'area_code' };
  return { tz: null, source: 'unconfirmed' };
}
