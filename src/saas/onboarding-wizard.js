// Setup wizard — the first-run experience for a brand-new RankHub account.
//
// Design rules (owner, Dec 14 2026):
//  - Separate accounts: one login email per person, counted as seats.
//    A workspace is the account; a project is one business inside it.
//  - Every step can be SKIPPED. Skipping never blocks the app — the business
//    runs crude-but-usable and finishes setup later from the checklist.
//  - Same wizard in Classic (/setup) and ROS (/ros/setup). One state store.
//  - No invented prices, no auto-sends, no purchases from the wizard.
// Pure helpers are exported for tests; DB helpers scope every query by
// workspace_id + project_id like the rest of the codebase.
import { q, one } from '../db.js';
import { fail, str, txRetry } from '../crm/store.js';
import { PLAN_ENTITLEMENTS } from './onboarding-engine.js';
import { kits, createFirstProject } from './contractor-setup.js';

export const WIZARD_STEPS = Object.freeze([
  { key: 'business', label: 'Your business', short: 'Name, trade & where you work', unlocks: 'A business profile for your workspace', required: true },
  { key: 'account', label: 'Account & seats', short: 'Your login email and how many people', unlocks: 'A team size guide without changing your subscription', required: false },
  { key: 'team', label: 'Your people', short: 'Invite each person with their own email', unlocks: 'Separate sign-ins and access levels for each teammate', required: false },
  { key: 'services', label: 'Services & greeting', short: 'What you offer and how you answer', unlocks: 'A service list and greeting to review before going live', required: false },
  { key: 'brand', label: 'Your brand', short: 'Logo, colours and fonts — import, upload or start from a palette', unlocks: 'An approved brand kit on proposals, invoices, estimator links and new websites', required: false },
  { key: 'money', label: 'Money basics', short: 'How customers pay you', unlocks: 'Payment preferences and a draft invoice note', required: false },
  { key: 'connect', label: 'Connect tools', short: 'Google, phone and email — all optional', unlocks: 'Calendar sync, business phone and sending email', required: false },
  { key: 'first_job', label: 'First job', short: 'Add one real customer job — or skip and explore', unlocks: 'A real job on the Field board if your plan includes Field', required: false },
]);

export const STEP_KEYS = Object.freeze(WIZARD_STEPS.map((s) => s.key));

// Plain-language seat roles. Stored values are the workspace roles the rest
// of RankHub already enforces (users.role / workspace_members.role).
export const SEAT_ROLES = Object.freeze([
  { value: 'admin', label: 'Admin — runs the office', detail: 'Customers, money, settings. Not the owner.' },
  { value: 'member', label: 'Team member — does the work', detail: 'Jobs, schedule, photos and customers.' },
  { value: 'viewer', label: 'View only — can look, cannot change', detail: 'Good for an accountant or a partner.' },
]);

const EMAIL_RX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

export function emptySteps() {
  return Object.fromEntries(STEP_KEYS.map((k) => [k, { status: 'pending' }]));
}

export function parseSteps(raw) {
  let parsed = {};
  try { parsed = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {}); } catch { parsed = {}; }
  const out = emptySteps();
  for (const key of STEP_KEYS) {
    const s = parsed?.[key];
    if (s && ['done', 'skipped', 'pending'].includes(s.status)) out[key] = { status: s.status, ...(s.data ? { data: s.data } : {}), ...(s.at ? { at: s.at } : {}) };
  }
  return out;
}

// Progress for the checklist header + resume banner. Skipped counts as
// handled — the point of skipping is that setup stops nagging.
export function wizardProgress(steps) {
  const handled = STEP_KEYS.filter((k) => steps[k]?.status === 'done' || steps[k]?.status === 'skipped').length;
  const done = STEP_KEYS.filter((k) => steps[k]?.status === 'done').length;
  const skipped = STEP_KEYS.filter((k) => steps[k]?.status === 'skipped').length;
  return { total: STEP_KEYS.length, handled, done, skipped, pct: Math.round((handled / STEP_KEYS.length) * 100), complete: handled === STEP_KEYS.length };
}

