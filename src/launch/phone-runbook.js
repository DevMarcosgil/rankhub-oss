import { isDeepStrictEqual } from 'node:util';
import { config } from '../config.js';
import { txRetry } from '../crm/store.js';
import { appsFor } from '../entitlements.js';
import { unseal } from '../vault.js';
import { inspectCarrier } from '../crm/phone/runbook-provider.js';
import { platformOperator, canInspectBusiness, operatorAudit, targetId } from './platform-operator.js';

const route = '/settings/phone-runbook';
const stop = (statusCode,message) => { throw Object.assign(new Error(message),{statusCode,runbook:true}); };
const absent = () => stop(404,'The selected workspace or project is unavailable.');
const statusOf = (remote, recorded) => remote === 'approved' ? 'verified' :
  remote === 'pending' ? 'pending' : remote === 'failed' ? 'failed' : recorded ? 'recorded' : 'waiting';

// Check the current effective grant on both sides of the carrier request.
// appsFor uses the shared pool, so never wait for it while holding a connection.
async function withCrm(workspaceId,run) {
  if (!(await appsFor(workspaceId)).has('crm')) absent();
  return txRetry(run);
}

async function readTarget(db,auth,scope) {
  const {workspaceId,projectId,numberId} = scope;
  if (!await canInspectBusiness(db,auth,workspaceId)) absent();
  const ids = [workspaceId,projectId];
  // Existing unbound grants remain valid. A provider-bound grant must have
  // its own active subscription covering this instant, even during a webhook delay.
  const target = await db.get(`SELECT p.name FROM projects p JOIN workspace_apps a ON a.workspace_id=p.workspace_id
    LEFT JOIN billing_subscriptions s ON s.workspace_id=p.workspace_id AND s.provider=a.provider
      AND s.subscription_id=BINARY a.subscription_id
    WHERE p.workspace_id=? AND p.id=? AND a.app='crm' AND a.status='active'
      AND (a.ends_at IS NULL OR a.ends_at>NOW(3))
      AND ((a.provider IS NULL AND a.subscription_id IS NULL)
        OR (s.status='active' AND s.current_period_end>NOW(3))) FOR UPDATE`,ids);
  if (!target) absent();
  const sealed = await db.get("SELECT encrypted_config FROM project_connections WHERE workspace_id=? AND project_id=? AND kind='twilio' FOR UPDATE",ids);
  let credentials = null;
  if (sealed) {
    try {
      const c = unseal(sealed.encrypted_config,workspaceId+':'+projectId+':twilio');
      if (/^AC[0-9a-f]{32}$/i.test(c?.account_sid) && c.auth_token) credentials = {account_sid:c.account_sid,auth_token:c.auth_token};
    } catch { /* unreadable credentials are never accepted */ }
  }
  const numbers = await db.all(`SELECT id,provider_sid,e164,token,source FROM crm_phone_numbers
    WHERE workspace_id=? AND project_id=? AND provider='twilio' AND status='active'
    ORDER BY id FOR UPDATE`,ids);
  const number = numberId ? numbers.find(n=>Number(n.id)===numberId) : numbers.length===1 ? numbers[0] : null;
  if (numberId && !number) absent();
  const sms = await db.get('SELECT sms_live FROM crm_phone_switches WHERE workspace_id=? FOR UPDATE',[workspaceId]);
  const regs = await db.all(`SELECT kind,ref,provider_sid,status FROM crm_phone_registrations
    WHERE workspace_id=? AND project_id=? AND kind IN ('a2p_brand','a2p_campaign','port_in') ORDER BY id FOR UPDATE`,ids);
  const brand = regs.find(r=>r.kind==='a2p_brand' && !r.ref);
  const campaign = regs.find(r=>r.kind==='a2p_campaign' && !r.ref);
  const port = regs.find(r=>r.kind==='port_in' && r.ref===String(number?.id));
  const assigned = !!number && /^PN[0-9a-f]{32}$/i.test(number.provider_sid) &&
    (!port || port.status==='approved');
  return { name:target.name, credentials, number:assigned ? number : null,
    options:numbers.map(n=>Number(n.id)), selected:Number(number?.id)||null,
    brandSid:brand?.provider_sid||null, serviceSid:campaign?.provider_sid||null,
    global:!!(config.crm.twilioEnabled && config.crm.sendEnabled), sms:Number(sms?.sms_live)===1 };
}

