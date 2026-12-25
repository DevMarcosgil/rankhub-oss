-- 140_journey.sql: one customer journey across CRM and Field.
-- resumable
-- Spec: docs/superpowers/specs/2026-10-04-one-journey-crm-field-design.md §2 (named 112 there; 112 sits below 27 shipped
-- files and would run before 124 on a fresh install, so this is 140: see the plan's "Migration numbers").
-- crm_stages.journey_step       the step a stage stands for (src/journey.js JOURNEYS keys). NULL = a plain stage (imported
--                               GoHighLevel / WSG pipelines): its moves never sync.
-- crm_pipelines.is_default/book the project's "Customer journey" pipeline and the journey it follows (roofing | realty).
-- crm_opportunities.stage_changed_at  "days in step" on the CRM board and the Today home.
-- crm_reviews.contact_id        links a recorded review to the customer (review_received).
-- Data: one Customer journey per project (stage names = src/journey.js labels), and the project's previous default
-- pipeline (its lowest id) mapped by stage name. Nothing is deleted; replaying is a no-op.
-- Collation: no CHARACTER SET / COLLATE here (test/schema.collation.test.js). An added column with none takes its
-- table's collation, and crm_stages / crm_pipelines were created with no charset clause, so they carry the database
-- default (utf8mb4_unicode_ci on live MariaDB 11.8, utf8mb4_0900_ai_ci on a default MySQL 8): the new columns match
-- the rest of their table and every join stays on one collation (142 aligns the tables that once named a charset).
-- Kind: a mapped stage's kind follows its step (live, the old Marketing Pipeline is all kind 'open', while "Sale" is
-- step won and "Left a Review" review_received); src/journey-sync.js stageKindIn applies the same rule in code.
ALTER TABLE crm_stages ADD COLUMN journey_step VARCHAR(24) NULL;
ALTER TABLE crm_stages ADD INDEX idx_crm_stages_step (workspace_id, journey_step);
ALTER TABLE crm_pipelines ADD COLUMN is_default TINYINT NOT NULL DEFAULT 0;
ALTER TABLE crm_pipelines ADD COLUMN book VARCHAR(16) NOT NULL DEFAULT 'roofing';
ALTER TABLE crm_opportunities ADD COLUMN stage_changed_at DATETIME(3) NULL;
ALTER TABLE crm_reviews ADD COLUMN contact_id BIGINT NULL;
ALTER TABLE crm_reviews ADD INDEX idx_crm_reviews_contact (project_id, contact_id);
UPDATE crm_opportunities SET stage_changed_at = COALESCE(updated_at, created_at) WHERE stage_changed_at IS NULL;
INSERT INTO crm_pipelines (workspace_id, project_id, name, is_default, book)
  SELECT p.workspace_id, p.id, 'Customer journey', 1,
         CASE WHEN LOWER(p.domain) LIKE '%roof%' THEN 'roofing' WHEN LOWER(p.domain) REGEXP 'realty|homes|estate' THEN 'realty' ELSE 'roofing' END
  FROM projects p
  WHERE NOT EXISTS (SELECT 1 FROM crm_pipelines x WHERE x.project_id = p.id AND x.is_default = 1);
INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind, journey_step)
  SELECT pl.workspace_id, pl.id, st.name, st.pos, st.kind, st.step
  FROM crm_pipelines pl
  JOIN (SELECT 'new_lead' AS step, 'New lead' AS name, 0 AS pos, 'open' AS kind
        UNION ALL SELECT 'contacted', 'Contacted', 1, 'open'
        UNION ALL SELECT 'visit_scheduled', 'Visit scheduled', 2, 'open'
        UNION ALL SELECT 'bid_sent', 'Bid sent', 3, 'open'
        UNION ALL SELECT 'won', 'Won', 4, 'won'
        UNION ALL SELECT 'lost', 'Lost', 5, 'lost'
        UNION ALL SELECT 'scheduled', 'Scheduled', 6, 'won'
        UNION ALL SELECT 'in_progress', 'In progress', 7, 'won'
        UNION ALL SELECT 'done', 'Done', 8, 'won'
        UNION ALL SELECT 'invoiced', 'Invoiced', 9, 'won'
        UNION ALL SELECT 'paid', 'Paid', 10, 'won'
        UNION ALL SELECT 'review_asked', 'Review asked', 11, 'won'
        UNION ALL SELECT 'review_received', 'Review received', 12, 'won') st ON 1 = 1
  WHERE pl.is_default = 1 AND pl.book = 'roofing'
    AND NOT EXISTS (SELECT 1 FROM crm_stages s WHERE s.pipeline_id = pl.id AND s.journey_step IS NOT NULL);
INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind, journey_step)
  SELECT pl.workspace_id, pl.id, st.name, st.pos, st.kind, st.step
  FROM crm_pipelines pl
  JOIN (SELECT 'new_lead' AS step, 'New lead' AS name, 0 AS pos, 'open' AS kind
        UNION ALL SELECT 'contacted', 'Contacted', 1, 'open'
        UNION ALL SELECT 'consult', 'Consult', 2, 'open'
        UNION ALL SELECT 'listed_or_showing', 'Listed / showing', 3, 'open'
        UNION ALL SELECT 'under_contract', 'Under contract', 4, 'open'
        UNION ALL SELECT 'closed', 'Closed', 5, 'won'
        UNION ALL SELECT 'lost', 'Lost', 6, 'lost'
        UNION ALL SELECT 'review_asked', 'Review asked', 7, 'won'
        UNION ALL SELECT 'review_received', 'Review received', 8, 'won') st ON 1 = 1
  WHERE pl.is_default = 1 AND pl.book = 'realty'
    AND NOT EXISTS (SELECT 1 FROM crm_stages s WHERE s.pipeline_id = pl.id AND s.journey_step IS NOT NULL);
UPDATE crm_stages s
  JOIN (SELECT project_id, MIN(id) AS id FROM crm_pipelines WHERE is_default = 0 GROUP BY project_id) d ON d.id = s.pipeline_id
  SET s.journey_step = CASE LOWER(TRIM(s.name))
    WHEN 'new lead' THEN 'new_lead' WHEN 'contacted' THEN 'contacted' WHEN 'visit attended' THEN 'visit_scheduled'
    WHEN 'proposal sent' THEN 'bid_sent' WHEN 'sale' THEN 'won' WHEN 'won' THEN 'won' WHEN 'lost' THEN 'lost'
    WHEN 'left a review' THEN 'review_received' END
  WHERE s.journey_step IS NULL
    AND LOWER(TRIM(s.name)) IN ('new lead', 'contacted', 'visit attended', 'proposal sent', 'sale', 'won', 'lost', 'left a review');
UPDATE crm_stages
  SET kind = CASE WHEN journey_step = 'lost' THEN 'lost'
                  WHEN journey_step IN ('won', 'scheduled', 'in_progress', 'done', 'invoiced', 'paid', 'review_asked', 'review_received', 'closed') THEN 'won'
                  ELSE 'open' END
  WHERE journey_step IS NOT NULL
    AND kind <> CASE WHEN journey_step = 'lost' THEN 'lost'
                     WHEN journey_step IN ('won', 'scheduled', 'in_progress', 'done', 'invoiced', 'paid', 'review_asked', 'review_received', 'closed') THEN 'won'
                     ELSE 'open' END;
