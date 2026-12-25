-- 170_books_accountant.sql (Books P1 shell, 2026-10-07). Spec: docs/superpowers/specs/2026-10-07-books-app-design.md
-- ("Data model" 170, "Permissions"). Entitlements are not here: workspace_apps and requireApp() shipped with 148.
-- resumable
-- users.is_accountant  1 = this login joined through an Accountant invitation (src/field/team.js inviteAccountant,
--                      src/accounts.js acceptInvitation). Informational: permissions come from the Accountant field role.
-- One ADD COLUMN; the runner skips it when present. No CHARACTER SET / COLLATE (test/schema.collation.test.js).
ALTER TABLE users ADD COLUMN is_accountant TINYINT NOT NULL DEFAULT 0;
