-- 240_crm_opportunity_property_link.sql (Realty RF9): link CRM opportunities to the shared PM property record.
-- CRM listings do not have a separate table in this checkout; opportunities carry the relationship used by the CRM board.
-- resumable
ALTER TABLE crm_opportunities ADD COLUMN property_id BIGINT NULL;
ALTER TABLE crm_opportunities ADD INDEX idx_crm_opps_property (workspace_id, project_id, property_id);
-- Preserve unambiguous property relationships already carried by transaction jobs. If an opportunity points at jobs
-- on more than one property, leave it unset so the owner can resolve the conflict instead of choosing arbitrarily.
UPDATE crm_opportunities o
JOIN (
  SELECT workspace_id, project_id, opportunity_id, MIN(property_id) AS property_id
  FROM field_jobs
  WHERE opportunity_id IS NOT NULL AND opportunity_id<>0 AND property_id IS NOT NULL AND archived_at IS NULL
  GROUP BY workspace_id, project_id, opportunity_id
  HAVING COUNT(DISTINCT property_id)=1
) j ON j.workspace_id=o.workspace_id AND j.project_id=o.project_id AND j.opportunity_id=o.id
SET o.property_id=j.property_id
WHERE o.property_id IS NULL;
