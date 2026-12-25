// Harness scaffolding profiles (spec §3.2 + Appendix A disposition 6, the FreeHand flip:
// scaffolding presets help weaker readers and cage frontier ones, so the brief is assembled
// to the reader). A profile changes GUIDANCE and PRESENTATION only — never scope, policy,
// approvals or caps. Model/client quirks live here as data, not code branches.
//
// Resolution order: per-key override (a `profile:<name>` entry in the key's stored scopes
// JSON — capability scopes ignore it) → the caller's SEAT default (Harness Wave 8c: the
// seat profile's profile_name, when the credential is seat-bound or the caller is a seat
// session with a profile) → workspace default (workspaces.settings
// .harness_brief_profile) → client/model profile table → guided.

export const PROFILES = {
  guided: {
    name: 'guided',
    ceiling: 1500,
    guidance: 'New or small-model reader: work one step at a time. Quote the job code and the exact numbers you act on, and ask the owner before anything irreversible, anything that sends, and anything that spends.',
    quirks: { verbosity: 'step-by-step', confirm_style: 'explicit', format: 'checklist' },
  },
  standard: {
    name: 'standard',
    ceiling: 1200,
    guidance: 'Work the board in order: state first, then the action. Quote job codes and amounts in everything you report; confirm before sends, publishes or charges.',
    quirks: { verbosity: 'concise', confirm_style: 'standard', format: 'prose' },
  },
  lean: {
    name: 'lean',
    ceiling: 750,
    guidance: 'Frontier reader: minimal narration. Act within the stated policy; surface only decisions, blockers and money.',
    quirks: { verbosity: 'terse', confirm_style: 'batched', format: 'terse' },
  },
};

// Client/model family → tier, as data. Matched as a substring of the client hint a
// connecting AI (or its key) presents; unknown clients get the guided default.
export const CLIENT_PROFILES = [
  { match: 'opus', tier: 'lean' },
  { match: 'gpt-5', tier: 'lean' },
  { match: 'sonnet', tier: 'standard' },
  { match: 'gpt-4', tier: 'standard' },
  { match: 'haiku', tier: 'guided' },
  { match: 'flash', tier: 'guided' },
  { match: 'mini', tier: 'guided' },
  { match: 'lite', tier: 'guided' },
];

// Rough token estimate for budget enforcement: ~4 chars per token over the JSON form.
// Deliberately conservative and dependency-free; the ceilings carry the headroom.
export function estimateTokens(value) {
  const s = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  return Math.ceil(s.length / 4);
}

export function resolveProfile({ keyScopes = [], seatProfileName = null, workspaceSettings = {}, clientHint = '' } = {}) {
  for (const s of Array.isArray(keyScopes) ? keyScopes : []) {
    const m = /^profile:([a-z]+)$/.exec(String(s).trim());
    if (m && PROFILES[m[1]]) return { ...PROFILES[m[1]], source: 'key' };
  }
  // Wave 8c seat layer: more specific than the workspace, less than the key.
  if (seatProfileName && PROFILES[seatProfileName]) return { ...PROFILES[seatProfileName], source: 'seat' };
  const wsDefault = String(workspaceSettings?.harness_brief_profile || '').trim().toLowerCase();
  if (PROFILES[wsDefault]) return { ...PROFILES[wsDefault], source: 'workspace' };
  const hint = String(clientHint || '').toLowerCase();
  if (hint) {
    for (const row of CLIENT_PROFILES) if (hint.includes(row.match)) return { ...PROFILES[row.tier], source: 'client' };
  }
  return { ...PROFILES.guided, source: 'default' };
}
