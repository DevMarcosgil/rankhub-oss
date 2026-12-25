// Number Validation (GHL-448). A phone number checked for shape when a contact is created or its phone changes; the
// answer is raised as `number_validation` { valid, reason, phone, line_type } so a workflow can branch on a bad number.
// The format check applies North American numbering rules or E.164 length. When enabled, a recent
// carrier result already stored for this workspace can supply the line type. Contact writes never call a provider.
import { emitEvent } from './events.js';
import { config } from '../config.js';
import { readCachedLookup } from './phone/lookup-cache.js';
import { toE164 } from './phone/rules.js';

// '' when the number is well formed, else a short machine reason.
export function phoneIssue(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return 'empty';
  const plus = s.startsWith('+');
  const d = s.replace(/\D/g, '');
  if (plus && !(d.startsWith('1') && d.length === 11)) {
    if (d.length < 8) return 'too_short';
    if (d.length > 15) return 'too_long';
    return '';
  }
  const ten = d.length === 11 && d[0] === '1' ? d.slice(1) : d;
  if (ten.length < 10) return 'too_short';
  if (ten.length > 10) return 'too_long';
  const area = ten.slice(0, 3); const exch = ten.slice(3, 6);
  if (!/^[2-9]/.test(area) || /^[2-9]11$/.test(area)) return 'invalid_area_code';
  if (!/^[2-9]/.test(exch) || /^[2-9]11$/.test(exch)) return 'invalid_exchange';
  if (/^(\d)\1{9}$/.test(ten)) return 'repeated_digits';
  if (exch === '555' && /^01\d\d$/.test(ten.slice(6))) return 'reserved_fictional';
  return '';
}

// Inside the transaction that wrote the phone. Raises nothing for an empty phone.
export async function checkPhone(db, scope, contactId, phone) {
  const raw = String(phone ?? '');
  if (!raw.trim()) return null;
  const reason = phoneIssue(raw);
  const payload = { valid: reason === '' ? 'yes' : 'no', reason, phone: raw.slice(0, 40), line_type: 'unknown', checked: 'format' };
  if (!reason && config.crm.workflowCachedPhoneValidation) {
    const e164 = raw.trim().startsWith('+') ? `+${raw.replace(/\D/g, '')}` : toE164(raw);
    const lookup = await readCachedLookup(db, scope.workspaceId, e164);
    if (lookup) {
      payload.checked = 'carrier_cache';
      payload.line_type = lookup.line_type;
      if (!Number(lookup.valid)) {
        payload.valid = 'no';
        payload.reason = 'carrier_invalid';
      }
    }
  }
  await emitEvent(db, scope, 'number_validation', contactId, payload);
  return payload;
}
