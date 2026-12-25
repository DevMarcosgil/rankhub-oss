-- resumable
-- Optional customer product choices on proposals. Existing proposals have no specification questions.
ALTER TABLE field_proposals ADD COLUMN product_specs JSON NULL;
ALTER TABLE field_proposals ADD COLUMN chosen_product_specs JSON NULL;
