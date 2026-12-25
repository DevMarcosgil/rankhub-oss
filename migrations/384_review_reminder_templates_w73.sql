-- resumable
-- GoHighLevel parity W7.3 (review requests: rotate email templates across reminders, D-A5-060). Additive: one nullable column.
--   crm_review_settings.reminder_email_texts   extra email templates (a JSON array of text) that the reminder drafts rotate through,
--                                              after the main email text. NULL = none, so a reminder repeats the main text as before.
ALTER TABLE crm_review_settings ADD COLUMN reminder_email_texts TEXT NULL;
