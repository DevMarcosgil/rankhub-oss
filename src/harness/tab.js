// Harness Tab — the data assembler behind the unified Harness home (flag
// HARNESS_TAB, default off; the flag gates only the tab's nav presence and
// pages in src/ros/harness-tab-plugin.js).
//
// One source of truth per section: every section below is assembled from the
// SAME functions the wave surfaces themselves use (assembleBrief, verifyChainStatus,
// listApprovals, getPolicy/roleBudgetStates, aiActivityPanel, listKeys,
// listSops, brainStatus/listSources/searchBrain, getOrgRollup/getRoleRollup) —
// the tab re-implements no math and invents no numbers. A section whose wave
// flag is off reports { available: false, reason: 'not_enabled' }; a read that
// fails reports { available: false, reason: 'not_checked' } — never a guessed
// green. Scoping is workspace+project on every read, and the project is
// resolved INSIDE the workspace first: an id from another workspace is a
// not_found, never the default project (the stress battery's type-201 trap —
// a wrong scoping param silently serving Project 1 — is designed out here:
// the tab names the project it resolved, and both shells render that name).
import { config } from '../config.js';
import { one, q, getPool } from '../db.js';
import { appsFor } from '../entitlements.js';
import { plannerState } from './planner.js';
import { TOOLKITS } from '../ia.js';

export const tabEnabled = () => !!config.harness?.tab;

const off = () => ({ available: false, reason: 'not_enabled' });
const unchecked = (err) => ({ available: false, reason: 'not_checked', error: String(err?.message || err) });
async function section(enabled, fn) {
  if (!enabled) return off();
  try { return await fn(); } catch (err) { return unchecked(err); }
}

