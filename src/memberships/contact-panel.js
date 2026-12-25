// src/memberships/contact-panel.js - W8.4 (D-A4-145): the member portal panel on a contact record. Reads only: whether the contact is a
// portal member, and the offers and communities staff can grant from the contact page. Off unless CRM_MEMBERS_PORTAL_W84=1. Every read is
// scoped to the workspace and project; the grant itself runs through the same staff code as the Members tab (access.js, community.js).
import { config } from '../config.js';
import { one } from '../db.js';
import * as access from './access.js';
import { listGroups } from './community.js';

export async function contactPanel(scope, contactId) {
  if (!config.crm.membersPortalW84) return null;
  const cid = Number(contactId);
  const m = Number.isSafeInteger(cid) ? await one('SELECT id, status FROM mem_members WHERE contact_id=? AND workspace_id=? AND project_id=?', [cid, scope.workspaceId, scope.projectId]) : null;
  const offers = (await access.listOffers(scope)).filter((o) => o.status === 'active').map((o) => ({ id: Number(o.id), title: o.title }));
  const groups = (await listGroups(scope)).map((g) => ({ id: Number(g.id), title: g.title }));
  return { member: m ? { id: Number(m.id), status: m.status } : null, offers, groups };
}
