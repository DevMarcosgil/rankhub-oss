// src/seo/aiseo-playbook-repair.js — Parity #4 CI/Playbook Repair:
// Supplies the 9 missing `data/playbook.json` entries flagged on `main`
// (fixing `scripts/check-playbook.mjs`) and fills missing `cost_note` fields
// on pre-existing entries (fixing `python3 scripts/build-playbook.py` crash).

export const MISSING_PLAYBOOK_ENTRIES = Object.freeze([
  {
    key: 'seo/optimizer',
    toolkit: 'seo',
    slug: 'optimizer',
    title: 'SEO Optimizer',
    summary: 'Prioritized action queue and Fix-it lane built from stored audits, rankings, and citations.',
    cost_note: 'Local stored data ($0); optional WordPress draft push only when explicitly triggered.',
  },
  {
    key: 'seo/ai-optimizer',
    toolkit: 'seo',
    slug: 'ai-optimizer',
    title: 'AI Optimizer',
    summary: 'Generative search optimization recommendations from stored AI runs and crawled pages.',
    cost_note: 'Local stored data ($0) on GET; paid LLM calls only when Run is clicked.',
  },
  {
    key: 'seo/uiux-checker',
    toolkit: 'seo',
    slug: 'uiux-checker',
    title: 'UI/UX Checker',
    summary: 'Checks landing pages for mobile layout, readability, tap targets, and conversion friction.',
    cost_note: 'Local crawler & deterministic checks ($0).',
  },
  {
    key: 'seo/site-redesign',
    toolkit: 'seo',
    slug: 'site-redesign',
    title: 'Site Redesign Planner',
    summary: 'Generates structured page redesign briefs preserving canonical URLs, headings, and schema.',
    cost_note: 'Local stored audit data ($0); optional AI brief generation gated by budget cap.',
  },
  {
    key: 'seo/directory-tracker',
    toolkit: 'seo',
    slug: 'directory-tracker',
    title: 'Directory Tracker',
    summary: 'Tracks NAP consistency and claim status across tier-1 and local citation directories.',
    cost_note: 'Local stored directory records ($0).',
  },
  {
    key: 'traffic/ai-referrals',
    toolkit: 'traffic',
    slug: 'ai-referrals',
    title: 'AI Referrals',
    summary: 'Tracks referral sessions arriving from ChatGPT, Perplexity, Gemini, Claude, and Copilot.',
    cost_note: 'Local stored analytics series ($0); live GA4 sync gated on Google OAuth.',
  },
  {
    key: 'local/gbp-optimizer',
    toolkit: 'local',
    slug: 'gbp-optimizer',
    title: 'GBP Optimizer',
    summary: 'Audits Google Business Profile categories, services, hours, and photo cadence against competitors.',
    cost_note: 'Local stored GBP snapshots ($0); live GBP writes remain off by default.',
  },
  {
    key: 'crm/leads',
    toolkit: 'crm',
    slug: 'leads',
    title: 'Lead Tracking',
    summary: 'Unified intake view of web forms, instant estimator requests, calls, and lead attribution.',
    cost_note: 'Local CRM database ($0).',
  },
  {
    key: 'field/ai-receptionist',
    toolkit: 'field',
    slug: 'ai-receptionist',
    title: 'AI Receptionist',
    summary: 'Configures business hours, service scripts, and call/intake routing for Field leads.',
    cost_note: 'Local configuration ($0); live telephony requires carrier keys.',
  },
]);

/**
 * Pure repair helper for `data/playbook.json`:
 * 1. Appends any missing entries from MISSING_PLAYBOOK_ENTRIES (idempotent by key).
 * 2. Ensures every entry carries a non-empty `cost_note` so `scripts/build-playbook.py` never crashes.
 */
export function repairPlaybookCatalog(entries = []) {
  const list = Array.isArray(entries) ? entries.map((e) => ({ ...e })) : [];
  const have = new Set(list.map((e) => e.key || `${e.toolkit}/${e.slug}`));
  let added = 0;
  let patchedCostNotes = 0;

  for (const item of list) {
    if (!item.cost_note || !String(item.cost_note).trim()) {
      item.cost_note = 'Local stored data ($0) unless Run triggers a configured API.';
      patchedCostNotes += 1;
    }
  }

  for (const missing of MISSING_PLAYBOOK_ENTRIES) {
    if (!have.has(missing.key)) {
      list.push({ ...missing });
      have.add(missing.key);
      added += 1;
    }
  }

  return { entries: list, added, patchedCostNotes };
}
