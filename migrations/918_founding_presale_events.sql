-- Founding pre-sell page analytics ($37 launch, Dec 22, 2026, Lane j).
-- Migration 918: next free number on main as of Dec 22, 2026 (917_lead_builder
-- is the tip). Additive + idempotent, per repo rule 11.
--
-- presale_events   one row per Founding pre-sell page event, written ONLY by
--                  src/routes/founding-presale.js while FOUNDING_PRESALE=1:
--                    page_view      GET /founding-presale (ua_class 'browser'
--                                   rows are the Gate G3 "qualified visits")
--                    checkout_start POST /founding-presale/checkout;
--                                   stripe_ready = 1 only when the billing
--                                   settings were live and Stripe was engaged
--                                   (dark-mode attempts never count for G3)
--                  No personal data: the visitor IP is stored only as a
--                  SHA-256 hash, no email/name is ever written here (checkout
--                  details live in signup_intents, migration 899). Platform
--                  table like signup_intents: no workspace exists yet, so no
--                  workspace_id/project_id scoping applies.
CREATE TABLE IF NOT EXISTS presale_events (
  id BIGINT NOT NULL AUTO_INCREMENT,
  event VARCHAR(32) NOT NULL,
  ip_hash CHAR(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  ua VARCHAR(400) NULL,
  ua_class VARCHAR(16) NOT NULL DEFAULT 'browser',
  referrer_host VARCHAR(191) NULL,
  utm_source VARCHAR(120) NULL,
  stripe_ready TINYINT(1) NOT NULL DEFAULT 0,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  INDEX idx_presale_event (event, stripe_ready, created_at),
  INDEX idx_presale_class (event, ua_class, created_at)
) ENGINE=InnoDB;
