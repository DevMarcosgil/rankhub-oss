-- resumable
-- Lane L (CRM_MEDIA_PRIVACY, D-A1-042): a share link can be view only. A view-only link shows images on its page but offers no
-- download address and refuses the file route without ?inline=1 for non-images. Additive: one nullable-default column.
ALTER TABLE crm_media_shares ADD COLUMN IF NOT EXISTS view_only TINYINT(1) NOT NULL DEFAULT 0;
