-- GoHighLevel parity W9.2 (GHL-751, keyword on a tracking number). Additive: one column, default empty, nothing existing is rewritten.
--   crm_phone_numbers.keyword  the search keyword this tracking number is used for; shown on the Calls report (CRM_CALL_REPORT_V2=1).
ALTER TABLE crm_phone_numbers ADD COLUMN keyword VARCHAR(80) NOT NULL DEFAULT '';
