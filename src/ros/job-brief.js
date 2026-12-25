// A brief sets expectations. It never grants permission to run a tool.
// Each version is immutable and the job lock serializes simultaneous check-ins.
import { one, q } from '../db.js';
import { fail, str, txRetry } from '../crm/store.js';
import { requireJobAccess, jobFilterSql } from '../field/job-access.js';
import { maskMoneyText } from '../field/team.js';
import { validDay } from './ros-schedule-engine.js';

const day = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
const cadenceDays = { daily: 1, weekly: 7, fortnightly: 14 };
const active = 'SELECT id, job_code FROM field_jobs WHERE workspace_id=? AND project_id=? AND id=? AND archived_at IS NULL AND deleted_at IS NULL';
const versions = `SELECT revision, action, outcome, may_do, ask_first, note, cadence, created_by, created_at,
    DATE_FORMAT(deadline,'%Y-%m-%d') AS deadline, DATE_FORMAT(next_check,'%Y-%m-%d') AS next_check
  FROM ros_job_brief_revisions WHERE workspace_id=? AND project_id=? AND job_id=? ORDER BY revision DESC`;
const text = (value, label, max, min = 1) => {
  if (typeof value !== 'string') fail(400, label + ' must be text.');
  return str(value.replace(/\r\n?/g, '\n'), { label, min, max });
};

// Free text is not a price field. Apply the normal Field mask and also catch
// explicit English and Spanish amounts without obscuring dates or measurements.
const briefText = value => maskMoneyText(String(value ?? '').replace(
  /(?:US\$|\$|\bUSD\b)\s*[-+]?\s*\d(?:\d|[.,](?=\d)|[ \u00a0\u202f](?=\d{3}(?:[^\d]|$)))*|\b\d(?:\d|[.,](?=\d)|[ \u00a0\u202f](?=\d{3}(?:[^\d]|$)))*\s*(?:USD|d[oó]lares?|d[oó]lar|dollars?)\b/giu,
  () => '$***'));
const instructionFields = ['outcome','may_do','ask_first'];
const hasPrices = row => instructionFields.some(key=>row?.[key] && briefText(row[key])!==row[key]);
const editPrices = scope => scope.canMoney === true && scope.canEditMoney === true;

function validate(input) {
  const { action, revision } = input;
  if (!['save', 'checkin', 'close', 'reopen'].includes(action)) fail(400, 'Choose a brief action.');
  if (!['string', 'number'].includes(typeof revision) || !/^(0|[1-9]\d{0,8})$/.test(String(revision))) fail(400, 'Reload this brief before saving.');
  const note = text(input.note ?? '', 'Update', 500, ['checkin', 'close'].includes(action) ? 1 : 0);
  const info = { action, revision: Number(revision), note };
  if (action !== 'save') return info;
  if (!validDay(input.deadline)) fail(400, 'Choose a real deadline.');
  if (typeof input.cadence !== 'string' || !Object.hasOwn(cadenceDays, input.cadence)) fail(400, 'Choose a check-in rhythm.');
  return { ...info, deadline: input.deadline, cadence: input.cadence, outcome: text(input.outcome, 'Outcome', 500),
    may_do: text(input.may_do, 'Allowed steps', 2000), ask_first: text(input.ask_first, 'Ask first', 2000) };
}

