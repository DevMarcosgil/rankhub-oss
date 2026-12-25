-- resumable
-- Roofr RX-w8-01 (2026-11-27): the co-signer of a proposal can be a CRM contact of the same workspace and project.
-- Additive: one nullable column. cosigner_name and cosigner_email stay filled from the contact, so every existing path
-- (public page, PDF, signature pills) keeps working. Existing proposals keep their typed co-signer with a NULL link.
ALTER TABLE field_proposals ADD COLUMN cosigner_contact_id BIGINT NULL;
