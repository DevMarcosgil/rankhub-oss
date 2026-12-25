-- 253_hash_share_tokens.sql (security, 2026-10-17): every older public link stores only the SHA-256 of its token.
-- The newer lanes (sub-bid portal 246, offer tours 248, site audit 249, view shares 252) already did; this migration
-- converts the rest. A database read, a backup or a log line no longer yields a working link.
--
-- For each table: token_hash CHAR(64) (+ token_hint, the last 6 characters, for the owner's list) is added, backfilled
-- from the stored raw token with SHA2(token, 256) (lowercase hex, the same value src/util/token-hash.js computes), a
-- UNIQUE key is put on the hash, and the raw column is emptied and made NULLable. Links already sent keep working:
-- lookups now hash the incoming token and match the hash.
--   field_share_links      /g /s galleries, timelines, guest links. Raw token KEPT for kind showcase only (public by
--                          design: listed on /showcase and embedded on the customer's website).
--   field_photo_reports    /r/<token> final reports (public_token)
--   field_portal_links     /share/portal/<token> customer portal
--   pm_portal_links        /share/owner, /share/tenant, /share/showing
--   concierge_moves        portal_token (no page shows it yet; a move now starts with no link)
--   reports                /reports/share/<token> live report link (share_token); report_snapshots keyed by the hash
--   engine_share_links     /share/list, /share/map-rank (Strategy Builder lists, Map Rank)
--   public_link_tokens     NEW: customer links to documents (/d estimates and invoices, /p proposals) and change orders
--                          (/c). A document can hold several live links (it is sent more than once), so these live in
--                          a table of their own; crm_documents.public_token and field_change_orders.public_token are
--                          backfilled into it and emptied.
-- Not converted, by design (embed or integration keys that must be re-shown, not capabilities to view a customer's
-- data): crm_forms.token, crm_calendars.token, crm_review_widgets.widget_token, crm_webchat_widgets.token,
-- crm_inbound_hooks.token, crm_ics_tokens.token, pm_units.qr_token, crm_messages open/click tokens. See the PR.
-- Field document signing links (field_document_sign_requests.token) were hashed from the start.
-- resumable
ALTER TABLE field_share_links ADD COLUMN token_hash CHAR(64) NULL;
ALTER TABLE field_share_links ADD COLUMN token_hint CHAR(6) NULL;
ALTER TABLE field_share_links ADD UNIQUE INDEX uq_field_share_links_hash (token_hash);
UPDATE field_share_links SET token_hash = SHA2(token, 256), token_hint = RIGHT(token, 6) WHERE token_hash IS NULL AND token IS NOT NULL;
ALTER TABLE field_share_links MODIFY COLUMN token CHAR(32) NULL;
UPDATE field_share_links SET token = NULL WHERE kind <> 'showcase' AND token_hash IS NOT NULL;

ALTER TABLE field_photo_reports ADD COLUMN public_token_hash CHAR(64) NULL;
ALTER TABLE field_photo_reports ADD COLUMN public_token_hint CHAR(6) NULL;
ALTER TABLE field_photo_reports ADD UNIQUE INDEX uq_field_photo_reports_hash (public_token_hash);
UPDATE field_photo_reports SET public_token_hash = SHA2(public_token, 256), public_token_hint = RIGHT(public_token, 6) WHERE public_token_hash IS NULL AND public_token IS NOT NULL;
UPDATE field_photo_reports SET public_token = NULL WHERE public_token_hash IS NOT NULL;

ALTER TABLE field_portal_links ADD COLUMN token_hash CHAR(64) NULL;
ALTER TABLE field_portal_links ADD COLUMN token_hint CHAR(6) NULL;
ALTER TABLE field_portal_links ADD UNIQUE INDEX uq_field_portal_hash (token_hash);
UPDATE field_portal_links SET token_hash = SHA2(token, 256), token_hint = RIGHT(token, 6) WHERE token_hash IS NULL AND token IS NOT NULL;
ALTER TABLE field_portal_links MODIFY COLUMN token CHAR(32) NULL;
UPDATE field_portal_links SET token = NULL WHERE token_hash IS NOT NULL;

ALTER TABLE pm_portal_links ADD COLUMN token_hash CHAR(64) NULL;
ALTER TABLE pm_portal_links ADD COLUMN token_hint CHAR(6) NULL;
ALTER TABLE pm_portal_links ADD UNIQUE INDEX uq_pm_portal_hash (token_hash);
UPDATE pm_portal_links SET token_hash = SHA2(token, 256), token_hint = RIGHT(token, 6) WHERE token_hash IS NULL AND token IS NOT NULL;
ALTER TABLE pm_portal_links MODIFY COLUMN token CHAR(32) NULL;
UPDATE pm_portal_links SET token = NULL WHERE token_hash IS NOT NULL;

ALTER TABLE concierge_moves ADD COLUMN portal_token_hash CHAR(64) NULL;
ALTER TABLE concierge_moves ADD COLUMN portal_token_hint CHAR(6) NULL;
ALTER TABLE concierge_moves ADD UNIQUE INDEX uq_concierge_moves_portal_hash (portal_token_hash);
UPDATE concierge_moves SET portal_token_hash = SHA2(portal_token, 256), portal_token_hint = RIGHT(portal_token, 6) WHERE portal_token_hash IS NULL AND portal_token IS NOT NULL;
ALTER TABLE concierge_moves MODIFY COLUMN portal_token CHAR(32) NULL;
UPDATE concierge_moves SET portal_token = NULL WHERE portal_token_hash IS NOT NULL;

ALTER TABLE reports ADD COLUMN share_token_hash CHAR(64) NULL;
ALTER TABLE reports ADD COLUMN share_token_hint CHAR(6) NULL;
ALTER TABLE reports ADD UNIQUE INDEX uq_reports_share_hash (share_token_hash);
ALTER TABLE report_snapshots ADD COLUMN token_hash CHAR(64) NULL;
UPDATE report_snapshots SET token_hash = SHA2(share_token, 256) WHERE token_hash IS NULL AND share_token IS NOT NULL;
UPDATE reports SET share_token_hash = SHA2(share_token, 256), share_token_hint = RIGHT(share_token, 6) WHERE share_token_hash IS NULL AND share_token IS NOT NULL;
ALTER TABLE reports MODIFY COLUMN share_token CHAR(48) NULL;
ALTER TABLE report_snapshots MODIFY COLUMN share_token CHAR(48) NULL;
ALTER TABLE report_snapshots ADD INDEX idx_report_snapshots_hash (report_id, token_hash, id);
UPDATE reports SET share_token = NULL WHERE share_token_hash IS NOT NULL;
UPDATE report_snapshots SET share_token = NULL WHERE token_hash IS NOT NULL;

ALTER TABLE engine_share_links ADD COLUMN token_hash CHAR(64) NULL;
ALTER TABLE engine_share_links ADD COLUMN token_hint CHAR(6) NULL;
ALTER TABLE engine_share_links ADD UNIQUE INDEX uq_engine_share_hash (token_hash);
UPDATE engine_share_links SET token_hash = SHA2(token, 256), token_hint = RIGHT(token, 6) WHERE token_hash IS NULL AND token IS NOT NULL;
ALTER TABLE engine_share_links MODIFY COLUMN token CHAR(48) NULL;
UPDATE engine_share_links SET token = NULL WHERE token_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS public_link_tokens (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  kind VARCHAR(16) NOT NULL,
  ref_id BIGINT NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_hint CHAR(6) NOT NULL,
  source VARCHAR(16) NOT NULL DEFAULT 'staff',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revoked_at DATETIME(3) NULL,
  UNIQUE KEY uq_public_link_hash (token_hash),
  INDEX idx_public_link_ref (workspace_id, project_id, kind, ref_id, revoked_at)
);
INSERT IGNORE INTO public_link_tokens (workspace_id, project_id, kind, ref_id, token_hash, token_hint, source) SELECT workspace_id, project_id, 'document', id, SHA2(public_token, 256), RIGHT(public_token, 6), 'legacy' FROM crm_documents WHERE public_token IS NOT NULL;
INSERT IGNORE INTO public_link_tokens (workspace_id, project_id, kind, ref_id, token_hash, token_hint, source) SELECT workspace_id, project_id, 'change_order', id, SHA2(public_token, 256), RIGHT(public_token, 6), 'legacy' FROM field_change_orders WHERE public_token IS NOT NULL;
ALTER TABLE crm_documents MODIFY COLUMN public_token CHAR(32) NULL;
ALTER TABLE field_change_orders MODIFY COLUMN public_token CHAR(32) NULL;
UPDATE crm_documents d SET d.public_token = NULL WHERE d.public_token IS NOT NULL AND EXISTS (SELECT 1 FROM public_link_tokens t WHERE t.kind = 'document' AND t.ref_id = d.id AND t.token_hash = SHA2(d.public_token, 256));
UPDATE field_change_orders c SET c.public_token = NULL WHERE c.public_token IS NOT NULL AND EXISTS (SELECT 1 FROM public_link_tokens t WHERE t.kind = 'change_order' AND t.ref_id = c.id AND t.token_hash = SHA2(c.public_token, 256));
