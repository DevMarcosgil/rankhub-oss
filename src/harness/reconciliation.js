// B2 reconciliation guard (CEO audit F1/F3, 2026-12-20, Claude).
//
// The audit found the flagship project's Brief reporting $0 open A/R while
// Books open items read $2,007 over 2 items: two surfaces, two populations,
// no check anywhere that they agree. This module is that check. It reads the
// Brief, the Books open-items total (the same read Books ar-aging serves),
// and — when an auth is supplied — the field board's "Open jobs" KPI through
// the real dispatch, and reports each pair side by side. It never adjusts a
// number: a mismatch is a finding, printed with both figures, for a human or
// a gate to act on. The gates-level suite (test/harness.ceo-brief-provenance)
// proves it detects the Books-only-A/R divergence; the live Project 2 pass is
// part of the B1–B5 verification.
import { assembleBrief } from './brief.js';
import { openTotals } from '../books/qbo.js';
import { runTool } from '../api/tools.js';

export async function briefReconciliation(workspaceId, projectId, { auth = null } = {}) {
  const brief = await assembleBrief({ workspaceId, projectId, auth: auth || {} });
  const books = await openTotals({ workspaceId, projectId }, 'ar');

  let boardOpenJobs = null;
  let boardNote = null;
  if (auth) {
    try {
      const board = await runTool({ auth, toolkit: 'field', slug: 'board', args: { project: projectId }, log: { error() {} } });
      const kpi = (board.body?.kpis || []).find((k) => k.label === 'Open jobs');
      if (board.status < 300 && kpi) boardOpenJobs = Number(kpi.value);
      else boardNote = `board KPI unavailable (status ${board.status})`;
    } catch (e) { boardNote = `board KPI unavailable (${e.message})`; }
  } else {
    boardNote = 'board KPI not read (no auth supplied)';
  }

  const briefAr = Number(brief.state.money.open_ar_cents || 0);
  const booksAr = Number(books.balance_cents || 0);
  const briefJobs = Number(brief.state.open_jobs || 0);
  const checks = {
    money_match: briefAr === booksAr,
    money_items_match: Number(brief.state.money.open_invoice_count || 0) === Number(books.count || 0),
    jobs_match: boardOpenJobs == null ? null : briefJobs === boardOpenJobs,
  };
  return {
    as_of: new Date().toISOString(),
    workspace_id: Number(workspaceId),
    project_id: Number(projectId),
    brief: {
      open_ar_cents: briefAr,
      open_ar_items: Number(brief.state.money.open_invoice_count || 0),
      open_ar_source: brief.state.provenance?.open_ar?.source_tool || null,
      open_jobs: briefJobs,
    },
    books: { open_ar_cents: booksAr, open_ar_items: Number(books.count || 0), source_tool: 'books/open-items' },
    board: { open_jobs: boardOpenJobs, ...(boardNote ? { note: boardNote } : {}) },
    checks,
    ok: checks.money_match && checks.jobs_match !== false,
  };
}
