import { q, one } from '../db.js';
import { txRetry, fail } from '../crm/store.js';
import { websiteHealth } from './website-health.js';

const join = `FROM website_health_actions h JOIN va_seo_action_queue a ON a.id=h.queue_id
  AND a.workspace_id=h.workspace_id AND a.project_id=h.project_id
  AND a.action_type='website_health' AND a.auto_publish=0
  WHERE h.workspace_id=? AND h.project_id=?`;
const select = `SELECT h.site_key AS site,h.check_key AS \`check\`,h.revision,h.note,
  DATE_FORMAT(h.due,'%Y-%m-%d') AS due, h.updated_by AS updatedBy,
  DATE_FORMAT(h.updated_at,'%Y-%m-%dT%H:%i:%s.%fZ') AS updatedAt,a.status,a.id AS id ` + join;
const open = task => ['queued','in_progress'].includes(task?.status);
const today = () => new Date().toISOString().slice(0,10);

export async function websitePulse({workspaceId,projectId}) {
  const row = await one(`SELECT COUNT(*) AS pending, COUNT(CASE WHEN h.due < UTC_DATE() THEN 1 END) AS late
    ${join} AND a.status IN ('queued','in_progress')`,[workspaceId,projectId]);
  return {open:Number(row.pending),overdue:Number(row.late)};
}

export async function readWebsiteHealth(scope) {
  const report = await websiteHealth(scope);
  const tasks = await q(select,[scope.workspaceId,scope.projectId]);
  const byKey = new Map(tasks.map(t=>[t.site+':'+t.check,t]));
  const asOf = today();
  const summary = {urgent:0,review:0,unknown:0,pass:0,open:0,overdue:0};
  for (const t of tasks) {
    t.open = open(t);
    t.overdue = t.open && !!t.due && t.due < asOf;
    if (t.open) summary.open++;
    if (t.overdue) summary.overdue++;
  }
  for (const site of report.sites) {
    for (const check of site.checks) {
      const key = site.key+':'+check.id;
      check.task = byKey.get(key) || null;
      byKey.delete(key);
      summary[check.status]++;
    }
  }
  // Changing a domain should never strand a work item or transfer evidence to a new site.
  const retired = [...byKey.values()].filter(t=>t.open);
  return {...report,asOf,summary,retired};
}

const allowed = new Set(['site','check','revision','action','confirm','note','due']);
function validate(body) {
  if (!body || typeof body !== 'object' || Object.keys(body).some(k=>!allowed.has(k)) ||
      typeof body.site !== 'string' || !/^[a-f0-9]{24}$/.test(body.site) ||
      typeof body.check !== 'string' || !/^[a-z0-9_-]{1,60}$/.test(body.check) ||
      !Number.isSafeInteger(body.revision) || body.revision<0 || body.confirm!==true ||
      (body.action==='update' && body.note===undefined && body.due===undefined) ||
      !['queue','start','update','resolve','dismiss','reopen'].includes(body.action))
    fail(400,'Confirm the action for the current website check.');
  if (body.note!==undefined && (typeof body.note!=='string' || body.note.length>500 || body.note.includes('\0')))
    fail(400,'Use at most 500 characters for the note.');
  const d = body.due;
  if (d!==undefined && d!==null && (typeof d!=='string' || !/^[1-9]\d{3}-\d\d-\d\d$/.test(d) ||
      !Number.isFinite(Date.parse(d)) || new Date(d).toISOString().slice(0,10)!==d))
    fail(400,'Use a valid due date in YYYY-MM-DD format.');
}

export async function saveWebsiteAction(scope,body) {
  validate(body);
  const {workspaceId,projectId,userId} = scope;
  if (!Number.isSafeInteger(userId) || userId<=0) fail(403,'An owner is required.');
  const {site,check,action,revision} = body;
  const current = (await websiteHealth(scope)).sites.find(s=>s.key===site)?.checks.find(c=>c.id===check);
  const ids = [workspaceId,projectId], key = [...ids,site,check];
  const lookup = select+' AND h.site_key=? AND h.check_key=?';
  return txRetry(async db=>{
    // The parent exists before the first insert. Serialize competing first clicks as well as edits.
    if (!await db.get('SELECT id FROM projects WHERE workspace_id=? AND id=? FOR UPDATE',ids))
      fail(404,'Business not found.');
    const old = await db.get(lookup+' FOR UPDATE',key);
    if (!current && !(old && ['resolve','dismiss'].includes(action))) fail(404,'Website check no longer available.');
    if (revision!==(old?.revision??0)) fail(409,'The fix changed. Refresh this page before trying again.');
    const transitions = !old ? {queue:'queued'} : open(old)
      ? {resolve:'resolved',dismiss:'dismissed',update:old.status,...(old.status==='queued'?{start:'in_progress'}:{})}
      : {reopen:'queued'};
    const next = transitions[action];
    if (!next || (['queue','reopen'].includes(action) && current.status==='pass'))
      fail(409,'That action is unavailable for the current check.');
    const due = body.due===undefined ? old?.due??null : body.due;
    const note = body.note?.trim() ?? old?.note ?? '';
    let id=old?.id;
    if (!old) {
      const href='/ros/grow/website-health?project='+projectId+'#health-'+site+'-'+check;
      const result=await db.run(`INSERT INTO va_seo_action_queue
        (workspace_id,project_id,action_type,page_url,query_text,diagnosis_text,draft_fix_text,status,auto_publish)
        VALUES (?,?,'website_health',?,?,?,?,?,0)`,[...ids,href,check,current.label+' · '+current.detail,current.action||'',next]);
      id=result.insertId;
      await db.run(`INSERT INTO website_health_actions
        (workspace_id,project_id,site_key,check_key,queue_id,revision,due,note,updated_by,updated_at)
        VALUES (?,?,?,?,?,1,?,?,?,UTC_TIMESTAMP(3))`,[...key,id,due,note,userId]);
    } else {
      await db.run(`UPDATE va_seo_action_queue SET status=? WHERE workspace_id=? AND project_id=? AND id=?
        AND action_type='website_health' AND auto_publish=0`,[next,...ids,id]);
      await db.run(`UPDATE website_health_actions SET revision=revision+1,due=?,note=?,updated_by=?,updated_at=UTC_TIMESTAMP(3)
        WHERE workspace_id=? AND project_id=? AND site_key=? AND check_key=?`,[due,note,userId,...key]);
    }
    await db.run(`INSERT INTO website_health_action_events
      (workspace_id,project_id,queue_id,revision,actor_id,operation,status,happened_at)
      VALUES (?,?,?,?,?,?,?,UTC_TIMESTAMP(3))`,[...ids,id,revision+1,userId,action,next]);
    return {action:await db.get(lookup,key)};
  });
}