export function nextStepKey(steps, afterKey = null) {
  const start = afterKey ? STEP_KEYS.indexOf(afterKey) + 1 : 0;
  for (let i = Math.max(0, start); i < STEP_KEYS.length; i++) if (steps[STEP_KEYS[i]]?.status === 'pending') return STEP_KEYS[i];
  for (let i = 0; i < STEP_KEYS.length; i++) if (steps[STEP_KEYS[i]]?.status === 'pending') return STEP_KEYS[i];
  return null;
}

// Lenient on purpose: the wizard saves what it can and never traps a new
// user on an optional field. Only the business name + a listed trade are
// truly required, and only on the business step itself.
export function validateStepInput(stepKey, input = {}) {
  if (!STEP_KEYS.includes(stepKey)) fail(400, 'Unknown setup step.');
  const clean = {};
  if (stepKey === 'business') {
    clean.name = str(input.name ?? '', { label: 'Business name', max: 160 });
    clean.trade = typeof input.trade === 'string' && Object.hasOwn(kits, input.trade) ? input.trade : '';
    clean.areas = str(input.areas ?? '', { label: 'Service areas', max: 500 });
    clean.phone = str(input.phone ?? '', { label: 'Business phone', max: 40 });
    clean.email = str(input.email ?? '', { label: 'Business email', max: 254 });
    if (clean.email && !EMAIL_RX.test(clean.email)) fail(400, 'Business email does not look right — fix it or leave it blank.');
    clean.domain = str(input.domain ?? '', { label: 'Website', max: 191 });
  }
  if (stepKey === 'account') {
    const tier = String(input.plan_tier || 'solo').toLowerCase();
    if (!Object.hasOwn(PLAN_ENTITLEMENTS, tier)) fail(400, 'Pick Solo, Growing or Multi-branch.');
    clean.plan_tier = tier;
  }
  if (stepKey === 'team') {
    const emails = String(input.emails || '').split(/[\n,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (emails.length > 25) fail(400, 'Invite up to 25 people at a time.');
    for (const e of emails) if (e.length > 254 || !EMAIL_RX.test(e)) fail(400, `“${e}” does not look like an email address.`);
    const role = String(input.role || 'member');
    if (!SEAT_ROLES.some((r) => r.value === role)) fail(400, 'Pick what these people can do.');
    clean.role = role;
    clean.invites = [...new Set(emails)].map((email) => ({ email, role }));
  }
  if (stepKey === 'services') {
    clean.services = str(input.services ?? '', { label: 'Services', max: 5000 });
    if (clean.services.split('\n').filter((s) => s.trim()).length > 40) fail(400, 'Up to 40 services, one per line.');
    clean.greeting = str(input.greeting ?? '', { label: 'Greeting', max: 600 });
  }
  if (stepKey === 'brand') {
    clean.website_url = str(input.website_url ?? '', { label: 'Website', max: 300 });
    clean.preset = ['roofing', 'trades', 'clean', 'green'].includes(String(input.preset || '')) ? String(input.preset) : '';
    for (const f of ['primary', 'accent', 'background', 'surface', 'text']) {
      const v = str(input[f] ?? '', { label: f, max: 7 });
      if (v && !/^#[0-9a-f]{6}$/i.test(v)) fail(400, 'Brand colours are hex colours like #0f2942.');
      clean[f] = v ? v.toLowerCase() : '';
    }
    for (const f of ['font_heading', 'font_body', 'font_utility']) clean[f] = str(input[f] ?? '', { label: f.replace('_', ' '), max: 80 });
    clean.logo_light_bg = str(input.logo_light_bg ?? '', { label: 'Logo', max: 400000 });
    clean.voice = str(input.voice ?? '', { label: 'Brand voice', max: 600 });
  }
  if (stepKey === 'money') {
    const methods = ['card', 'check', 'cash', 'bank'].filter((m) => input['pay_' + m] === '1');
    clean.pay_methods = methods;
    clean.invoice_note = str(input.invoice_note ?? '', { label: 'Invoice note', max: 300 });
  }
  if (stepKey === 'first_job') {
    clean.customer_name = str(input.customer_name ?? '', { label: 'Customer name', max: 160 });
    clean.job_title = str(input.job_title ?? '', { label: 'Job title', max: 191 });
    clean.address = str(input.address ?? '', { label: 'Job address', max: 500 });
  }
  return clean;
}

// Seat math shown on the account + team steps. `planLimit` is the hard limit
// from an agency SaaS plan when one exists (seatState); otherwise the tier
// cap from PLAN_ENTITLEMENTS applies as a soft guide, never a hard block.
export function seatSummary({ planTier = 'solo', planLimit = null, used = 0, pending = 0 } = {}) {
  const tier = PLAN_ENTITLEMENTS[planTier] || PLAN_ENTITLEMENTS.solo;
  const limit = planLimit != null ? Number(planLimit) : tier.max_seats;
  const left = Math.max(0, limit - used - pending);
  return { tier: tier.tier, tierLabel: tier.label, limit, used, pending, left, full: left <= 0, hard: planLimit != null };
}

const scopeArgs = (scope) => [scope.workspaceId, scope.projectId];

export async function getWizard(scope) {
  if (!scope?.workspaceId || !scope?.projectId) return null;
  const row = await one('SELECT * FROM onboarding_wizard WHERE workspace_id=? AND project_id=?', scopeArgs(scope));
  if (!row) return null;
  return { ...row, steps: parseSteps(row.steps_json) };
}

export async function ensureWizard(scope, userId = null) {
  if (!scope?.workspaceId || !scope?.projectId) fail(400, 'Choose a business.');
  const existing = await getWizard(scope);
  if (existing) return existing;
  await q(`INSERT IGNORE INTO onboarding_wizard (workspace_id, project_id, steps_json, created_by) VALUES (?,?,?,?)`,
    [...scopeArgs(scope), JSON.stringify(emptySteps()), userId]);
  return getWizard(scope);
}

// A new account has no business yet. Create its project and its first
// saved step together. Each save reads the latest step map under lock so
// editing a different step in the other shell cannot erase progress.
export async function saveStep(scope, stepKey, status, data = null, userId = null, expected = undefined) {
  if (!STEP_KEYS.includes(stepKey) || !['done', 'skipped'].includes(status)) fail(400, 'Choose a setup step and action.');
  if (!scope.projectId && !(stepKey === 'business' && status === 'done')) fail(400, 'Add a business first.');
  return txRetry(async db => {
    const projectId = scope.projectId || await createFirstProject(db, scope, data, data.domain);
    const args = [scope.workspaceId, projectId];
    const project = await db.get('SELECT id,name,domain FROM projects WHERE workspace_id=? AND id=? FOR UPDATE', args);
    if (!project) fail(404, 'Business not found.');
    await db.run(`INSERT IGNORE INTO onboarding_wizard (workspace_id, project_id, steps_json, created_by) VALUES (?,?,?,?)`,
      [...args, JSON.stringify(emptySteps()), userId]);
    const row = await db.get('SELECT steps_json FROM onboarding_wizard WHERE workspace_id=? AND project_id=? FOR UPDATE', args);
    const steps = parseSteps(row.steps_json);
    const previous = steps[stepKey];
    if (expected !== undefined && expected !== (previous.at || 'pending')) fail(409, 'This step changed in another tab. Reopen it to review the saved details.');
    if (status === 'done' && stepKey === 'business') {
      if (project.domain && data.domain && project.domain !== data.domain) fail(409, 'The business already has a website. Reopen the step to see it.');
      data = { ...data, domain:project.domain || data.domain };
      await db.run('UPDATE projects SET name=?,domain=? WHERE workspace_id=? AND id=?', [data.name, data.domain, ...args]);
    }
    if (status === 'done' && stepKey === 'first_job') {
      // The route creates the job inline (Dec 20, 2026) and passes its id; an
      // already-existing first job is accepted too. The 409 stays only as a
      // backstop for direct API callers that created nothing.
      let job = data?.job_id
        ? await db.get('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=? AND deleted_at IS NULL AND archived_at IS NULL FOR UPDATE', [...args, data.job_id])
        : null;
      if (!job) job = await db.get('SELECT id FROM field_jobs WHERE workspace_id=? AND project_id=? AND deleted_at IS NULL AND archived_at IS NULL ORDER BY id LIMIT 1 FOR UPDATE', args);
      if (!job) fail(409, 'Create a job in this business first, or skip this step.');
      data = { ...data, job_id:job.id };
    }
    if (previous.status !== 'done' || status !== 'skipped') {
      // Monotonic even when two saves happen in the same millisecond.
      const at = new Date(Math.max(Date.now(), (Date.parse(previous.at) || 0) + 1)).toISOString();
      steps[stepKey] = { status, ...(data ? { data } : {}), at };
    }
    const progress = wizardProgress(steps);
    const next = nextStepKey(steps, stepKey);
    await db.run(`UPDATE onboarding_wizard SET steps_json=?, current_step=?,
      plan_tier=COALESCE(?, plan_tier), completed_at=IF(?, COALESCE(completed_at, NOW(3)), completed_at)
      WHERE workspace_id=? AND project_id=?`,
      [JSON.stringify(steps), next || stepKey, data?.plan_tier || null, progress.complete, ...args]);
    return { projectId, steps, progress, next };
  });
}

export async function dismissWizard(scope) {
  await ensureWizard(scope);
  await q('UPDATE onboarding_wizard SET dismissed_at=NOW(3) WHERE workspace_id=? AND project_id=?', scopeArgs(scope));
}

// Wizard funnel instrumentation (Dec 20, 2026): one row per step view / save /
// skip / dismiss in onboarding_wizard_events (migration 900), so drop-off is
// visible from the first real user onward. Best-effort by design -- a logging
// failure must never break setup.
export async function recordWizardEvent(scope, { step = null, event, shell = null } = {}) {
  try {
    await q('INSERT INTO onboarding_wizard_events (workspace_id, project_id, step_key, event, shell) VALUES (?,?,?,?,?)',
      [scope.workspaceId, scope.projectId || null, step, event, shell]);
  } catch { /* instrumentation never breaks setup */ }
}

// What the Today / Overview setup banner shows. Like resumeBanner, but a
// brand-new tenant (nothing handled yet) gets the banner too -- on their home
// screen the banner IS the welcome. Null = stay quiet (finished or dismissed).
export function setupBanner(wiz) {
  if (!wiz || wiz.dismissed_at || wiz.completed_at) return null;
  const progress = wizardProgress(wiz.steps);
  if (progress.complete) return null;
  const next = nextStepKey(wiz.steps);
  if (!next) return null;
  const step = WIZARD_STEPS.find((s) => s.key === next);
  return { next, label: step.label, handled: progress.handled, total: progress.total, pct: progress.pct, fresh: progress.handled === 0 };
}

// What the resume banner shows on Today / Overview. Null = stay quiet
// (finished, dismissed, or no business yet).
export function resumeBanner(wiz) {
  if (!wiz || wiz.dismissed_at || wiz.completed_at) return null;
  const progress = wizardProgress(wiz.steps);
  if (!progress.handled) return null; // brand-new: the wizard itself is the welcome, no banner yet
  const next = nextStepKey(wiz.steps);
  if (!next) return null;
  const step = WIZARD_STEPS.find((s) => s.key === next);
  return { next, label: step.label, handled: progress.handled, total: progress.total, pct: progress.pct };
}
