-- resumable
-- GHL parity lane A (2026-11-13), D-A1-148: optional items on an estimate. The customer ticks the ones they want on the estimate's
-- own page and the total follows. Additive: every existing line keeps 0 (not optional), so totals are unchanged.
--   is_optional        1 = the customer may leave this line out (set by staff on a draft estimate, CRM_ESTIMATE_OPTIONAL_ITEMS=1)
--   optional_selected  1 = an optional line the customer (or staff, as the starting choice) included; counted in the total
ALTER TABLE crm_document_lines ADD COLUMN is_optional TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_document_lines ADD COLUMN optional_selected TINYINT NOT NULL DEFAULT 0;
