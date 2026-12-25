-- resumable
-- GHL parity lane B (D-A2-029): a CRM form attached to a rental listing, answered on the public page /r/<token>. Additive: two
-- nullable columns, so every existing listing has no form and every existing stay has no answers. Read and written only while
-- CRM_RENTAL_FORMS=1; with the flag off the code never reads or writes them.
--   crm_rental_listings.form_id            the form the guest answers when booking; NULL = none
--   crm_rental_bookings.form_submission_id the crm_submissions row with the guest's answers; NULL = none
ALTER TABLE crm_rental_listings ADD COLUMN form_id BIGINT NULL;
ALTER TABLE crm_rental_bookings ADD COLUMN form_submission_id BIGINT NULL;
