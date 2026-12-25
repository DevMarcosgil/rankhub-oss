-- Link repository: per-referring-domain category cache (migration 524, 2026-11-29).
-- Semrush's backlinks_categories_profile needs a topical category per referring domain. DataForSEO Labs
-- categories_for_domain answers one domain per paid call, so the answer is cached once per domain per
-- workspace and reused by every target that domain links to. Additive + idempotent, like every migration.
CREATE TABLE IF NOT EXISTS backlink_refdomain_categories (
  workspace_id INT NOT NULL,
  domain VARCHAR(191) NOT NULL,
  categories JSON NULL,
  fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (workspace_id, domain)
);
