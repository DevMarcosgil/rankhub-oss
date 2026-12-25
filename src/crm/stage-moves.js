// Stage-move log and the stage-to-stage conversion widget (GHL parity lane D, GHL-375; flag CRM_STAGE_MOVE_LOG, migration 455).
// Before this log nothing recorded which stages a deal passed through, so the dashboard could not count stage-to-stage conversion
// honestly. From the day the flag is on, every move by the board, a bulk move, a workflow, the job sync or the import adds one
// row; the widget counts only what the log holds and says the date it starts from. Nothing before that date is guessed.
import { q, one } from '../db.js';
import { config } from '../config.js';
import { dealVisibilitySql } from './store.js';
import { deniedPipelineIds } from './pipeline-access.js';
import { stageConversion } from './dash-extras-rules.js';

export const SOURCES = ['board', 'bulk', 'workflow', 'job', 'import'];

// Inside the caller's transaction (`db` has run()). A no-op with the flag off or when the stage did not change.
export async function recordStageMove(db, scope, { dealId, from = null, to, by = null, source = 'board' }) {
  if (!config.crm.stageMoveLog) return false;
  if (!dealId || !to || (from != null && Number(from) === Number(to))) return false;
  await db.run('INSERT INTO crm_opportunity_stage_moves (workspace_id, project_id, opportunity_id, from_stage_id, to_stage_id, moved_by, source) VALUES (?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, Number(dealId), from == null ? null : Number(from), Number(to), by ?? scope.userId ?? null, SOURCES.includes(source) ? source : 'board']);
  return true;
}

const col = (key, label, extra = {}) => ({ key, label, ...extra });
// The widget section. Follows the dashboard pipeline filter, the owner and lead-source quick filters, the pipelines and jobs this
// login may see and the only-my-records rule (deals only).
export async function buildStageConversionSection(scope, win, { pipelineId = null, quick = null } = {}) {
  const W = scope.workspaceId; const P = scope.projectId;
  const first = await one('SELECT MIN(moved_at) AS at FROM crm_opportunity_stage_moves WHERE workspace_id=? AND project_id=?', [W, P]);
  const since = first?.at ? new Date(first.at).getTime() : null;
  if (since == null) return { kpis: [], tables: [], note: 'No stage moves recorded yet. Counting starts with the first move made after the stage-move log was switched on.' };
  const denied = new Set((await deniedPipelineIds(scope)).map(Number)); // GHL-103: a pipeline this login may not use stays out of every widget
  const stages = (await q(`SELECT s.id, s.name, s.position, s.kind, s.pipeline_id, p.name AS pipeline FROM crm_stages s JOIN crm_pipelines p ON p.id=s.pipeline_id AND p.workspace_id=s.workspace_id
    WHERE s.workspace_id=? AND p.project_id=?${pipelineId ? ' AND p.id=?' : ''} ORDER BY p.id, s.position, s.id`, [W, P, ...(pipelineId ? [pipelineId] : [])])).filter((s) => !denied.has(Number(s.pipeline_id)));
  const stageIds = new Set(stages.map((s) => Number(s.id)));
  const vis = await dealVisibilitySql(scope, 'o'); // denied pipelines, jobs this login cannot see, only-my-records
  const deals = await q(`SELECT o.id, o.created_at, o.stage_id FROM crm_opportunities o WHERE o.workspace_id=? AND o.project_id=? AND o.archived_at IS NULL${quick?.user ? ' AND o.assignee_id=?' : ''}${quick?.source ? ' AND EXISTS (SELECT 1 FROM crm_contacts qc WHERE qc.id=o.contact_id AND qc.workspace_id=o.workspace_id AND qc.source=?)' : ''}${vis.sql} ORDER BY o.id LIMIT 50000`,
    [W, P, ...(quick?.user ? [quick.user] : []), ...(quick?.source ? [quick.source] : []), ...vis.args]);
  const ids = new Set(deals.map((d) => Number(d.id)));
  const moves = (await q('SELECT opportunity_id, from_stage_id, to_stage_id, moved_at FROM crm_opportunity_stage_moves WHERE workspace_id=? AND project_id=? ORDER BY moved_at, id LIMIT 200000', [W, P]))
    .filter((m) => ids.has(Number(m.opportunity_id)))
    .filter((m) => stageIds.has(Number(m.to_stage_id))) // the figure follows the stages shown: the pipeline filter and the pipelines this login may use
    .map((m) => ({ deal: Number(m.opportunity_id), from: m.from_stage_id == null ? null : Number(m.from_stage_id), to: Number(m.to_stage_id), at: new Date(m.moved_at).getTime() }));
  const rows = stageConversion({ stages, deals: deals.map((d) => ({ id: Number(d.id), created: new Date(d.created_at).getTime(), stage_id: Number(d.stage_id) })), moves, since, win });
  const day = new Date(since).toISOString().slice(0, 10);
  return {
    kpis: [{ label: 'Stage moves recorded', value: moves.filter((m) => m.at >= win.from.getTime() && (win.to == null || m.at <= win.to.getTime())).length, sub: `in the window; the log starts ${day}` }],
    tables: [{ title: 'Stage to stage conversion', columns: [col('pipeline', 'Pipeline'), col('from', 'From stage'), col('to', 'To the next stage'), col('entered', 'Entered', { kind: 'int' }), col('movedOn', 'Moved further', { kind: 'int' }), col('rate', 'Conversion', { align: 'right' })],
      rows: rows.map((r) => ({ ...r, rate: r.rate == null ? '—' : `${r.rate}%` })),
      note: `Counts only moves recorded since ${day}; moves made while the stage-move log was switched off are missing. A deal created before that date counts from its first recorded move. Lost stages are left out.` }],
  };
}
