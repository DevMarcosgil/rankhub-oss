-- 522 (CompanyCam completion, 2026-11-29): community checklist templates. A template owner can
-- publish a template (is_public=1); every other workspace can then browse it in the Community list
-- on the Checklists page and copy it into their own project (the copy is source 'community').
-- Publishing is per-template and opt-in; nothing becomes public by default. Additive + idempotent.
ALTER TABLE field_checklist_templates ADD COLUMN IF NOT EXISTS is_public TINYINT(1) NOT NULL DEFAULT 0;
