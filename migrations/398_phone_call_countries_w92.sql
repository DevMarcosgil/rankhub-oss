-- GoHighLevel parity W9.2 (D-A2-068, allowed calling countries). Additive: one new table, nothing existing is rewritten.
--   crm_call_countries  one row per ISO 3166 country code a project may place calls to (outbound only). No rows = no restriction.
--                       The check runs only when CRM_PHONE_COUNTRY_GUARD=1.
CREATE TABLE IF NOT EXISTS crm_call_countries (
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  iso2 CHAR(2) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (workspace_id, project_id, iso2)
);