function stepsFor(data,carrier) {
  const ok = flag => flag ? 'verified' : 'waiting';
  return [
    ['subaccount','Create a Twilio subaccount',ok(carrier?.subaccount),'Use a separate account for this business. Verify its active status with the carrier after setup.'],
    ['credentials','Save the project connection',ok(data.credentials),'Use Settings → Phone in the selected project. The saved connection must open with that project’s encryption key.'],
    ['number','Purchase or port a business number',statusOf(carrier?.number ? 'approved' : null,data.number),'Attach the active number in Phone. Confirm a pending port has finished. The carrier must confirm assignment, voice and SMS.'],
    ['global','Check the server switches',ok(data.global),'The operator must authorize calling and message delivery separately. This page changes neither.'],
    ['sms','Check workspace texting',ok(data.sms),'Review the SMS switch in Phone → Switches. Keep sending on hold until the carrier and customer permissions are confirmed.'],
    ['brand','File the A2P brand',statusOf(carrier?.brand,data.brandSid),'File the business registration with the carrier and save its reference in Phone → Registrations.'],
    ['campaign','File the A2P campaign',statusOf(carrier?.campaign,data.serviceSid),'Save the messaging service reference. Check that the campaign belongs to the approved brand.'],
  ].map(([key,title,state,detail])=>({key,title,state,detail}));
}

async function inspect(auth,scope,verify) {
  const {workspaceId,projectId} = scope;
  const before = await withCrm(workspaceId,async db=>{
    const data = await readTarget(db,auth,scope);
    await operatorAudit(db,auth,workspaceId,verify?'phone.check_requested':'phone.view','Phone setup for project '+projectId);
    return data;
  });
  let carrier=null, snapshot=null;
  if (verify) {
    if (!config.crm.twilioEnabled || !before.credentials) stop(409,'Connect this project and enable carrier access before verification.');
    if (before.options.length>1 && !before.selected) stop(409,'Choose the number to check.');
    // No network request runs while a database transaction is open.
    carrier = await inspectCarrier(before);
    const steps = stepsFor(before,carrier);
    const complete = steps.every(s=>s.state==='verified') && carrier.webhooks;
    const state = carrier.failed ? 'check_failed' : complete ? 'checks_passed' : 'incomplete';
    snapshot = await withCrm(workspaceId,async db=>{
      const current = await readTarget(db,auth,scope);
      if (!isDeepStrictEqual(current,before)) stop(409,'Setup changed during verification. Run the check again.');
      await db.run(`INSERT INTO va_telephony_provisioning
        (workspace_id,project_id,step_number_attached,step_a2p_10dlc,step_webhooks_registered,connection_state)
        VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE step_number_attached=VALUES(step_number_attached),
        step_a2p_10dlc=VALUES(step_a2p_10dlc),step_webhooks_registered=VALUES(step_webhooks_registered),
        connection_state=VALUES(connection_state),updated_at=CURRENT_TIMESTAMP`,
        [workspaceId,projectId,Number(carrier.number),Number(carrier.brand==='approved' && carrier.campaign==='approved'),Number(carrier.webhooks),state]);
      await operatorAudit(db,auth,workspaceId,'phone.verify','Project '+projectId+' · '+state);
      return db.get('SELECT connection_state,updated_at FROM va_telephony_provisioning WHERE workspace_id=? AND project_id=?',[workspaceId,projectId]);
    });
  }
  // Never pass provider records, account identifiers, phone numbers, hook
  // URLs, tokens or remote error text to the renderer.
  return { workspaceId,projectId,name:before.name,options:before.options,selected:before.selected,
    canCheck:!!before.credentials && !!config.crm.twilioEnabled,
    steps:stepsFor(before,carrier), webhooks:carrier?.webhooks, snapshot };
}

export function mountPhoneRunbook(app,requireAuth) {
  const preHandler=[requireAuth,async(req,reply)=>{
    reply.header('Cache-Control','private, no-store');
    if (!platformOperator(req.auth) || req.headers.authorization) return reply.code(403).send('Operator access required.');
  }];
  async function page(req,reply) {
    const verify=req.method==='POST';
    const fields=verify?req.body:req.query;
    const render = runbook=>reply.page('settings/phone-runbook.ejs',{title:'Phone setup',auth:req.auth,projects:[],project:null,embed:false,runbook});
    if (!verify && !Object.keys(fields||{}).length) return render(null);
    const keys=verify?['workspace_id','project_id','number_id','action','_csrf']:['workspace_id','project_id','number_id'];
    const workspaceId=targetId(fields?.workspace_id), projectId=targetId(fields?.project_id);
    const numberId=targetId(fields?.number_id);
    if (!workspaceId || !projectId || (fields.number_id != null && !numberId) ||
        Object.keys(fields).some(k=>!keys.includes(k)) ||
        (verify && (fields.action!=='verify' || Object.keys(req.query||{}).length))) {
      return reply.code(400).send('Select a valid workspace and project.');
    }
    try { return render(await inspect(req.auth,{workspaceId,projectId,numberId},verify)); }
    catch(e) {
      if (e.runbook) return reply.code(e.statusCode).send(e.message);
      throw e;
    }
  }
  app.get(route,{preHandler},page);
  app.post(route,{preHandler},page);
}
