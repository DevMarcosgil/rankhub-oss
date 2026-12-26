// Harness > Activation Funnel (Referral pilot Phase A, Dec 26, 2026).
//
// The launch scoreboard read over workspace_activation_events (migration
// 943): first-occurrence stamps — signup, first_file, first_run, paid —
// written by src/activation-events.js at the four choke points. This tool is
// read-only (Tier 0, classified in src/harness/policy.js) and platform-level:
// the funnel spans workspaces, so only the platform workspace (id 1, where
// the operator's own keys live) or an owner browser session may read it. Any
// other workspace gets an empty answer — never another tenant's rows.
import { registerTool } from './registry.js';
import { activationFunnelFor, activationScoreboard } from '../activation-events.js';

registerTool('harness/activation-funnel', async (ctx) => {
  const body = ctx.req?.body || {};
  const query = ctx.req?.query || {};
  const field = (k) => body[k] ?? query[k] ?? ctx.input?.params?.[k];
  // `mode` is the read-path spelling of action: the tool runner strips
  // `action` from read-only (run=false) calls, so agents pass mode=funnel
  // there — the same fallback harness/live-edit uses.
  const action = String(field('action') || query.mode || field('mode') || 'scoreboard').toLowerCase();
  const isPlatform = Number(ctx.workspace?.id) === 1;
  const isOwnerSession = !ctx.req?.auth?.apiKeyId && ['owner', 'admin'].includes(ctx.user?.role);
  if (!isPlatform && !isOwnerSession) {
    return { state: 'empty', message: 'The activation funnel is a platform-level read (it spans workspaces). It is available to the platform workspace and to an owner session — this workspace sees only its own data elsewhere.' };
  }
  try {
    if (action === 'funnel') {
      const workspaceId = Number(field('workspace_id') ?? field('workspace') ?? 0) || null;
      if (!workspaceId) return { state: 'error', statusCode: 400, message: 'funnel needs params.workspace_id.' };
      const funnel = await activationFunnelFor(workspaceId);
      return {
        state: 'ok', funnel,
        computed: 'First-occurrence stamps for one workspace, in funnel order (signup → first_file → first_run → paid). A null occurred_at means the workspace has not reached that step since instrumentation began (migration 943, Dec 26, 2026) — workspaces created earlier carry no retroactive signup stamp.',
      };
    }
    if (action !== 'scoreboard') {
      return { state: 'error', statusCode: 400, message: `Unknown harness/activation-funnel action '${action}'. Reads: scoreboard, funnel.` };
    }
    const board = await activationScoreboard({ limit: field('limit') });
    return {
      state: 'ok', ...board,
      kpis: [
        { label: 'Signups', value: String(board.counts.signup) },
        { label: 'First file ingested', value: String(board.counts.first_file) },
        { label: 'First run', value: String(board.counts.first_run) },
        { label: 'Paid', value: String(board.counts.paid) },
      ],
      computed: 'Per-event totals count workspaces that have EVER reached the step (first-occurrence stamps, migration 943); the workspace list shows the most recent workspaces with each step\'s first timestamp. Stamps exist only from Dec 26, 2026 onward — older workspaces show nulls until they next ingest a file, run a flow, or pay.',
    };
  } catch (e) {
    return { state: 'error', message: `Activation funnel: ${e.message}` };
  }
});
