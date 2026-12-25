// GTM Harness — pure engine (no DB, no I/O). Dobson's system as data and
// math: the five layers in his exact order, each with the gate a layer
// must pass before the next opens; the ten playbooks; the default
// Signal × Role Matrix; the 90-day coverage math (Pillar 2: cover the
// whole market every 90 days); the offer-line formula; and the launch
// campaign seed. Source: the Walker-Dobson playbook distilled in
// ~/workspace/go-to-market-harness/playbook.md (Dec 23, 2026) and the
// approved app mockup. The store (src/gtm/store.js) persists this;
// both shells render it. Nothing here invents a number: the coverage
// math is arithmetic on the owner's own inputs.

export const LAYERS = [
  {
    no: 1, name: 'Foundation', sub: 'CRM + ICP + billing rails',
    gate: 'ICP written, one record per account in the CRM, and the billing rails live — nothing sells until the rails can carry money.',
  },
  {
    no: 2, name: 'Data', sub: 'Accounts, contacts, signals — freshness',
    gate: 'Every list verified twice, DNC scrubbed, existing customers and open deals removed — never send to invalids.',
  },
  {
    no: 3, name: 'Orchestration', sub: 'Scoring, tiers, routing rules',
    gate: 'Two tiers only, the stacking rule written, and routing + write-back rules set — before a single send.',
  },
  {
    no: 4, name: 'Activation', sub: 'Offer, channels, reply handling',
    gate: 'The small ask is live — a free sample of the product itself, not a meeting request — and positive replies are answered in 5 minutes.',
  },
  {
    no: 5, name: 'Measurement', sub: 'Attribution — which campaign made the sale',
    gate: 'Every touch logged as an activity, so a signup traces to the exact message that caused it; positive reply rate read on the board.',
  },
];

export const PLAYBOOKS = [
  { name: 'Foundation Setup', layer: 1 },
  { name: 'Spec-Driven Build', layer: 1 },
  { name: 'List Building & Data', layer: 2 },
  { name: '90-Day Coverage', layer: 2 },
  { name: 'Signal Campaign', layer: 3 },
  { name: 'Recruitment Trigger', layer: 3 },
  { name: 'Small-Ask Offer', layer: 4 },
  { name: 'Infrastructure Setup', layer: 4 },
  { name: 'Pre-Call Research', layer: 4 },
  { name: 'Dead-Campaign Diagnosis', layer: 5 },
];

// The mockup's matrix for the launch ICP, ranked hot → cold. Signals
// decide who goes first — never who goes at all.
export const DEFAULT_SIGNALS = [
  { name: 'Asked for a quote / estimate this week', heat: 'hot', firstMove: 'Call in 5 min' },
  { name: 'Hiring an office manager / dispatcher', heat: 'hot', firstMove: 'Personal note + report' },
  { name: 'Posting jobs from a phone, paper forms in photos', heat: 'warm', firstMove: 'Starter Brain Report' },
  { name: 'Engaged with a Short (watched, commented)', heat: 'warm', firstMove: 'Soft-CTA sequence' },
  { name: 'New Google listing, no website', heat: 'cold', firstMove: 'Track 1 volume' },
];
DEFAULT_SIGNALS.stackRule = 'Stack rule: two warm signals on one account = upgrade to Tier 1. Never act on one signal alone.';
export const STACK_RULE = DEFAULT_SIGNALS.stackRule;

// The generic checklist a new campaign is born with, per layer —
// Dobson's build order (§10 of the playbook) as checkable steps.
export const GENERIC_SEED = {
  1: [
    'ICP written — who, their pain in their words, the dream outcome, the exclusions',
    'One record per account in the CRM — dedupe by company, contacts linked',
    'Offer line built from the ICP',
    'Billing rails live — the product can actually take money',
    'Process map drawn — the motion today vs the system it becomes',
  ],
  2: [
    'TAM mapped — every qualified account in the market, not a sample',
    'Enrichment waterfall — firmographics → technographics → role map → signals; pay only for hits',
    'Verify the list twice — never send to invalids',
    'DNC scrub on every list, every time',
    'Remove existing customers + open deals before any send',
  ],
  3: [
    'Two tiers set — Tier 1 ABM treatment, Tier 2 volume. No third tier.',
    'Signal Matrix ranked hot → cold against this offer',
    'Stacking rule written — never act on one signal',
    'Routing — hot accounts to a human with research pre-done; the rest to sequences',
    'Write-back rules — what enrichment may never overwrite in the CRM',
  ],
  4: [
    'Small ask chosen — a free sample of the product itself, not a meeting request',
    'Infrastructure ready — domains, SPF → DMARC → DKIM, inboxes warmed 14 days',
    'Copy passes the Glance Rule — 3 seconds: the offer, its value, why replying is worth it',
    'Track 1 volume live — full TAM, soft CTA only',
    'Reply handling — positive replies answered in 5 minutes and called; never "just bumping"',
  ],
  5: [
    'North star set — positive reply rate, the only metric that matters',
    'Every touch logged as an activity — a signup traces to the exact message',
    '90-day coverage read — % of TAM touched this cycle, recycle date set',
    'Winning signals fed back into the matrix',
    'Dead-campaign diagnosis run on anything under the bar',
  ],
};

