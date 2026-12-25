// src/field/goodleap.js - GoodLeap financing connect (Roofr RX-w6-32) and the estimate-settings financing offer (RX-w8-26).
// The owner saves the GoodLeap username and password on Settings > Project connections; they are stored sealed in
// project_connections (kind 'goodleap', src/connections.js saveProjectConnection) and are never shown again, never
// logged and never returned to a page. There is no GoodLeap sign-in check in this codebase, so the state is honest:
// credentials saved = "Credentials saved — verification pending". Nothing here claims a live verification happened.
// The password is read only by goodleapSaved (a boolean); the username is the account identifier the settings page
// and the proposal editor may name.
import { one } from '../db.js';
import { unseal } from '../vault.js';

// The sealed connection for one project. Returns { username } or null when absent, unreadable or incomplete.
// Never logged, never returned whole to a page.
export async function goodleapCredentials(workspaceId, projectId) {
  const row = await one("SELECT encrypted_config FROM project_connections WHERE workspace_id=? AND project_id=? AND kind='goodleap'", [workspaceId, projectId]);
  if (!row) return null;
  try {
    const c = unseal(row.encrypted_config, `${workspaceId}:${projectId}:goodleap`);
    return c && c.username && c.password ? { username: String(c.username) } : null;
  } catch { return null; }
}

// True when a GoodLeap login is saved for this project (the financing toggle's gate).
export async function goodleapSaved(scope) {
  return !!(await goodleapCredentials(scope.workspaceId, scope.projectId));
}

// What a page may show: whether a login is saved, the account name, and the honest state words.
export async function goodleapState(scope) {
  const c = await goodleapCredentials(scope.workspaceId, scope.projectId);
  return c
    ? { saved: true, username: c.username, label: 'Credentials saved — verification pending' }
    : { saved: false, username: '', label: 'Not connected' };
}