export function briefRecords(scopeFor) {
  return {
    async readBrief({ projectId, jobId }) {
      const s = scopeFor({ projectId });
      const ids = [s.workspaceId, s.projectId, jobId];
      const job = await one(active, ids);
      if (!job) fail(404, 'Job not found.');
      await requireJobAccess(s, job.id, 'Job not found.');
      const history = await q(versions + ' LIMIT 50', ids);
      const canEditInstructions = !!s.canEditJobs && (editPrices(s) || !hasPrices(history[0]));
      if (!s.canMoney) {
        for (const row of history) {
          for (const k of ['outcome', 'may_do', 'ask_first', 'note']) row[k] = briefText(row[k]);
        }
      }
      return { job, current: history[0] || null, history, canEditInstructions };
    },

    async updateBrief({ projectId, jobId, input }) {
      const s = scopeFor({ projectId });
      if (!s.canEditJobs || !s.userId) fail(403, 'Permission denied.');
      const changes = validate(input);
      const ids = [s.workspaceId, s.projectId, jobId];
      return txRetry(async (db) => {
        const job = await db.get(active + ' FOR UPDATE', ids);
        if (!job) fail(404, 'Job not found.');
        await requireJobAccess(s, job.id, 'Job not found.', db);
        const current = await db.get(versions + ' LIMIT 1 FOR UPDATE', ids);
        if ((current?.revision ?? 0) !== changes.revision) fail(409, 'This brief has changed. Reload before saving.');
        const { action, note } = changes;
        if ((!current && action !== 'save') || (action === 'reopen') !== (current?.action === 'close')) {
          fail(409, 'This action is unavailable. Reload the job brief.');
        }
        // A masked copy must never replace the owner's source. Ordinary check-ins
        // preserve the locked instructions and accept only the new progress note.
        if (!editPrices(s) && (briefText(note)!==note ||
            (action==='save' && (hasPrices(current) || hasPrices(changes))))) {
          fail(403, 'Only someone with financial editing access can change amounts in a job brief.');
        }
        const data = action === 'save' ? changes : current;
        const revision = changes.revision + 1;
        const today = day();
        const next = new Date(today + 'T00:00:00Z');
        if (action === 'checkin') next.setUTCDate(next.getUTCDate() + cadenceDays[data.cadence]);
        await db.run(`INSERT INTO ros_job_brief_revisions
          (workspace_id,project_id,job_id,revision,action,outcome,may_do,ask_first,deadline,cadence,next_check,note,created_by)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, [...ids, revision, action, data.outcome, data.may_do, data.ask_first,
          data.deadline, data.cadence, action === 'close' ? null : next.toISOString().slice(0, 10), note, s.userId]);
        const saved = await db.get(versions + ' LIMIT 1 FOR UPDATE', ids);
        if (saved?.revision !== revision || saved.action !== action || saved.note !== note ||
            saved.created_by !== s.userId || saved.cadence !== data.cadence || saved.deadline !== data.deadline ||
            saved.next_check !== (action === 'close' ? null : next.toISOString().slice(0,10)) ||
            instructionFields.some(key=>saved[key]!==data[key])) fail(409, 'The saved brief did not match. Reload and try again.');
        return { revision:saved.revision };
      });
    },
  };
}

// Always calculate on read, including missed days. Nothing sends or schedules messages.
export async function dueBriefs(s, today = day()) {
  const filter = await jobFilterSql(s, 'b.job_id');
  const rows = await q(`SELECT b.job_id, b.project_id, j.job_code, b.outcome, b.cadence,
      DATE_FORMAT(b.deadline,'%Y-%m-%d') AS deadline, DATE_FORMAT(b.next_check,'%Y-%m-%d') AS next_check
    FROM ros_job_brief_revisions b
    JOIN field_jobs j ON j.id=b.job_id AND j.workspace_id=b.workspace_id AND j.project_id=b.project_id
    WHERE b.workspace_id=? AND b.project_id=? AND j.archived_at IS NULL AND j.deleted_at IS NULL
      AND b.next_check IS NOT NULL AND (b.deadline<=? OR b.next_check<=?)
      AND NOT EXISTS (SELECT 1 FROM ros_job_brief_revisions n WHERE n.workspace_id=b.workspace_id
        AND n.project_id=b.project_id AND n.job_id=b.job_id AND n.revision>b.revision)${filter.sql}
    ORDER BY b.deadline, b.next_check, b.job_id`, [s.workspaceId, s.projectId, today, today, ...filter.args]);
  return rows.map((r) => ({
    ...r, outcome: s.canMoney ? r.outcome : briefText(r.outcome),
    reason: r.deadline < today ? 'overdue' : r.deadline === today ? 'deadline' : 'checkin',
    href: '/ros/jobs/' + r.job_id + '/brief?project=' + s.projectId,
  }));
}
