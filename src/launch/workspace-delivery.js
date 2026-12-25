// A workspace may restrict a capability, never grant it. Keep checking saved pauses
// when the panel itself is hidden. Workers read the database, never a UI/session cache.
import { one } from '../db.js';
import { config } from '../config.js';
import { DELIVERY_FLAGS } from './owner-gates.js';

export function serverAllowsDelivery(flag) {
  return flag.available(config.crm);
}

export async function workspaceHold(workspaceId, key, db = null) {
  const flag = DELIVERY_FLAGS.find(item => item.key === key);
  if (!flag || !Number.isSafeInteger(Number(workspaceId)) || Number(workspaceId) < 1) {
    throw new Error('Missing workspace or unknown delivery control');
  }
  const row = await (db || { get: one }).get(
    'SELECT is_enabled FROM launch_workspace_flags WHERE workspace_id=? AND flag_key=?', [workspaceId, key]);
  return row && row.is_enabled !== 1 ? flag.label + ' paused in workspace feature switches' : '';
}

export async function emailHold(workspaceId, source, db = null) {
  const paused = await workspaceHold(workspaceId, 'crm_outbound_email', db);
  if (paused || source !== 'workflow') return paused;
  if (!config.crm.workflowEmailSend) return 'Workflow email is off on this server';
  return workspaceHold(workspaceId, 'crm_workflow_email', db);
}
