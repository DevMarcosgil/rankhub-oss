import { requireControlOwner } from './controls.js';
import { goalsEnabled, saveConnection, disconnect, submitGoal } from './goals.js';
import { config } from '../config.js';
import { one } from '../db.js';

const esc = v => String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const problems = new Map([
  ['missing_runtime','The worker needs the full runtime and signing key.'],
  ['missing_vault','The server vault is unavailable. No new keys or requests can be saved.'],
  ['invalid_goal','Choose a customer and enter a short assignment without passwords or keys.'],
  ['settings','Choose a supported model, API key, monthly limit and consent.'],
  ['contact_missing','This customer is unavailable in this project.'],
  ['changed','The connection changed. Refresh to see the current settings.'],
  ['authority_revoked','The original connection or owner permissions are no longer active.'],
  ['brief_unavailable','A current signed Brief was unavailable.'],
  ['context_changed','Project or customer records changed during planning. Review them before starting again.'],
  ['cap_reached','The spending limit would be exceeded.'],
  ['global_cap_reached','The daily service budget is exhausted.'],
  ['planner_request','The selected records are too large or contain sensitive or incomplete details.'],
  ['planner_invalid','The model proposed an unsupported or unverified step.'],
  ['planner_rejected','The provider rejected the request. Check the key and model access.'],
  ['delegate_refused','RankHub could not confirm a run. Check recent work before retrying.'],
  ['harness_paused','This work was stopped by the owner.'],
  ['clarify','The model needs more detail. Review its question and submit a revised assignment.'],
]);
function recent(row) {
  const cost=row.billing==='settled'?'Model cost at list rates $'+Number(row.actual_usd).toFixed(6):
    ['reserved','uncertain'].includes(row.billing)?'Budget held $'+Number(row.estimated_usd).toFixed(6)+
      (row.billing==='uncertain'?' · Check the provider invoice before retrying.':''):'';
  const status=row.run_id?'Run #'+row.run_id+' · '+(row.run_status||'check recent work'):
    ({queued:'Queued',planning:'Planning',planned:'Waiting to start',blocked:'Blocked'})[row.status]||'Check recent work';
  const reason=row.reason?problems.get(row.reason)||'Check the work log and provider account before retrying.':'';
  const titles=row.titles;
  return `<li style="margin:10px 0;overflow-wrap:anywhere"><strong>${esc(status)}</strong> · ${esc(row.goal)}
    ${titles.length?`<div>Plan · ${titles.map(esc).join(' → ')}</div>`:''}
    ${reason?`<div class="ht-warn">${esc(reason)}</div>`:''}
    ${row.clarification?`<div>Model question · ${esc(row.clarification)}</div>`:''}
    ${cost?`<small>${esc(cost)}</small>`:''}</li>`;
}
export function renderGoalPanel({goals:panel,tabBase,projectId}) {
  if(panel===undefined) return '';
  if(!panel) return '<section class="ht-card">AI assignments are unavailable. Check the current state before retrying.</section>';
  const {connection:c,contacts,goals,models,search,requestId,problem}=panel;
  const form=`<form method="post" action="${tabBase}/goal?project=${projectId}" autocomplete="off">
    <input type="hidden" name="revision" value="${Number(c?.revision||0)}">`;
  const connected=!!Number(c?.connected);
  const chosen=models.find(m=>m.model===c?.model);
  return `<section class="ht-card" id="ai-goal"><h2>Give your AI a job</h2>
    <p>Choose one customer. Your AI can create tasks and jobs, draft messages and estimates from templates, or look up a procedure. It cannot send messages or transfer funds from here.</p>
    ${problem?`<p class="ht-warn">${esc(problems.get(problem))}</p>`:''}
    ${connected?`<p><b>${esc(chosen?.label||c.model)}</b> · Key #${esc(c.api_key_id)} · $${Number(c.max_spend_usd_month).toFixed(2)} monthly limit</p>`:''}
    ${connected&&!problem?`<form method="get" action="${tabBase}#ai-goal">
      <input type="hidden" name="project" value="${projectId}">
      <label>Find a customer <input type="search" name="goal_contact" maxlength="100" value="${esc(search)}" style="max-width:100%"></label>
      <button type="submit">Search</button></form>
      ${contacts.length>100?'<p>Showing the first 100 matches. Narrow your search to find more.</p>':''}
      ${contacts.length?`${form}<input type="hidden" name="request_id" value="${requestId}">
        <label>Customer <select required name="contact_id" style="max-width:100%"><option value="">Select a customer</option>
        ${contacts.slice(0,100).map(x=>`<option value="${esc(x.id)}">${esc(x.name)} · #${esc(x.id)}</option>`).join('')}</select></label>
        <label>Assignment <textarea required name="goal" rows="3" maxlength="2000" placeholder="Create a task to inspect the roof" style="display:block;width:100%;box-sizing:border-box"></textarea></label>
        <p>Supported steps can run immediately. Leave out passwords and payment details.</p>
        <button type="submit" name="mode" value="submit">Start assignment</button></form>`:'<p>No matching customers. Add a customer in this project or change your search.</p>'}`:''}
    <details ${connected?'':'open'} style="margin:14px 0"><summary>${connected?'Change or disconnect AI':'Connect your AI'}</summary>
    ${!problem?`${form}
      <label>Model <select name="model" required style="max-width:100%">${models.map(m=>`<option value="${esc(m.model)}" ${m===chosen?'selected':''}>${esc(m.label)}</option>`).join('')}</select></label>
      <label>Provider API key <input required type="password" name="api_key" minlength="16" maxlength="512" autocomplete="new-password" style="max-width:100%"></label>
      <label>Monthly limit in USD <input required type="number" name="cap" min="0.01" max="10000" step="0.01" value="${connected?Number(c.max_spend_usd_month).toFixed(2):''}"></label>
      <p>Your provider bills API use separately. RankHub tracks this connection at published token rates. Replacing it revokes the previous key and starts a new allowance.</p>
      <label><input type="checkbox" required name="consent" value="yes"> I allow this provider to receive my assignments, selected customer name and ID, job addresses, conversation channels and IDs, overdue invoice IDs and dates, project rules, services, and template and procedure references.</label>
      <button type="submit" name="mode" value="connect">${connected?'Replace connection':'Save connection'}</button></form>`:''}
    ${connected?`${form}<p>Disconnect to stop future work on this key. Calls already in progress can finish.</p>
      <button type="submit" name="mode" value="disconnect">Disconnect AI</button></form>`:''}</details>
    ${goals.length?`<h3>Recent assignments</h3><ol>${goals.map(recent).join('')}</ol>`:''}
    <a href="${tabBase}?project=${projectId}#ai-goal">Refresh status</a></section>`;
}

export async function handleGoal(req,reply,auth,pid,path) {
  reply.header('Cache-Control','private, no-store');
  if(!goalsEnabled()) return reply.code(404).send({error:'not_found'});
  requireControlOwner(auth);
  const body=req.body||{};
  const url=path+'?project='+pid;
  try {
    if(body.mode==='connect') await saveConnection(auth,pid,body);
    else if(body.mode==='disconnect') await disconnect(auth,pid,body.revision);
    else if(body.mode==='submit') await submitGoal(auth,pid,body);
    else return reply.code(400).send({error:'invalid_request'});
    return reply.redirect(url+'&saved=1#ai-goal',303);
  } catch(e) {
    if(e.code==='not_found') return reply.code(404).send({error:'not_found'});
    return reply.redirect(url+'&error='+encodeURIComponent(problems.get(e.code)||'Check current assignments before retrying.'),303);
  }
}

export async function exportLog(reply,auth,pid) {
  reply.header('Cache-Control','private, no-store');
  requireControlOwner(auth);
  const ws=auth.workspace.id;
  if(!config.harness.worklog || !await one('SELECT id FROM projects WHERE workspace_id=? AND id=?',[ws,pid]))
    return reply.code(404).send({error:'not_found'});
  const {exportBundle}=await import('./worklog.js');
  const bundle=await exportBundle(ws);
  return reply.header('Content-Disposition','attachment; filename="rankhub-work-log.json"')
    .type('application/json').send(bundle);
}