// Campaign #1, pre-loaded from the approved mockup: the real remaining
// launch steps, with the steps already done in reality marked done.
// Tags: 'Marcos' = only the owner can do it; 'Gate' = a hard gate step.
export const LAUNCH_CAMPAIGN = {
  name: 'Finish RankHub — HarnessBiz Launch',
  productName: 'HarnessBiz',
  offerLine: 'We help solo operators turn their files into their own brain — $37/mo, data on their device.',
  icp: {
    who: 'solo operators & small service businesses still running on files and paper',
    pain: 'files and paper', outcome: 'turn their files into their own brain', timeframe: '', excluded: '',
  },
  layers: [
    {
      no: 1, items: [
        { label: 'Price + pitch locked — $37/mo, "Turn your files into your own brain"', done: true },
        { label: 'Name picked — HarnessBiz (public) / RankHub (installed app)', done: true },
        { label: 'ICP defined — solo operators & small service businesses still running on files and paper', done: true },
        { label: 'App-only copy sweep live — every public page sells the paid app, EN + ES', done: true },
        { label: 'Stripe pastes land in the vault — test key, webhook secret, "Rankhub" live key', tag: 'Marcos' },
        { label: 'SMTP app password in + one real proof-send received', tag: 'Marcos' },
        { label: 'Real test-mode rehearsal — declined card, abandoned checkout, wrong-price 409, past-due clock' },
        { label: 'Flip PAID_SIGNUP on — only after the proof-send passes', tag: 'Gate' },
      ],
    },
    {
      no: 2, items: [
        { label: 'TAM mined — Lead Builder campaigns #381 + #383, 97 + 97 prospects pushed to CRM', done: true },
        { label: 'Lists stamped "not outreach-ready" — zero emails by design until this layer passes', done: true },
        { label: 'One record per account in CRM — dedupe by company, contacts linked', done: true },
        { label: 'Enrichment waterfall — firmographics → technographics → role map → signals; pay only for hits' },
        { label: 'DNC scrub on every list, every time', tag: 'Gate' },
        { label: 'Verify the list twice — never send to invalids' },
        { label: 'Remove existing customers + open deals before any send' },
      ],
    },
    {
      no: 3, items: [
        { label: 'Two tiers set — Tier 1 ABM treatment, Tier 2 volume. No third tier.', done: true },
        { label: 'Signal Matrix drafted — signals ranked hot → cold against the offer', done: true },
        { label: 'Signal stacking rule — never act on one signal; stack visits + engagement + opt-ins' },
        { label: 'Routing — hot accounts to a human with research pre-done; the rest to sequences' },
        { label: 'Write-back rules — what enrichment may never overwrite in the CRM' },
        { label: 'Publish Lead Builder workflows w91 (Realty) + w92 (CRR)', tag: 'Marcos' },
      ],
    },
    {
      no: 4, items: [
        { label: 'Small ask chosen — the Starter Brain Report: a free sample of the product itself, not a meeting request', done: true },
        { label: 'iOS TestFlight build #7 queued (tag ios-v0.2.1) · Android debug APK compiling clean', done: true },
        { label: 'Shorts engine running — 4/day to @verticalagentapp, narration + B-roll', done: true },
        { label: 'Founding presale page live with real checkout (flag FOUNDING_PRESALE)' },
        { label: 'Store listings submitted — Apple + Google Play (accounts + assets ready first)' },
        { label: 'Track 1 volume live — full TAM, Glance-Rule copy, soft CTA only' },
        { label: 'Reply handling — positive replies answered in 5 minutes, called, never "just bumping"' },
        { label: 'Buy harnessbiz.com + point the storefront at it', tag: 'Marcos' },
      ],
    },
    {
      no: 5, items: [
        { label: 'North-star set — positive reply rate, "the only metric that matters"', done: true },
        { label: 'Economics on the board — break-even 2 subscribers, ~95.5% cash margin, 7 min/sub/month support ceiling', done: true },
        { label: 'Signup → workspace → paid tracked end-to-end (Stripe events into CEO Dashboard)' },
        { label: 'Every touch logged as an activity — signup traces to the exact message that caused it' },
        { label: '90-day coverage read — % of TAM touched this cycle, recycle date set' },
        { label: 'First-50-subscribers checkpoint — the open-source decision gets revisited here, with data' },
      ],
    },
  ],
};

