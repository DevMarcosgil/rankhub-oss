-- resumable
-- GHL parity W8.6 (events: create and publish a ticketed or RSVP event, D-A5-103). Additive: two new tables, nothing existing is touched.
--   crm_events          one event of a project: title, a URL slug, the public token its page is reached by, stored ONLY as its SHA-256
--                       (token_hash, src/util/token-hash.js) with the last 6 characters for the owner's list (token_hint), schedule and
--                       time zone, location, speakers and notices (plain text), a capacity, and draft or published status.
--   crm_event_tickets   the ticket types of one event: name, price in cents (free only until a payment key exists), capacity. A ticket
--                       taken off the list is archived (archived_at), never deleted, because registrations may point at it.
CREATE TABLE IF NOT EXISTS crm_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  title VARCHAR(160) NOT NULL,
  slug VARCHAR(80) NOT NULL,
  token_hash CHAR(64) NOT NULL,
  token_hint CHAR(6) NOT NULL DEFAULT '',
  description TEXT NULL,
  location VARCHAR(255) NULL,
  starts_at DATETIME(3) NOT NULL,
  ends_at DATETIME(3) NULL,
  time_zone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  speakers TEXT NULL,
  notices TEXT NULL,
  capacity INT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'draft',
  created_by INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_crm_events_slug (workspace_id, project_id, slug),
  UNIQUE KEY uq_crm_events_token_hash (token_hash),
  INDEX idx_crm_events_project (workspace_id, project_id, starts_at)
);
CREATE TABLE IF NOT EXISTS crm_event_tickets (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  event_id BIGINT NOT NULL,
  name VARCHAR(120) NOT NULL,
  price_cents INT NOT NULL DEFAULT 0,
  capacity INT NULL,
  sort_order INT NOT NULL DEFAULT 0,
  archived_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_crm_event_tickets_event (workspace_id, project_id, event_id)
);
