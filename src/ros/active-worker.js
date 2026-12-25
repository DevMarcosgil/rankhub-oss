// A Field worker does not need a login. When linked, the login must remain
// active and belong to this workspace, even when switched to another business.
// Mirrors the direct workspace or additional membership check in Field Team.
export function activeWorkerSql(alias) {
  if (!['w','b','field_workers'].includes(alias)) throw new TypeError('Invalid Field worker alias');
  return `(${alias}.active=1 AND (${alias}.user_id IS NULL OR EXISTS (
    SELECT 1 FROM users linked_user
    WHERE linked_user.id=${alias}.user_id AND linked_user.deactivated_at IS NULL
      AND (linked_user.workspace_id=${alias}.workspace_id OR EXISTS (
        SELECT 1 FROM workspace_members linked_membership
        WHERE linked_membership.user_id=linked_user.id AND linked_membership.workspace_id=${alias}.workspace_id
      ))
  )))`;
}