const pos = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

// Per-inbox daily sending limits as DATED parameters (playbook §7,
// ~/workspace/go-to-market-harness/playbook.md, added Dec 23, 2026).
// These limits drift, so the calculator carries no folklore constant:
// every dated rate travels with the date it was established and its
// source, and coverageMath returns that provenance so both shells print
// it next to the result. A provider with no dated figure is UNVERIFIED —
// use: null — and the calculator then requires an explicit figure from
// the user, labeled user-supplied. The dated default is the LOW end of
// each range (the playbook directs the lower figure until re-verified).
export const SENDING_RATES = [
  {
    key: 'outlook', label: 'Microsoft 365 / Outlook', low: 2, high: 3, use: 2,
    asOf: '2026-12-21', asOfLabel: 'Dec 21, 2026',
    source: 'Aaron Shepherd / GrowthFlare, Dec 21, 2026 — single source, creator claim, not independently verified (OutEngine\u2019s own site still states 3–5/day; the playbook directs the lower figure until re-verified)',
  },
  {
    key: 'blended', label: 'Dobson blended (all providers, follow-ups included)', low: 10, high: 15, use: 10,
    asOf: '2026-12-23', asOfLabel: 'Dec 23, 2026',
    source: 'Dobson corpus (playbook §7) — blended doctrine figure, not per-provider',
  },
  {
    key: 'google', label: 'Google Workspace', low: null, high: null, use: null,
    asOf: null, asOfLabel: null,
    source: 'UNVERIFIED — no per-provider figure in the Dobson corpus and no primary source in hand (playbook §7); no number pinned',
  },
  {
    key: 'smtp', label: 'Private SMTP (Maildoso)', low: null, high: null, use: null,
    asOf: null, asOfLabel: null,
    source: 'UNVERIFIED — the corpus names it as a provider type but states no per-inbox daily limit (playbook §7); no number pinned',
  },
];
export const DEFAULT_SENDING_PROVIDER = 'outlook';
export function sendingRateFor(key) {
  return SENDING_RATES.find((r) => r.key === key) || null;
}

