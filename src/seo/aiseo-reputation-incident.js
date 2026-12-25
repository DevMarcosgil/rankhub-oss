// AISEO-158: incident preparation from operator-entered facts. No external actions.
const LIMITS = {surface: 140, problem: 1000, evidence: 800, owner: 120, verifiedFact: 500, verificationSource: 500};
const LABELS = {surface: 'affected surface', problem: 'observed problem', evidence: 'evidence reference', owner: 'internal owner'};

function boundedText(value, limit) {
  if (typeof value !== 'string' || value.length > limit * 2) return '';
  const clean = value.trim().replace(/\s+/gu, ' ');
  return clean.length <= limit && !/[\x00-\x1f\x7f]/.test(clean) ? clean : '';
}

function isCivilDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function buildReputationIncident(input = {}) {
  const data = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const {kind, observedOn} = data;
  const values = Object.fromEntries(Object.entries(LIMITS).map(([key, limit]) => [key, boundedText(data[key], limit)]));
  const {surface, problem, evidence, owner, verifiedFact, verificationSource} = values;
  const errors = [];
  if (kind !== 'review-storm' && kind !== 'wrong-ai-fact') errors.push('Choose bad-review surge or incorrect AI fact.');
  if (!isCivilDay(observedOn)) errors.push('Enter a real observation date in YYYY-MM-DD format.');
  for (const [key, label] of Object.entries(LABELS)) {
    if (!values[key]) errors.push(`Enter the ${label} (up to ${LIMITS[key]} characters).`);
  }
  for (const [key, label] of [['verifiedFact', 'corrected fact'], ['verificationSource', 'verification source']]) {
    const raw = data[key];
    if (raw != null && (typeof raw !== 'string' || (raw.trim() && !values[key]))) {
      errors.push(`Enter the optional ${label} as plain text (up to ${LIMITS[key]} characters).`);
    }
  }
  if (errors.length) return {status: 'invalid', errors, steps: [], draft: ''};

  const step = (label, action) => ({label, action});
  const observed = `Observation on ${observedOn}, ${surface}: ${problem} Evidence reference: ${evidence}.`;
  const verify = !!(verifiedFact && verificationSource);
  if (kind === 'review-storm') {
    return {
      status: 'ready', errors,
      steps: [
        step('Preserve the review timeline', `${observed} Keep original text, timestamps and counts privately and compare with the usual review volume; do not treat a surge as proof of abuse.`),
        step('Separate service issues from policy concerns', `${owner}: compare the reported concerns with job or service records. Address legitimate issues individually. Consider a manual platform-policy report only if specific evidence supports a policy violation, never solely for a low rating or criticism.`),
        step('Prepare a holding reply', 'Use the draft as a starting point. Leave private customer or job details out, avoid repeating allegations or admitting unverified facts, and do not ask anyone to edit or remove an honest review.'),
        step('Recheck the pattern', `${owner}: set a manual follow-up time, compare the recent review volume and themes, and record which underlying service issue remains unresolved.`),
      ],
      draft: 'Thank you for sharing your concerns. We take feedback seriously and are looking into what happened. If you’d like us to check your experience, please reach us through our usual contact channel rather than posting private details here.',
    };
  }

  return {
    status: 'ready', errors,
    steps: [
      step('Capture the answer as shown', `${observed} Save the exact prompt, answer, cited URLs and location or account context if available. Do not repeat the incorrect claim in public.`),
      verify
        ? step('Confirm the fact and where it comes from', `${owner}: cross-check the operator-supplied correction against ${verificationSource}. Confirm that the source is current and public-safe before quoting it, and check which owned pages or listings disagree.`)
        : step('Find authoritative evidence first', `${owner}: document both the corrected fact and the source that verifies it. Use a current official record or approved owner record; until both are supplied, keep to the holding draft.`),
      verify
        ? step('Prepare a factual correction', 'State only the supplied fact, without repeating the disputed answer. Include only a public-safe authoritative reference when the draft is manually reviewed.')
        : step('Prepare a holding note', 'Avoid endorsing or correcting a specific detail until the authoritative evidence is available. Keep private evidence references out of the note.'),
      step('Recheck the same answer', `${owner}: after any separately authorized correction, manually rerun the same prompt on the same surface, record what changed and check the cited sources. A different answer is not guaranteed.`),
    ],
    draft: verify
      ? `For accuracy, here is the current information: ${verifiedFact}`
      : 'We’re checking the information shown in this answer against our official records. Please use the information on our official channels in the meantime.',
  };
}
