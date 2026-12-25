-- Net Life Stage NL-A (NET_LIFE, default off) — the per-seat personal layer.
-- Privacy invariant (brief §NL.5): every table is keyed workspace_id + user_id
-- (the seat). There is deliberately NO workspace-shared Net Life table and NO
-- admin/owner read path: queries filter on the seat derived from the verified
-- credential/session, never on a parameter. Money is integer cents.
-- Additive + idempotent (CREATE TABLE IF NOT EXISTS), per AGENTS.md rule 11.

CREATE TABLE IF NOT EXISTS netlife_profiles (
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  onboarded_at DATETIME(3) NULL,
  primary_goal VARCHAR(60) NULL,
  north_star TEXT NULL,
  review_cadence VARCHAR(16) NOT NULL DEFAULT 'weekly',
  stake_json TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, user_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_accounts (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(120) NOT NULL,
  kind VARCHAR(16) NOT NULL DEFAULT 'asset',
  category VARCHAR(40) NOT NULL DEFAULT 'cash',
  balance_cents BIGINT NOT NULL DEFAULT 0,
  apr DECIMAL(6,3) NULL,
  minimum_cents BIGINT NULL,
  due_day TINYINT NULL,
  institution VARCHAR(120) NULL,
  include_net_worth TINYINT NOT NULL DEFAULT 1,
  archived_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY ix_nl_accounts_seat (workspace_id, user_id, kind)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_balance_snapshots (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  account_id BIGINT UNSIGNED NOT NULL,
  balance_cents BIGINT NOT NULL,
  captured_at DATE NOT NULL,
  note VARCHAR(240) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_nl_snaps_seat (workspace_id, user_id, account_id, captured_at)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_debt_plans (
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  strategy VARCHAR(16) NOT NULL DEFAULT 'avalanche',
  extra_cents BIGINT NOT NULL DEFAULT 0,
  custom_order_json TEXT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, user_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_goals (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  segment VARCHAR(24) NULL,
  title VARCHAR(200) NOT NULL,
  target_cents BIGINT NULL,
  saved_cents BIGINT NOT NULL DEFAULT 0,
  target_date DATE NULL,
  why TEXT NULL,
  smart_json TEXT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'active',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY ix_nl_goals_seat (workspace_id, user_id, status)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_milestones (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  goal_id BIGINT UNSIGNED NULL,
  kind VARCHAR(40) NOT NULL,
  label VARCHAR(200) NOT NULL,
  hit_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_nl_milestones_seat (workspace_id, user_id, kind)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_budgets (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  category VARCHAR(60) NOT NULL,
  limit_cents BIGINT NOT NULL DEFAULT 0,
  is_sinking TINYINT NOT NULL DEFAULT 0,
  sinking_target_cents BIGINT NULL,
  sinking_due DATE NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_nl_budget_cat (workspace_id, user_id, category)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_transactions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  account_id BIGINT UNSIGNED NULL,
  category VARCHAR(60) NULL,
  amount_cents BIGINT NOT NULL,
  note VARCHAR(240) NULL,
  occurred_on DATE NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_nl_tx_seat (workspace_id, user_id, occurred_on)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_habits (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  segment VARCHAR(24) NULL,
  title VARCHAR(200) NOT NULL,
  cadence VARCHAR(16) NOT NULL DEFAULT 'daily',
  freezes_left INT NOT NULL DEFAULT 4,
  archived_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_nl_habits_seat (workspace_id, user_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_habit_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  habit_id BIGINT UNSIGNED NOT NULL,
  log_date DATE NOT NULL,
  state VARCHAR(12) NOT NULL DEFAULT 'done',
  note VARCHAR(240) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_nl_habit_log (workspace_id, user_id, habit_id, log_date)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_todos (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  title VARCHAR(240) NOT NULL,
  segment VARCHAR(24) NULL,
  priority VARCHAR(8) NOT NULL DEFAULT 'P3',
  due_date DATE NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'open',
  delegated_to VARCHAR(120) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY ix_nl_todos_seat (workspace_id, user_id, state, due_date)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_commitments (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  title VARCHAR(240) NOT NULL,
  counterparty VARCHAR(160) NULL,
  due_date DATE NULL,
  cadence VARCHAR(16) NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'open',
  stake_json TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY ix_nl_commitments_seat (workspace_id, user_id, state, due_date)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_wheel_ratings (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  segment VARCHAR(24) NOT NULL,
  satisfaction TINYINT NOT NULL,
  note TEXT NULL,
  rated_on DATE NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_nl_wheel_seat (workspace_id, user_id, segment, rated_on)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_health_logs (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  metric VARCHAR(32) NOT NULL,
  value DECIMAL(10,2) NOT NULL,
  unit VARCHAR(16) NULL,
  logged_on DATE NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_nl_health_seat (workspace_id, user_id, metric, logged_on)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_contacts_personal (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(160) NOT NULL,
  relationship VARCHAR(80) NULL,
  birthday VARCHAR(10) NULL,
  cadence_days INT NULL,
  last_touch DATE NULL,
  notes TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY ix_nl_contacts_seat (workspace_id, user_id)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_documents (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  doc_type VARCHAR(40) NOT NULL,
  title VARCHAR(200) NOT NULL,
  issuer VARCHAR(160) NULL,
  renewal_date DATE NULL,
  location_note VARCHAR(240) NULL,
  handoff_notes TEXT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY ix_nl_documents_seat (workspace_id, user_id, renewal_date)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS netlife_subscriptions (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  workspace_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  name VARCHAR(160) NOT NULL,
  amount_cents BIGINT NOT NULL DEFAULT 0,
  cadence VARCHAR(16) NOT NULL DEFAULT 'monthly',
  renewal_date DATE NULL,
  last_used DATE NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'active',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY ix_nl_subs_seat (workspace_id, user_id, state)
) ENGINE=InnoDB;
