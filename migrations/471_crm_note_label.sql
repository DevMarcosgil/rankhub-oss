-- resumable
-- GHL parity W4.7 lane H (D-A3-099): a colour label on a note. '' = none. Set only when CRM_NOTE_LABELS=1; old notes keep ''.
ALTER TABLE crm_notes ADD COLUMN label_color VARCHAR(12) NOT NULL DEFAULT '';
