// src/ros/strategy-task-bridge.js — Strategy→Tasks execution bridge (2026-12-20, Claude).
// A strategy move (strategy_moves, migration 775) can spawn a REAL task in the Tasks app's own
// store — crm_tasks, written through the same createTaskFull the ROS Tasks app (/ros/tasks) and
// Classic Tasks use — and the bridge reads the task's live status back from crm_tasks on every
// render. No status is copied onto the move or the link, so the two can never drift.
// The link lives in strategy_task_links (migration 910): crm_tasks has no strategy-source field
// (its link columns are job/contact/deal/company/document/note/parent, each engine-validated),
// and strategy_moves' JSON fields are game state that spawning must not mutate.
import { q } from '../db.js';
import { fail, idOf, txRetry } from '../crm/store.js';
import { createTaskFull } from '../crm/tasks-extra.js';
import { BOARD_STATUSES } from '../crm/tasks-w12.js';
import { getSeason, readSeason } from './strategy-turns.js';

const LABELS = Object.fromEntries(BOARD_STATUSES);
// The Tasks app's own status names: completed_at wins, else the board column
// (todo = To do, doing = In progress, done = Done — BOARD_STATUSES in tasks-w12.js).
export function taskStatusOf(task) {
  if (!task) return { status: 'missing', statusLabel: 'Task deleted' };
  const status = task.completed_at ? 'done' : task.board_status === 'doing' ? 'doing' : 'todo';
  return { status, statusLabel: LABELS[status] || status };
}

export function spawnTaskForMove(s, moveId) {
  return txRetry(async db => {
    const id = idOf(moveId, 'Move');
    if (!await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE', [s.workspaceId, s.projectId]))
      fail(404, 'Business not found.');
    const move = await db.get(`SELECT id, vertical, play, market, objective, DATE_FORMAT(due,'%Y-%m-%d') dueOn
      FROM strategy_moves WHERE workspace_id=? AND project_id=? AND id=?`, [s.workspaceId, s.projectId, id]);
    if (!move) fail(404, 'Move not found.');
    const link = await db.get('SELECT task_id FROM strategy_task_links WHERE workspace_id=? AND project_id=? AND move_id=?',
      [s.workspaceId, s.projectId, id]);
    if (link) {
      const existing = await db.get('SELECT id FROM crm_tasks WHERE id=? AND workspace_id=? AND project_id=?',
        [link.task_id, s.workspaceId, s.projectId]);
      if (existing) return { taskId: existing.id, moveId: id, created: false };
      // The linked task is gone (deleted for good): drop the stale link and spawn fresh.
      await db.run('DELETE FROM strategy_task_links WHERE workspace_id=? AND project_id=? AND move_id=?',
        [s.workspaceId, s.projectId, id]);
    }
    const view = await readSeason(db, s, move.vertical);
    const entry = [...view.active, ...view.closed].find(m => m.id === id);
    const title = entry?.title || move.play;
    const objective = typeof move.objective === 'string' ? JSON.parse(move.objective) : move.objective || {};
    const description = [
      objective.note || null,
      objective.owner ? 'Accountable: ' + objective.owner : null,
      objective.metric ? 'Goal: ' + (objective.baseline / 100) + ' → ' + (objective.target / 100) + ' (' + objective.metric + ')' : null,
      'From strategy move #' + id + ' · ' + move.market,
    ].filter(Boolean).join('\n');
    // An internal task (no contact): the W1.2 path the Tasks app itself offers for work that
    // belongs to no customer. Due date is the move's review date.
    const task = await createTaskFull(s, { title, internal: '1', due_date: move.dueOn, description }, db);
    await db.run(`INSERT INTO strategy_task_links (workspace_id, project_id, vertical, move_id, task_id, created_by)
      VALUES (?,?,?,?,?,?)`, [s.workspaceId, s.projectId, move.vertical, id, task.id, s.userId ?? null]);
    return { taskId: task.id, moveId: id, created: true };
  });
}

// Read-through board: the season's moves (via the strategy engine's own read) joined to their
// linked tasks' CURRENT rows in crm_tasks. Nothing is cached; a status changed in the Tasks
// app shows here on the next render.
export async function strategyTaskBoard(s, vertical) {
  const view = await getSeason(s, vertical);
  const moves = [...view.active, ...view.closed];
  const byMove = new Map();
  if (moves.length) {
    const ids = moves.map(m => m.id);
    const links = await q(`SELECT move_id, task_id FROM strategy_task_links
      WHERE workspace_id=? AND project_id=? AND vertical=? AND move_id IN (${ids.map(() => '?').join(',')})`,
      [s.workspaceId, s.projectId, vertical, ...ids]);
    const taskIds = [...new Set(links.map(l => Number(l.task_id)))];
    const tasks = taskIds.length ? await q(`SELECT id, title, board_status, completed_at FROM crm_tasks
      WHERE workspace_id=? AND project_id=? AND id IN (${taskIds.map(() => '?').join(',')})`,
      [s.workspaceId, s.projectId, ...taskIds]) : [];
    const byId = new Map(tasks.map(t => [Number(t.id), t]));
    for (const l of links) byMove.set(Number(l.move_id), byId.get(Number(l.task_id)) || null);
  }
  return {
    vertical, season: view.season,
    rows: moves.map(m => ({
      moveId: m.id, title: m.title, market: m.market, due: m.due, finished: !!m.finished,
      task: byMove.has(m.id) ? { id: byMove.get(m.id)?.id ?? null, ...taskStatusOf(byMove.get(m.id)) } : null,
    })),
  };
}
