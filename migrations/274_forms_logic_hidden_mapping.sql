-- GHL lane 7 (2026-10-19): multi-step skip rules for surveys, quizzes and forms. Per-question extras (email/phone/hidden
-- types, default value, contact field mapping) live inside the existing crm_forms.fields JSON, so no column is needed for them.
-- logic: JSON array of { from, key, op, value, goto } rules (src/crm/form-logic.js).
ALTER TABLE crm_forms ADD COLUMN logic JSON NULL;
