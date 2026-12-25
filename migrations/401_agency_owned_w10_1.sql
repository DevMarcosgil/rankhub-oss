-- 401_agency_owned_w10_1.sql (GHL parity W10.1, row D-A6-066). Additive only, one ADD per statement.
-- workspaces.agency_owned: 1 = a sub-account the agency keeps for itself. It cannot be transferred or ejected, and its plan is
--   not counted in the agency's recurring revenue. Set only by the agency owner, through src/agency/ops.js.
ALTER TABLE workspaces ADD COLUMN agency_owned TINYINT(1) NOT NULL DEFAULT 0;
