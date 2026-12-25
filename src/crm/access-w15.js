// src/crm/access-w15.js — W1.5 who may change what. Both checks read the signed-in person from the database (the role in a scope is never
// trusted: many page and API scopes do not carry one) and fail closed. A call with no person behind it (a workflow, the system) is not limited.
// They live here so every path (page, bulk, ids[], REST, MCP, workflow) passes through the same rule inside the function that writes.
import { one } from '../db.js';
import { fail } from './store.js';
import { hasFullAccess } from './pipeline-access.js';
import { can } from '../field/team.js';

const WRITERS = new Set(['owner', 'admin', 'member']);
// Owner, admin or member. A viewer, an unknown user and a user of another workspace cannot write.
export async function assertWriter(scope, db = null) {
  if (scope.userId == null) return;
  const u = db ? await db.get('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]) : await one('SELECT role FROM users WHERE id=? AND workspace_id=?', [scope.userId, scope.workspaceId]);
  if (!u || !WRITERS.has(u.role)) fail(403, 'Your access is view only: you cannot change this.');
}
// Owner or admin.
export async function assertManager(scope, what = 'change this', db = null) {
  if (!await hasFullAccess(scope, db)) fail(403, `Only an owner or admin can ${what}.`);
}
// Custom records and the files on them are customer data: reading them out needs jobs.view, as the contact, company and call exports do.
export async function assertCustomerView(scope) {
  if (scope.userId == null) return;
  if (!await can(scope, 'jobs.view')) fail(403, 'Customers are hidden for your role: it needs the "jobs.view" permission.');
}
