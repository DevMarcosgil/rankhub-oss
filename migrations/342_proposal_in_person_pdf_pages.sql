-- resumable
-- Roofr lane L3 (2026-11-01). Additive and replay-safe; no existing row is rewritten.
--   field_proposals.signed_in_person           1 when a signature was captured on a signed-in staff device ("Sign now"); 0 = signed from the link
--   field_proposal_attachments.excluded_pages  pages of the attached PDF left out of the proposal, "2,4" (1-based); NULL = all pages
ALTER TABLE field_proposals ADD COLUMN signed_in_person TINYINT(1) NOT NULL DEFAULT 0;
ALTER TABLE field_proposal_attachments ADD COLUMN excluded_pages VARCHAR(255) NULL;
