-- 174_books_alerts.sql (Books › Alerts, 2026-10-08: "a tab that shows what's going on with the books, any mismatches").
-- resumable
-- books_alert_dismissals  one row per alert the owner dismissed with a note (src/books/alerts.js). alert_key names the
--                         check and the record (diff:ar:77, date:field_ar:77, dup:field_costs:12:13, ...); amount_cents is
--                         the alert's amount when it was dismissed. The alert stays hidden while its amount is the same
--                         and comes back when the amount changes. "Show again" deletes the row.
--                         UNIQUE (project_id, alert_key): every column NOT NULL, so the key is real.
-- No CHARACTER SET / COLLATE (test/schema.collation.test.js).
CREATE TABLE IF NOT EXISTS books_alert_dismissals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  workspace_id INT NOT NULL,
  project_id INT NOT NULL,
  alert_key VARCHAR(160) NOT NULL,
  amount_cents BIGINT NOT NULL DEFAULT 0,
  note VARCHAR(255) NOT NULL,
  user_id INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_books_alert_dismissal (project_id, alert_key),
  INDEX idx_books_alert_dismissals_scope (workspace_id, project_id)
);
