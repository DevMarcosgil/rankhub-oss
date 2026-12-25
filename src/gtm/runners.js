// GTM Executors Phase 1 — pure runner rules (no DB, no I/O): the mode
// gate, the claim key that makes enrichment exactly-once, the per-contact
// cost cap, and recipient-local quiet hours. The store
// (src/gtm/runner-store.js) and the waterfall (src/gtm/waterfall.js)
// enforce these against real rows; design: docs/gtm-runners-phase1-design.md.

export const MODES = ['manual', 'assisted', 'auto'];

const DEFS = [
  {
    key: 'enrichment-waterfall',
    name: 'Enrichment Waterfall',
    blurb: 'Enrich a Lead Builder list cheapest-source-first (DataForSEO, then Firecrawl), then find + verify an email (MillionVerifier) for contacts that still have none — a verified email lands on the contact and flips it outreach-ready. Cost-capped per contact, exactly-once.',
    tiers: ['dataforseo', 'firecrawl', 'emailfind'],
  },
  {
    key: 'foundation-probes',
    name: 'Foundation Probes',
    blurb: 'Check the sending foundation before launch: SPF/DKIM/DMARC on the from-domain, tracking params on campaign links, and that the from-address sits on a verified domain. Fixture-fed, no live lookups.',
    tiers: [],
  },
  {
    key: 'measurement-verdicts',
    name: 'Measurement Verdicts',
    blurb: 'Classify campaign replies, compute the positive-reply rate against the campaign north-star target, and draft a kill / hold / graduate PROPOSAL with its evidence. A proposal only — it never changes campaign status.',
    tiers: [],
  },
  {
    key: 'activation-drafter',
    name: 'Activation Drafter',
    blurb: 'Draft a multi-touch outreach sequence from the campaign ICP + offer and the enrichment on each contact. Drafts only — every draft lands as a Tier-2 approval; this runner never sends.',
    tiers: [],
    allowedModes: ['assisted'],
  },
  {
    key: 'signal-watcher',
    name: 'Signal Watcher',
    blurb: 'Watch recorded signal batches (job posts, leadership changes, funding, tech installs) and write scored signals onto the campaign, exactly-once.',
    tiers: [],
  },
];

export function runnerDef(key) {
  return DEFS.find((d) => d.key === key) || null;
}

export function runnerDefs() {
  return DEFS.map((d) => ({ ...d, tiers: [...(d.tiers || [])] }));
}

// A def may restrict its modes (Phase 3): the activation drafter is
// assisted-only — auto-send does not exist, so an 'auto' drafter is a
// contradiction the registry refuses here, before any run starts.
export function modeAllowedFor(key, mode) {
  const def = runnerDef(key);
  if (!def) return { ok: false, reason: `Unknown runner '${key}'.` };
  if (!MODES.includes(mode)) return { ok: false, reason: `Unknown runner mode '${mode}'.` };
  if (Array.isArray(def.allowedModes) && !def.allowedModes.includes(mode)) {
    return { ok: false, reason: `The ${def.name} runner only runs in ${def.allowedModes.join('/')} mode.` };
  }
  return { ok: true };
}

// The mode gate. manual = a human does the step (the runner never runs);
// assisted = the runner prepares and executes only on the owner's tap
// (confirm); auto = the runner executes (irreversible effects still ride
// the approvals system — Phase 1's runner has none).
export function canExecute(mode, { confirm = false } = {}) {
  if (!MODES.includes(mode)) return { ok: false, reason: `Unknown runner mode '${mode}'.` };
  if (mode === 'manual') return { ok: false, reason: 'This step is set to manual — a human does it; the runner does not run.' };
  if (mode === 'assisted' && !confirm) return { ok: false, reason: 'Assisted mode needs the owner tap: re-run with confirm=1 to execute.' };
  return { ok: true };
}

// Phone normalization with the same rules as crm/messaging.normalizeAddress
// (the phone branch): 10 digits → +1…, 11 starting with 1 → +…, an explicit
// + with 8–15 digits passes; anything else is not a number.
export function toE164(raw) {
  const s = String(raw || '').trim();
  const d = s.replace(/[^\d+]/g, '');
  const digits = d.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return d.startsWith('+') && digits.length >= 8 && digits.length <= 15 ? `+${digits}` : '';
}

// Exactly-once identity for a contact: phone first (a texting list is a
// phone list), then email, then the CRM id. Null = nothing stable to claim.
export function claimKeyFor(contact = {}) {
  const phone = toE164(contact.phone);
  if (phone) return phone;
  const email = String(contact.email || '').trim().toLowerCase();
  if (email) return email;
  if (contact.id != null && contact.id !== '') return `contact:${contact.id}`;
  return null;
}

// The per-contact cap is integer cents (repo money rule); the ledger is
// micro-dollars so sub-cent provider charges reconcile exactly.
export const microPerCent = 10000;
export function costAllowed(spentMicro, nextMicro, capCents) {
  const cap = Math.max(0, Number(capCents) || 0) * microPerCent;
  return Number(spentMicro || 0) + Number(nextMicro || 0) <= cap;
}

// TCPA quiet hours, recipient-local: sends allowed 10:00–20:00 in the
// contact's own timezone. An unknown timezone cannot be judged
// recipient-local, so it never defers — the gap is surfaced, not hidden.
export function quietHoursVerdict(timezone, now = new Date()) {
  const tz = String(timezone || '').trim();
  if (!tz) return { defer: false, unknownTz: true };
  let hour;
  try {
    hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(now));
  } catch {
    return { defer: false, unknownTz: true };
  }
  if (!Number.isFinite(hour)) return { defer: false, unknownTz: true };
  return { defer: hour < 10 || hour >= 20, unknownTz: false, localHour: hour };
}
