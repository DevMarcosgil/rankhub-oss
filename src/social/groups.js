// Social account groups (GHL parity W7.5 D-A5-007, Batch S): a named set of channel keys ("Roofing pages",
// "Realty") created on the Accounts tab and picked on Compose, which ticks the group's channels. Storage only —
// composing with a group's channels is planner.compose with the group's channel list. Behind CRM_SOCIAL_GROUPS.
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import { channelList, CHANNEL_KEYS } from './planner.js';
import { config } from '../config.js';

const clean = (v, max) => String(v ?? '').trim().slice(0, max);
const on = () => config.crm?.socialGroups === true;

export async function listGroups(scope) {
  if (!on()) return [];
  const rows = await q('SELECT * FROM social_account_groups WHERE workspace_id=? AND project_id=? ORDER BY name, id', [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ ...r, channelKeys: channelList(r.channels) }));
}

export async function saveGroup(scope, input) {
  if (!on()) fail(404, 'Account groups are not turned on for this install.');
  const name = clean(input.name, 80); if (!name) fail(400, 'Name the group');
  const channels = channelList(input.channels);
  if (!channels.length) fail(400, 'Pick at least one channel');
  for (const ch of channels) if (!CHANNEL_KEYS.includes(ch)) fail(400, `Unknown channel ${clean(ch, 20)}`);
  if (input.id) {
    const r = await q('UPDATE social_account_groups SET name=?, channels=? WHERE id=? AND workspace_id=? AND project_id=?', [name, channels.join(','), Number(input.id), scope.workspaceId, scope.projectId]);
    if (!r.affectedRows) fail(404, 'Group not found');
    return { id: Number(input.id) };
  }
  const n = Number((await one('SELECT COUNT(*) AS n FROM social_account_groups WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId])).n);
  if (n >= 20) fail(400, 'Use up to 20 account groups per project');
  const r = await q('INSERT INTO social_account_groups (workspace_id, project_id, name, channels) VALUES (?,?,?,?)', [scope.workspaceId, scope.projectId, name, channels.join(',')]);
  return { id: r.insertId };
}

export async function deleteGroup(scope, id) {
  if (!on()) fail(404, 'Account groups are not turned on for this install.');
  const r = await q('DELETE FROM social_account_groups WHERE id=? AND workspace_id=? AND project_id=?', [Number(id), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Group not found');
  return { id: Number(id) };
}
