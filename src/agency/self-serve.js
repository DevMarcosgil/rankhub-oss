import { one, q } from '../db.js';
import { txRetry, activity } from '../crm/store.js';
import { fail, cleanText, hexColor } from './util.js';
import { setupChecklist } from './ops.js';
import { clearBrandCache, getBrand } from './core.js';

// Only workspace-level records are used here. No project records or client data.
// Provider grants need the same subscription on all three rows. Operator allows
// are temporary access, never evidence of payment.
const read = {get:one};
export async function agencyAccess(workspaceId, db = read, lock = false) {
  const suffix = lock ? ' FOR UPDATE' : '';
  const workspace = await db.get(`SELECT id,is_agency,plan FROM workspaces WHERE id=? AND parent_workspace_id IS NULL
    AND delete_requested_at IS NULL AND plan IN ('agency','internal')`+suffix,[workspaceId]);
  if (!workspace) return null;
  const override = await db.get(`SELECT decision FROM platform_app_overrides WHERE workspace_id=?
    AND app='crm' AND expires_at>NOW(3)`+suffix,[workspaceId]);
  if (override?.decision === 'pause') return null;
  const grant = await db.get(`SELECT status,source,provider,subscription_id,ends_at IS NULL OR ends_at>NOW(3) AS current_grant
    FROM workspace_apps WHERE workspace_id=? AND app='crm'`+suffix,[workspaceId]);
  if (grant && (grant.status !== 'active' || !Number(grant.current_grant))) return null;
  if (workspace.plan === 'internal') return workspace;
  if (grant?.source !== 'billing' || !['stripe','ghl'].includes(grant.provider) || !grant.subscription_id) return null;
  const paid = await db.get(`SELECT a.workspace_id FROM billing_accounts a JOIN billing_subscriptions s
    ON s.workspace_id=a.workspace_id AND s.provider=a.provider AND s.customer_id=a.customer_id
    AND s.subscription_id=a.active_subscription_id
    WHERE a.workspace_id=? AND a.provider=? AND a.active_subscription_id=? AND s.plan='agency'
    AND s.status='active' AND (s.current_period_end IS NULL OR s.current_period_end>NOW(3))`+suffix,
  [workspaceId,grant.provider,grant.subscription_id]);
  return paid ? workspace : null;
}

export async function operator(auth, ownerOnly, db=read, lock=false) {
  if (!auth || auth.kind !== 'session' || auth.internal || auth.impersonator || auth.support ||
    !(ownerOnly ? ['owner'] : ['owner','admin']).includes(auth.user?.role)) fail(403,'Use your own authorized account.');
  const row=await db.get(`SELECT u.id FROM users u
    JOIN workspace_members m ON m.workspace_id=u.workspace_id AND m.user_id=u.id AND m.role=u.role
    WHERE u.workspace_id=? AND u.id=? AND u.role=? AND u.session_version=? AND u.email_verified_at IS NOT NULL
    AND u.deactivated_at IS NULL AND COALESCE(u.home_workspace_id,u.workspace_id)=u.workspace_id`+(lock?' FOR UPDATE':''),
  [auth.workspace.id,auth.user.id,auth.user.role,auth.user.session_version]);
  if(!row) fail(403,'Verify your email and use a current agency account.');
}

export async function activate(auth, body={}) {
  const result=await txRetry(async db=>{
    await operator(auth,true,db,true);
    const ws=await agencyAccess(auth.workspace.id,db,true);
    if (!ws) fail(402,'An active Agency plan and CRM access are required.');
    if (Number(ws.is_agency)) fail(409,'Agency mode is already active. Review your saved settings.');
    if (body.confirm!=='yes') fail(400,'Confirm activation first.');
    if (typeof body.brand_name!=='string' || body.brand_name.length>60 || typeof body.support_email!=='string' ||
        body.support_email.length>191 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(body.support_email)) fail(400,'Enter a brand name and support email.');
    const name=cleanText(body.brand_name,60,{required:true,label:'Brand name'});
    const color=hexColor(body.primary_color,{allowEmpty:false});
    if (await db.get('SELECT workspace_id FROM agency_brand WHERE workspace_id=? FOR UPDATE',[ws.id])) {
      fail(409,'This business already has brand settings. Contact support to preserve them.');
    }
    await db.run('INSERT INTO agency_brand (workspace_id,brand_name,primary_color,support_email,updated_by) VALUES (?,?,?,?,?)',
      [ws.id,name,color,body.support_email,auth.user.id]);
    await db.run('UPDATE workspaces SET is_agency=1 WHERE id=? AND is_agency=0 AND parent_workspace_id IS NULL',[ws.id]);
    const saved=await db.get(`SELECT b.brand_name,b.primary_color,b.support_email FROM workspaces w
      JOIN agency_brand b ON b.workspace_id=w.id WHERE w.id=? AND w.is_agency=1`,[ws.id]);
    if(saved?.brand_name!==name || saved.primary_color!==color || saved.support_email!==body.support_email) fail(409,'Brand verification failed.');
    await activity(db,{workspaceId:ws.id,projectId:0,userId:auth.user.id},'agency.activated',ws.id,'Agency mode enabled');
    return {ok:true,brand:saved.brand_name};
  });
  clearBrandCache();
  return result;
}

const labels=new Map([
  ['agency.activated','Agency activated'],['security.platform.access','Platform access changed'],
  ['security.support.enter','Support visit started'],['security.support.grant','Support access granted'],
  ['security.support.revoke','Support access revoked'],
]);
export async function setupView(auth,before) {
  await operator(auth,true);
  const wid=auth.workspace.id;
  const row=await agencyAccess(wid);
  if(!row) fail(402,'An active Agency plan and CRM access are required.');
  const cursor=before===undefined ? Number.MAX_SAFE_INTEGER : Number(before);
  if (!Number.isSafeInteger(cursor) || cursor<1) fail(400,'Invalid activity page.');
  const events=await q(`SELECT id,action,created_at FROM crm_activity WHERE workspace_id=? AND project_id=0
    AND id<? AND action IN (?,?,?,?,?) ORDER BY id DESC LIMIT 26`,[wid,cursor,...labels.keys()]);
  const active=!!Number(row.is_agency);
  return {active,brand:active?await getBrand(wid):null,checklist:active?await setupChecklist(wid):null,
    events:events.slice(0,25).map(e=>({label:labels.get(e.action),at:e.created_at.toISOString()})),
    next:events.length>25 ? events[24].id : null};
}
