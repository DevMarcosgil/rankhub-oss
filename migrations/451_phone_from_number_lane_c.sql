-- resumable
-- GoHighLevel parity lane C (2026-11-13), which number a text goes out from. Additive only: two columns, default NULL.
--   crm_phone_numbers.assigned_user_id  D-A2-015 / GHL-758: the RankHub user a number belongs to (their texts go out from it; its
--                                       voicemails are that user's box). NULL = the company's number, as before.
--   crm_messages.from_number_id         D-A2-015 / D-A2-055: the number a text was chosen to go out from, or went out from. Written
--                                       only when CRM_SMS_FROM_NUMBER or CRM_SMS_ANALYTICS_V2 is on; NULL = picked as before.
ALTER TABLE crm_phone_numbers ADD COLUMN assigned_user_id INT NULL;
ALTER TABLE crm_messages ADD COLUMN from_number_id BIGINT NULL;
