// The number lookup cache is shared within a workspace. Reading it never makes a provider call.
export function readCachedLookup(db, workspaceId, e164) {
  return db.get(`SELECT * FROM crm_number_lookups WHERE workspace_id=? AND e164=?
    AND looked_up_at >= DATE_SUB(CURRENT_TIMESTAMP(3), INTERVAL 30 DAY)`, [workspaceId, e164]);
}
