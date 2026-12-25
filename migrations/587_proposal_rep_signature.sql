-- resumable
-- A NULL workspace preference preserves the migration 508 sales-rep selection for existing installations.
-- A send-time snapshot stores the representative identity, display name and company on newly sent proposals.
ALTER TABLE workspace_profile ADD COLUMN IF NOT EXISTS proposal_rep_signature TINYINT(1) NULL DEFAULT NULL;
ALTER TABLE user_profiles ADD COLUMN IF NOT EXISTS signature_name VARCHAR(120) NULL;
ALTER TABLE field_proposals ADD COLUMN IF NOT EXISTS rep_signature TEXT NULL;
