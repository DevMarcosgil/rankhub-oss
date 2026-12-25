// DNC-as-code — the pure decision (D11, Compliance). The DB wrapper
// (src/crm/dnc.js) gathers the facts; this function orders them. First
// failure wins; quiet hours DEFER (the message can be released later),
// everything else BLOCKS. There is no bypass: no flag, no override
// parameter, no admin exception reaches this function or its caller.
//
// Order (docs/gtm-runners-phase1-design.md):
//   1. invalid number → block invalid_number
//   2. internal suppression → block suppressed
//   3. registry DNC → block dnc_registry
//   4. no granted consent → block no_consent
//   5. recipient-local quiet hours (10:00–20:00) → defer quiet_hours
export function scrubDecision({ e164, suppressed = false, registered = false, consentGranted = false, quiet = { defer: false } } = {}) {
  if (!e164) return { verdict: 'block', reason: 'invalid_number' };
  if (suppressed) return { verdict: 'block', reason: 'suppressed' };
  if (registered) return { verdict: 'block', reason: 'dnc_registry' };
  if (!consentGranted) return { verdict: 'block', reason: 'no_consent' };
  if (quiet && quiet.defer) return { verdict: 'defer', reason: 'quiet_hours' };
  return { verdict: 'allow', reason: '' };
}

export const DNC_REASON_TEXT = {
  invalid_number: 'Not a valid phone number',
  suppressed: 'Number is on the internal suppression list (do not contact)',
  dnc_registry: 'Number is on the Do Not Call registry',
  no_consent: 'No recorded consent to text this number',
  quiet_hours: 'Outside texting hours for the recipient (10 AM–8 PM their time) — deferred, not blocked',
};