export async function assembleTab({ workspaceId, projectId, auth = {}, brainQuery = '' } = {}) {
  const ws = Number(workspaceId);
  const pid = Number(projectId);
  const project = await one('SELECT id, name, domain FROM projects WHERE id = ? AND workspace_id = ?', [pid, ws]);
  if (!project) throw Object.assign(new Error('project not found in this workspace'), { code: 'not_found' });
  const projects = await q('SELECT id, name FROM projects WHERE workspace_id = ? ORDER BY id', [ws]);
  const h = config.harness || {};
  const flags = {
    brief: !!h.brief, worklog: !!h.worklog, policy: !!h.policy, keys: !!h.keys,
    sops: !!h.sops, delegate: !!h.delegate, brain: !!h.brain, org: !!h.org,
    seats: !!h.seats, routines: !!config.flows?.routinesEnabled,
    fieldCapture: !!h.fieldCapture, moneyOut: !!h.moneyOut, detectors: !!h.detectors,
  };

  const tab = {
    project: { id: Number(project.id), name: project.name, domain: project.domain || null },
    projects: projects.map((p) => ({ id: Number(p.id), name: p.name })),
    flags,
    status: null, brief: null, approvals: null, policy: null, worklog: null,
    keys: null, sops: null, brain: null, org: null, seats: null, routines: null,
    detectors: null, payouts: null, fieldCapture: null, viewerSeat: null,
  };

  // ---- Wave 8c: the viewing seat (for the internal-only theme + landing)
  // and the seat's collection visibility, which filters the SOP and Brain
  // sections below by absence when the viewer carries a seat profile.
  let viewerSeatProfile = null;
  if (flags.seats) {
    try {
      const SEATS = await import('./seats.js');
      const seat = await SEATS.seatForAuth(ws, auth || {});
      if (seat?.profile) {
        viewerSeatProfile = seat.profile;
        tab.viewerSeat = { user_id: seat.user_id, profile: seat.profile };
      }
    } catch { /* stays null — not checked */ }
  }

  if (auth.workspace?.id && !(await appsFor(ws)).has('field')) {
    tab.setupOnly = true;
    tab.planner = { setupOnly: true };
    return tab;
  }
  tab.planner = await plannerState({ workspaceId: ws, projectId: pid, auth }).catch(() => null);
  // ---- Status header: chain, today's checkpoint, queue health, flag states.
  // Each sub-read is independent: an unreadable one stays null ("not checked").
  const status = { chain: null, checkpoint: null, queue: null, pending_approvals: null };
  if (flags.worklog) {
    try {
      const W = await import('./worklog.js');
      // Status header uses the checkpoint-anchored verifyChainStatus: the full
      // verifyChain recompute over every work-log row took 21–23 s per render
      // at 359k rows and got the web process killed mid-render (the /harness
      // 503 of 2026-12-27). Full-chain proof stays in the verify/export tools.
      const chain = await W.verifyChainStatus(ws);
      status.chain = { ok: !!chain.ok, entries: chain.entries ?? null, at_sequence_no: chain.at_sequence_no ?? null, reason: chain.reason ?? null,
        verified_from: chain.verified_from ?? null, verified_entries: chain.verified_entries ?? null };
      if (chain.external) status.chain.external = chain.external;
      const cp = await W.latestCheckpoint(ws);
      if (cp) {
        const today = new Date().toISOString().slice(0, 10);
        status.checkpoint = {
          date: cp.checkpoint_date, head_sequence_no: cp.head_sequence_no, entry_count: cp.entry_count,
          signed: !!cp.signature,
          valid: W.verifyCheckpointSignature(
            { workspace_id: cp.workspace_id, checkpoint_date: cp.checkpoint_date, head_sequence_no: cp.head_sequence_no, head_hash: cp.head_hash, entry_count: cp.entry_count },
            cp.signature),
          is_today: cp.checkpoint_date === today,
        };
      } else status.checkpoint = null;
    } catch { /* stays null — not checked */ }
  }
  try {
    // The operator jobStats endpoint counts every tenant. Only include
    // background jobs tagged with the current business in this workspace.
    const jobs = await q(`SELECT state, COUNT(*) AS n FROM jobs WHERE workspace_id=?
      AND JSON_UNQUOTE(COALESCE(JSON_EXTRACT(payload,'$.projectId'),JSON_EXTRACT(payload,'$.project_id')))=?
      GROUP BY state`, [ws, String(pid)]);
    const queue = { queued: 0, running: 0, failed: 0, done: 0 };
    for (const job of jobs) if (Object.hasOwn(queue, job.state)) queue[job.state] = Number(job.n);
    status.queue = queue;
  } catch { /* stays null */ }
  tab.status = status;

  // ---- Approvals + Policy (Wave 3).
  tab.approvals = await section(flags.policy, async () => {
    const P = await import('./policy.js');
    const pending = await P.listApprovals(ws, { status: 'pending', projectId: pid, limit: 50 });
    const recent = (await P.listApprovals(ws, { projectId: pid, limit: 50 })).filter((a) => a.status !== 'pending').slice(0, 10);
    status.pending_approvals = pending.length;
    const { approvalSession } = await import('./approval-session.js');
    const session = await approvalSession(ws, { projectId: pid }).catch(() => null);
    return { available: true, pending, recent, session };
  });
  tab.policy = await section(flags.policy, async () => {
    const P = await import('./policy.js');
    const policy = await P.getPolicy(ws);
    const { states, unroled } = await P.roleBudgetStates(ws);
    const routing = await P.approverRouting(ws);
    return { available: true, policy, roles: states, unroled, routing };
  });

  // ---- Brief (Wave 1).
  tab.brief = await section(flags.brief, async () => {
    const { assembleBrief } = await import('./brief.js');
    return { available: true, brief: await assembleBrief({ workspaceId: ws, projectId: pid, auth }) };
  });

  // ---- Work Log (Wave 2): the same projection the Today panel + work-log pages read.
  tab.worklog = await section(flags.worklog, async () => {
    const { aiActivityPanel } = await import('../ros/work-log.js');
    return { available: true, panel: await aiActivityPanel({ workspaceId: ws, projectId: pid }) };
  });

  // ---- AI API Keys (Wave 4 semantics over the shared key store, src/api/keys.js —
  // the one implementation behind Classic /settings/api-keys and ROS
  // /ros/settings/api-mcp; the tab is a third entrance onto the same machinery).
  tab.keys = await section(true, async () => {
    const K = await import('../api/keys.js');
    return {
      available: true,
      keysEnabled: K.keysEnabled(),
      keys: await K.listKeys(ws),
      toolkitOptions: K.keyToolkitOptions(),
      // Phase 6.2: the workspace's projects, for the key forms' project
      // allowlist checkboxes (none ticked = the key touches every project).
      projectOptions: await q('SELECT id, name FROM projects WHERE workspace_id = ? ORDER BY id', [ws]),
    };
  });

  // ---- SOPs (Wave 5). Wave 8c: the viewer's seat visibility filters the
  // list by absence (curation proposals are an owner surface and stay whole).
  tab.sops = await section(flags.sops, async () => {
    const S = await import('./sops.js');
    return {
      available: true,
      sops: await S.listSops(ws, pid, { collections: viewerSeatProfile?.sop_collections ?? null }),
      curation: await S.curationProposals(ws, pid),
    };
  });

  // ---- Brain (Wave 6): status + sources + documents + collisions + a search box
  // wired to brain_search. Connecting a source stays the owner's consent flow on
  // the Brain screens themselves — the tab links there, it does not shortcut it.
  tab.brain = await section(flags.brain, async () => {
    const SEARCH = await import('./brain/search.js');
    const SOURCES = await import('./brain/sources.js');
    const DOCS = await import('./brain/documents.js');
    const INGEST = await import('./brain/ingest.js');
    const seatCols = viewerSeatProfile?.brain_collections ?? null;
    const allDocs = await DOCS.listDocuments(ws, { projectId: pid, status: null, limit: 20 });
    const out = {
      available: true,
      status: await SEARCH.brainStatus(ws, { projectId: pid, collections: seatCols }),
      sources: await SOURCES.listSources(ws, { projectId: pid }),
      documents: seatCols == null ? allDocs : allDocs.filter((d) => seatCols.includes(d.collection)),
      collisions: await SEARCH.listCollisions(ws, { projectId: pid, status: 'open' }),
      jobs: await INGEST.listIngestJobs(ws, { projectId: pid, limit: 5 }),
      search: null,
    };
    if (brainQuery) {
      out.search = { query: String(brainQuery), results: await SEARCH.searchBrain(ws, { projectId: pid, query: String(brainQuery), limit: 10, collections: seatCols }) };
    }
    return out;
  });

  // ---- Seats (Wave 8c): every seat in the workspace with its profile and
  // bound keys, from the seat store — the tab re-implements no shape.
  tab.seats = await section(flags.seats, async () => {
    const SEATS = await import('./seats.js');
    return { available: true, seats: await SEATS.listSeats(ws), toolkitOptions: TOOLKITS.map((t) => ({ key: t.key, title: t.title })) };
  });

  // ---- Agent Org (Wave 7): lifecycle groups + budget bars + heartbeat, from the
  // same store construction the Agent Library plugin mounts.
  tab.org = await section(flags.org, async () => {
    const { createAgentLibraryStore, createWorkLogWriter } = await import('../agents/library.js');
    const { createFlowStore } = await import('../flows/flow-store.js');
    const ORG = await import('../agents/org.js');
    const pool = getPool();
    const store = createAgentLibraryStore({ pool, flowStore: createFlowStore({ pool }), workLog: createWorkLogWriter(pool) });
    const scope = { workspaceId: ws, projectId: pid };
    const org = await ORG.getOrgRollup(ws, store, scope, tab.projects);
    const rollup = await ORG.getRoleRollup(ws);
    const heartbeat = await ORG.getHeartbeatView(ws).catch(() => null);
    return { available: true, org, rollup, heartbeat };
  });

  tab.routines = await section(flags.routines, async () => {
    const RI = await import('./routines-inbox.js');
    const inbox = await RI.listRoutinesInbox(ws, pid, { limit: 30 });
    const preflight = await RI.preflightAllRoutines(ws, pid);
    status.unread_routines = inbox.counts.unread;
    return { available: true, ...inbox, preflight };
  });

  tab.detectors = await section(flags.detectors, async () => {
    const DET = await import('./detectors.js');
    const report = await DET.runDetectors(ws, { projectId: pid, log: false });
    status.detector_findings = report.findings.length;
    return { available: true, ...report };
  });

  tab.payouts = await section(flags.moneyOut, async () => {
    const MO = await import('./money-out.js');
    const instructions = await MO.listInstructions(ws, pid, { limit: 30 });
    const calendar = await MO.moneyOutCalendar(ws, pid, { days: 56 });
    return { available: true, instructions, calendar };
  });

  tab.fieldCapture = await section(flags.fieldCapture, async () => {
    const FC = await import('./field-capture.js');
    const captures = await FC.listCaptures(ws, pid, { limit: 25 });
    return { available: true, captures };
  });

  return tab;
}
