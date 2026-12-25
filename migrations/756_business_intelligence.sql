-- resumable
CREATE TABLE IF NOT EXISTS company_observations (
 id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
 workspace_id INT NOT NULL,
 project_id INT NOT NULL,
 domain VARCHAR(191) NOT NULL,
 kind VARCHAR(24) NOT NULL,
 observed_on DATE NOT NULL,
 facts_json JSON NOT NULL,
 created_by INT NOT NULL,
 created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 KEY company_profile (workspace_id,project_id,domain,observed_on,id),
 KEY company_map (workspace_id,project_id,kind,observed_on)
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS company_permit_imports (
 id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
 workspace_id INT NOT NULL,
 project_id INT NOT NULL,
 domain VARCHAR(191) NOT NULL,
 company VARCHAR(120) NOT NULL,
 city VARCHAR(40) NOT NULL,
 report_month CHAR(7) NOT NULL,
 imported_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 imported_by INT NOT NULL,
 rows_json JSON NOT NULL,
 UNIQUE KEY source_month (workspace_id,project_id,domain,city,report_month)
) ENGINE=InnoDB;
