// src/crm/staff-alerts.js — the iPhone spec's push events (spec §4) as ordinary notifications, so the bell, the per-kind
// email/Phone switches, money masking and both push channels apply. Staff only; nothing reaches a customer.
// These five kinds start OFF (src/crm/comm-rules.js OFF_BY_DEFAULT_KINDS): until a person ticks a kind on
// /crm/notifications#prefs, notify() writes no row and nothing is pushed.
// Never throws: an alert must not undo the write that caused it.
import { notify, managers } from './notifications.js';

// The sources the inbound code paths write on main: 'form' (src/crm/store.js public form), 'webhook'
// (src/crm/inbound-hooks.js), 'booking' (src/crm/calendar.js). A person adding a contact by hand may pick any label, so
// only these three count as a new lead arriving.
export const INBOUND_SOURCES = ['form', 'webhook', 'booking'];
const safe = (name, fn) => fn().catch((e) => { console.error(`staff alert ${name} failed:`, e.message); return 0; });

export function alertNewLead(db, scope, contact) {
  return safe('lead_new', async () => {
    if (!contact || !INBOUND_SOURCES.includes(String(contact.source || ''))) return 0;
    const ids = await managers(scope.workspaceId, db);
    const r = await notify(scope, ids, { kind: 'lead_new', title: `New lead: ${contact.name}`, body: contact.phone || contact.email || '', url: `/crm/contacts?project=${scope.projectId}&contact=${contact.id}` }, { db });
    return r.notified;
  });
}

export function alertJobAssigned(db, scope, { jobId, jobCode, address = '', userId = null, groupId = null }) {
  return safe('job_assigned', async () => {
    let ids = userId ? [Number(userId)] : (await db.all('SELECT m.user_id FROM field_user_group_members m JOIN field_user_groups g ON g.id = m.group_id WHERE m.group_id = ? AND g.workspace_id = ? AND m.user_id IS NOT NULL', [Number(groupId), scope.workspaceId])).map((r) => Number(r.user_id));
    ids = ids.filter((id) => id && id !== Number(scope.userId));
    if (!ids.length) return 0;
    const r = await notify(scope, ids, { kind: 'job_assigned', title: `Assigned: ${jobCode}`, body: address || '', url: `/field/job?project=${scope.projectId}&job=${jobId}` }, { db });
    return r.notified;
  });
}

export function alertBidWon(db, scope, deal) {
  return safe('bid_won', async () => {
    const url = `/crm/opportunities?project=${scope.projectId}&opportunity=${deal.id}`;
    if (await db.get("SELECT id FROM crm_notifications WHERE workspace_id = ? AND kind = 'bid_won' AND url = ? LIMIT 1", [scope.workspaceId, url])) return 0;
    const ids = await managers(scope.workspaceId, db);
    const r = await notify(scope, ids, { kind: 'bid_won', title: `Won: ${deal.title}`, url }, { db });
    return r.notified;
  });
}

export function alertPhotoRecap(scope, { day }) {
  return safe('photo_recap', async () => {
    const ids = await managers(scope.workspaceId);
    const r = await notify(scope, ids, { kind: 'photo_recap', title: `Photo recap for ${day} is ready`, url: `/field/feed?project=${scope.projectId}&date=${day}` });
    return r.notified;
  });
}
