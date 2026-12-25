-- GHL parity W8.1 pass 3 (offers). Additive only: four nullable columns, nothing existing is touched. NULL = no window (access as before).
--   mem_offers.access_days   how many days a grant of this offer lasts from the grant (NULL = no end). D-A4-117.
--   mem_offers.opens_on      the day the offer's access starts; a grant made earlier waits until then (NULL = from the grant). D-A4-117.
--   mem_access.starts_at     the grant's own start, computed from opens_on when the grant is made.
--   mem_access.ends_at       the grant's own end, computed from access_days when the grant is made.
ALTER TABLE mem_offers ADD COLUMN access_days INT NULL;
ALTER TABLE mem_offers ADD COLUMN opens_on DATETIME(3) NULL;
ALTER TABLE mem_access ADD COLUMN starts_at DATETIME(3) NULL;
ALTER TABLE mem_access ADD COLUMN ends_at DATETIME(3) NULL;
