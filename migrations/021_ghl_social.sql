-- GoHighLevel Social Planner posting (Google Business Profile). Extra columns on the existing queue.
ALTER TABLE social_posts ADD COLUMN account_id VARCHAR(191) NULL;
ALTER TABLE social_posts ADD COLUMN location_key VARCHAR(16) NULL;
ALTER TABLE social_posts ADD COLUMN ghl_status VARCHAR(32) NULL;
ALTER TABLE social_posts ADD COLUMN post_url VARCHAR(500) NULL;
ALTER TABLE social_posts ADD COLUMN meta JSON NULL;
