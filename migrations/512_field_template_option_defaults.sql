-- resumable
-- Roofr L2 (RX-w3-29, RX-w3-30, RX-w3-32), 2026-11-27: the proposal template editor gets added options, upgrades per option
-- and the Default / Minimum profit switches. Additive: one nullable column, one ADD COLUMN per statement (the runner skips a
-- column that already exists), so a replay after a crash is safe. MySQL 8 and MariaDB 10.11.
--   field_templates.option_defaults   JSON { options: { <key>: ... } } in the same shape as field_proposals.option_edits.options:
--     good / better / best   { upgrades: [...], min_rate_bp, min_on: false, default_on: false }   (off states only)
--     x1, x2 ...             an added option { copy_of, label, description, profit_type, rate_bp, upgrades, min_rate_bp, ... }
--   NULL = none of this is set; a template without it, and every proposal already made from one, prices and renders as before.
--   A new proposal copies it into its own option_edits once, at creation (src/field/templates.js seedEditsFromTemplate).
ALTER TABLE field_templates ADD COLUMN option_defaults JSON NULL;
