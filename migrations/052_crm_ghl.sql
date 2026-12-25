-- GoHighLevel -> native CRM import (2026-10-02). External ids let the importer upsert by GHL id, so a re-run
-- adds nothing and only refreshes changed rows. Opportunity status comes from GHL (open/won/lost/abandoned);
-- GHL stages carry no won/lost meaning, so imported stages are kind 'open' and the deal keeps its own status.
ALTER TABLE crm_contacts ADD COLUMN external_source VARCHAR(16) NULL, ADD COLUMN external_id VARCHAR(64) NULL, ADD COLUMN external_updated_at DATETIME NULL;
CREATE UNIQUE INDEX uq_crm_contacts_ext ON crm_contacts (project_id, external_source, external_id);
ALTER TABLE crm_pipelines ADD COLUMN external_source VARCHAR(16) NULL, ADD COLUMN external_id VARCHAR(64) NULL;
CREATE UNIQUE INDEX uq_crm_pipelines_ext ON crm_pipelines (project_id, external_source, external_id);
ALTER TABLE crm_stages ADD COLUMN external_source VARCHAR(16) NULL, ADD COLUMN external_id VARCHAR(64) NULL;
CREATE UNIQUE INDEX uq_crm_stages_ext ON crm_stages (pipeline_id, external_source, external_id);
ALTER TABLE crm_opportunities ADD COLUMN status VARCHAR(12) NOT NULL DEFAULT 'open', ADD COLUMN external_source VARCHAR(16) NULL, ADD COLUMN external_id VARCHAR(64) NULL, ADD COLUMN external_updated_at DATETIME NULL;
CREATE UNIQUE INDEX uq_crm_opps_ext ON crm_opportunities (project_id, external_source, external_id);
