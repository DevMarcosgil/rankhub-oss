-- resumable
-- Pre-code links are never enough to view a lease. Staff can replace pending invites.
ALTER TABLE pm_lease_invitations ADD COLUMN IF NOT EXISTS code_hash CHAR(64) NULL;
ALTER TABLE pm_lease_invitations ADD COLUMN IF NOT EXISTS code_verified_at DATETIME(3) NULL;
