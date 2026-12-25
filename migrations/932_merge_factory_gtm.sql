-- Factory × GTM merge (Dec 24, 2026): the GTM campaign stops being a
-- separate system linked from the App Factory and becomes the LAUNCH
-- STAGE of the factory item's own lineage. The campaign row names its
-- parent idea (and the spec it was launched from, when one is named) in
-- the App Factory work records; the idea row's campaign_id — a column
-- the factory store has carried since the app's own schema — points
-- back. One lineage, readable from either side; the GTM engine
-- (layers, items, runners, draft-send) operates on the campaign row
-- exactly as before. Pre-merge campaigns keep NULL lineage and keep
-- working. Additive only, in the 924 style.
ALTER TABLE gtm_campaigns ADD COLUMN factory_idea_id INT NULL;
ALTER TABLE gtm_campaigns ADD COLUMN factory_spec_id INT NULL;
ALTER TABLE gtm_campaigns ADD KEY gtm_campaign_factory_idea (workspace_id, project_id, factory_idea_id);
