// All mutations run under the launch project's row lock. Never include these
// results in business_launch or in a provider request.
import { randomBytes } from 'node:crypto';
import { config } from '../config.js';
import { fallbackApps } from '../entitlements.js';
import { activity, fail, validateFieldDefs } from '../crm/store.js';
import { journeyPipelineIn } from '../journey-sync.js';

const ids = s => [s.workspaceId, s.projectId];
async function requireOwner(db,s) {
  const owner = await db.get(`SELECT w.plan FROM workspaces w JOIN workspace_members m ON m.workspace_id=w.id
    JOIN users u ON u.id=m.user_id AND u.workspace_id=w.id
    WHERE w.id=? AND m.user_id=? AND m.role='owner' AND u.role='owner' FOR UPDATE`,[s.workspaceId,s.userId]);
  if (!owner) fail(403,'Only the owner can manage this connection.');
  const apps = await db.all('SELECT app,status FROM workspace_apps WHERE workspace_id=? FOR UPDATE',[s.workspaceId]);
  const crm = apps.length ? apps.some(r=>r.app==='crm' && r.status==='active') : fallbackApps(owner.plan).has('crm');
  if (!crm) fail(403,'Enable CRM or remove the form link.');
}

export async function prepareCapture(db,s,row,brief) {
  await requireOwner(db,s);
  const args = ids(s);
  if (row.draft_form_id && await db.get('SELECT id FROM crm_forms WHERE workspace_id=? AND project_id=? AND id=? FOR UPDATE',
    [...args,row.draft_form_id])) return;
  const pipeline = await journeyPipelineIn(db,s);
  const stage = await db.get(`SELECT id FROM crm_stages WHERE workspace_id=? AND pipeline_id=? AND kind='open'
    ORDER BY position,id LIMIT 1 FOR UPDATE`,[s.workspaceId,pipeline.id]);
  if (!stage) fail(409,'Add an open stage to the default pipeline in CRM.');
  const title = 'Service request · '+brief.name;
  const fields = validateFieldDefs([
    {key:'service',label:'Which service are you interested in?',type:'select',options:brief.services,required:true},
    {key:'details',label:'Tell us about the project and your timing',type:'textarea'},
  ]);
  const result = await db.run(`INSERT INTO crm_forms
    (token,workspace_id,project_id,title,stage_id,fields,form_type,create_opportunity,active)
    VALUES (?,?,?,?,?,?,'form',1,0)`,[randomBytes(32).toString('hex'),...args,title,stage.id,JSON.stringify(fields)]);
  await db.run('UPDATE seo_launch_versions SET draft_form_id=? WHERE workspace_id=? AND project_id=? AND revision=?',
    [result.insertId,...args,row.revision]);
  await activity(db,s,'form.created',result.insertId,title);
}

// An active form must still belong to the project and route to an open stage.
const eligible = `FROM crm_forms f JOIN crm_stages st ON st.workspace_id=f.workspace_id AND st.id=f.stage_id
  JOIN crm_pipelines p ON p.id=st.pipeline_id AND p.workspace_id=f.workspace_id AND p.project_id=f.project_id
  WHERE f.workspace_id=? AND f.project_id=? AND f.active=1 AND f.form_type='form' AND f.create_opportunity=1 AND st.kind='open'
  AND (f.opens_at IS NULL OR f.opens_at<=UTC_TIMESTAMP(3))
  AND (f.closes_at IS NULL OR f.closes_at>UTC_TIMESTAMP(3))`;
export async function requireCapture(db,s,id) {
  await requireOwner(db,s);
  if (!['string','number'].includes(typeof id) || !/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(+id)) fail(400,'Choose a form.');
  const form = await db.get('SELECT f.id,f.token '+eligible+' AND f.id=? FOR UPDATE',[...ids(s),id]);
  if (!form) fail(409,'Select an active lead form for this business or remove the link.');
  return form;
}

export async function captureState(db,s,row,crm) {
  const linked = !!row?.lead_form_id;
  if (!crm || !row) return {linked,forms:[]};
  const params = ids(s);
  const forms = await db.all('SELECT f.id,f.title,st.name AS stage '+eligible+' ORDER BY f.id DESC LIMIT 100',params);
  const draft = row.draft_form_id ? await db.get('SELECT id,title,active FROM crm_forms WHERE workspace_id=? AND project_id=? AND id=?',
    [...params,row.draft_form_id]) : null;
  const selected = linked ? await db.get('SELECT f.id,f.token,f.title,st.name AS stage '+eligible+' AND f.id=?',
    [...params,row.lead_form_id]) : null;
  if (!selected) return {linked,forms,draft};
  const stats = await db.get(`SELECT COUNT(DISTINCT sub.contact_id) AS contacts, COUNT(DISTINCT o.id) AS deals,
      COUNT(DISTINCT CASE WHEN o.status='won' THEN o.id END) AS won
    FROM crm_submissions sub LEFT JOIN crm_opportunities o ON o.workspace_id=sub.workspace_id AND o.project_id=sub.project_id
      AND o.id=sub.opportunity_id AND o.archived_at IS NULL
    WHERE sub.workspace_id=? AND sub.project_id=? AND sub.form_id=?`,[...params,selected.id]);
  const {token,...form} = selected;
  const url = config.appUrl + '/f/' + token + '?utm_source=website&utm_medium=referral&utm_campaign=launch-v'+row.revision;
  return {linked,forms,draft,form,stats,url};
}
