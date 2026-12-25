// GoHighLevel parity W9.1 D-A2-056: readable SMS delivery errors. Maps the carrier error codes Twilio reports on a failed text to a
// plain-language cause and fix. Pure: no database, no network. Used by messages.js messageStatus only when CRM_SMS_ERROR_TEXT=1
// (default off); with the flag off the stored delivery_error is exactly what it was. Codes not listed here keep the raw text.
// Only codes whose meaning was checked against Twilio's own pages (twilio.com/docs/messaging/guides/debugging-tools and
// twilio.com/docs/api/errors, 2026-11-13) are listed, and each cause restates Twilio's description without adding one. No cause is
// invented; a fix is given only where the code itself says what to do. Every other code (30034 included, not checked) keeps the raw
// carrier text.
export const SMS_ERRORS = Object.freeze({
  21211: { cause: 'The phone number is not valid.', fix: 'Correct the number on the contact.' },
  21610: { cause: 'This person replied STOP, so the carrier will not deliver to them.', fix: 'Do not text them again unless they reply START.' },
  21614: { cause: 'This is not a valid mobile number.', fix: 'Use a mobile number, or call instead.' },
  30003: { cause: 'The phone is switched off or otherwise unavailable.', fix: '' },
  30004: { cause: 'The number is blocked from receiving this message (for example it is on a block list).', fix: '' },
  30005: { cause: 'The number is unknown and may no longer exist.', fix: 'Check the number on the contact.' },
  30006: { cause: 'The number cannot receive this message (for example a landline).', fix: '' },
  30007: { cause: 'The carrier flagged the message as objectionable (carrier content or spam filtering).', fix: '' },
  30008: { cause: 'The carrier gave an unknown error.', fix: '' },
});

// The plain-language text for a failed text: "Carrier failed (error 30003): <cause> <fix>". Unknown or empty codes return null,
// so the caller keeps the raw text. The result fits the 255-character delivery_error column.
export function readableSmsError(status, code) {
  const c = String(code || '').replace(/\D/g, '').slice(0, 8);
  const info = SMS_ERRORS[c];
  if (!info) return null;
  return `Carrier ${String(status || 'failed')} (error ${c}): ${info.cause}${info.fix ? ` ${info.fix}` : ''}`.slice(0, 255);
}