// Dobson's Pillar 2 math: how long until the sending machine touches
// every contact in the market once (× the sequence's touches), and
// whether that fits inside one 90-day cycle. The sends/inbox/day rate is
// resolved from the dated parameter table above: an explicit figure the
// user typed wins (labeled user-supplied), a dated provider parameter
// supplies its low end, an UNVERIFIED provider runs no math until the
// user supplies a figure, and with neither there is NO default rate.
export function coverageMath(input = {}) {
  const tam = pos(input.tam);
  const per = pos(input.contactsPerAccount);
  const inboxes = pos(input.inboxes);
  const touches = pos(input.touchesPerContact, 1);
  const entry = sendingRateFor(input.provider);
  const explicit = pos(input.sendsPerInboxPerDay);
  let perDay = 0;
  let rate;
  if (explicit > 0) {
    perDay = explicit;
    rate = { kind: 'user', perDay, provider: entry?.key ?? null, providerLabel: entry?.label ?? null, asOf: null, asOfLabel: null, source: 'User-supplied rate — entered in the calculator, not a dated parameter.' };
  } else if (entry && entry.use) {
    perDay = entry.use;
    rate = { kind: 'parameter', perDay, provider: entry.key, providerLabel: entry.label, low: entry.low, high: entry.high, asOf: entry.asOf, asOfLabel: entry.asOfLabel, source: entry.source };
  } else if (entry) {
    rate = { kind: 'unverified', perDay: 0, provider: entry.key, providerLabel: entry.label, asOf: null, asOfLabel: null, source: entry.source };
  } else {
    rate = { kind: 'missing', perDay: 0, provider: null, providerLabel: null, asOf: null, asOfLabel: null, source: 'No provider selected and no rate entered — the calculator carries no default sending rate.' };
  }
  let rateNote;
  if (rate.kind === 'parameter') {
    rateNote = `Rate used: ${perDay} sends / inbox / day — ${rate.providerLabel} parameter (${rate.low}–${rate.high}/day as of ${rate.asOfLabel}; low end used). Source: ${rate.source}.`;
  } else if (rate.kind === 'user' && entry && entry.use) {
    rateNote = `Rate used: ${perDay} sends / inbox / day — user-supplied. The ${entry.label} dated parameter is ${entry.low}–${entry.high}/day as of ${entry.asOfLabel}.`;
  } else if (rate.kind === 'user') {
    rateNote = `Rate used: ${perDay} sends / inbox / day — user-supplied (not a dated parameter).`;
  } else if (rate.kind === 'unverified') {
    rateNote = `Rate used: none — ${rate.providerLabel} is UNVERIFIED; no dated parameter exists (playbook §7).`;
  } else {
    rateNote = 'Rate used: none — no provider selected and no rate entered; the calculator assumes no default.';
  }
  const totalContacts = Math.round(tam * per);
  const sendsNeeded = Math.round(totalContacts * touches);
  const dailySends = Math.round(inboxes * perDay);
  const daysToCover = sendsNeeded > 0 && dailySends > 0 ? Math.ceil(sendsNeeded / dailySends) : null;
  const coversIn90 = daysToCover !== null && daysToCover <= 90;
  const recyclesPer90 = daysToCover ? Math.floor(90 / daysToCover) : 0;
  let verdict;
  if (rate.kind === 'unverified') verdict = `${rate.providerLabel} has no dated sending parameter (UNVERIFIED) — enter a sends / inbox / day figure to run this math; it will be labeled user-supplied.`;
  else if (daysToCover === null && rate.kind === 'missing' && tam > 0 && per > 0 && inboxes > 0) verdict = 'Pick a provider rate or enter a sends / inbox / day figure — the calculator assumes no default rate.';
  else if (daysToCover === null) verdict = 'Add a TAM, contacts per account and inboxes — the coverage math needs all three.';
  else if (coversIn90) verdict = `Inside one 90-day cycle — the list can recycle ~${recyclesPer90}× per cycle. Track 1 volume is viable at this TAM.`;
  else verdict = `Over the 90-day line at ${daysToCover} days: add inboxes or narrow the TAM until one cycle covers the whole market.`;
  return { totalContacts, sendsNeeded, dailySends, daysToCover, coversIn90, recyclesPer90, verdict, rate, rateNote };
}

// The playbook's offer formula: "we help [specific ICP] achieve
// [specific tangible result] without [pain] / within [timeframe]".
// Missing fields are dropped, never invented.
export function buildOfferLine(icp) {
  if (!icp || typeof icp !== 'object') return '';
  const clean = (v) => String(v ?? '').trim().replace(/\.$/, '');
  const who = clean(icp.who);
  if (!who) return '';
  let line = `We help ${who}`;
  if (clean(icp.outcome)) line += ` achieve ${clean(icp.outcome)}`;
  if (clean(icp.pain)) line += ` without ${clean(icp.pain)}`;
  if (clean(icp.timeframe)) line += ` within ${clean(icp.timeframe)}`;
  return line + '.';
}

// The hard gate, as a pure function. Input: one entry per layer, in
// order — { no, total, done, overridden }. A layer PASSES only when it
// has items and every one is done. A layer is OPEN when it is the first
// layer, when the layer above passed, or when the owner overrode its
// gate (the override is logged in the store). Anything else is LOCKED:
// its items cannot be completed.
export function layerStates(layers) {
  const sorted = [...(layers || [])].sort((a, b) => a.no - b.no);
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    const l = sorted[i];
    const total = Number(l.total) || 0;
    const done = Number(l.done) || 0;
    const passed = total > 0 && done >= total;
    const open = passed || i === 0 || out[i - 1]?.state === 'passed' || !!l.overridden;
    out.push({ ...l, total, done, passed, overridden: !!l.overridden, state: passed ? 'passed' : open ? 'open' : 'locked' });
  }
  return out;
}

// The 90-day clock. startedOn is a yyyy-mm-dd date (or null). Day 1 is
// the start day itself.
export function dayCounter(campaign, todayStr) {
  const of = Number(campaign?.targetDays) > 0 ? Number(campaign.targetDays) : 90;
  if (!campaign?.startedOn) return { started: false, day: 0, of };
  const start = new Date(`${campaign.startedOn}T00:00:00Z`);
  const today = new Date(`${todayStr}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(today.getTime())) return { started: false, day: 0, of };
  const day = Math.floor((today - start) / 86400000) + 1;
  return { started: true, day: Math.max(day, 1), of };
}
