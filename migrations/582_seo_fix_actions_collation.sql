-- resumable
-- 582_seo_fix_actions_collation.sql (2026-12-02).
-- 581_seo_fixit.sql is on main and its checksum must not change. It created seo_fix_actions
-- with DEFAULT CHARSET=utf8mb4 and no COLLATE, so on MariaDB 11.8 the table is
-- utf8mb4_uca1400_ai_ci while the rest of the schema inherits the database default. This
-- follow-up converts only seo_fix_actions to the collation of field_jobs, falling back to
-- @@collation_database. No collation name is hard-coded. If the table is already aligned,
-- or is missing, every statement is SELECT 1 / SELECT NULL (replay-safe). A unique-index
-- collision under the target collation skips the CONVERT and records a warning, as 142 does.
-- 581 itself is left untouched.
-- MariaDB stores JSON as LONGTEXT utf8mb4_bin. CONVERT moves payload off that collation.
-- The same restore 142 uses puts it back (MODIFY ... JSON), and only when it is no longer
-- utf8mb4_bin, so a second run is a no-op. Nullability stays NULL; the column has no default.
SET @rh_lwt = @@SESSION.lock_wait_timeout;
SET SESSION lock_wait_timeout = 120;
SET @rh_gcl = @@SESSION.group_concat_max_len;
SET SESSION group_concat_max_len = 65536;
SET @rh_migration_warning = NULL;
SET @rh_coll = COALESCE((SELECT TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'field_jobs' AND TABLE_COLLATION LIKE 'utf8mb4%' AND TABLE_COLLATION <> 'utf8mb4_bin'), @@collation_database);
SET @rh_need = ((SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seo_fix_actions' AND BINARY TABLE_COLLATION <> BINARY @rh_coll) + (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seo_fix_actions' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin' AND BINARY COLLATION_NAME <> BINARY @rh_coll)) > 0;
SET @rh_sql = IF(@rh_need, COALESCE((SELECT CONCAT('SELECT NULLIF(CONCAT_WS('', '', ', GROUP_CONCAT(x.e SEPARATOR ', '), '), '''') INTO @rh_dup') FROM (SELECT CONCAT('IF(EXISTS(SELECT 1 FROM `seo_fix_actions` WHERE ', GROUP_CONCAT(CONCAT('`', s.COLUMN_NAME, '` IS NOT NULL') ORDER BY s.SEQ_IN_INDEX SEPARATOR ' AND '), ' GROUP BY ', GROUP_CONCAT(IF(c.COLLATION_NAME IS NULL, CONCAT('`', s.COLUMN_NAME, '`'), CONCAT('CONVERT(', IF(s.SUB_PART IS NULL, CONCAT('`', s.COLUMN_NAME, '`'), CONCAT('LEFT(`', s.COLUMN_NAME, '`, ', s.SUB_PART, ')')), ' USING utf8mb4) COLLATE ', @rh_coll)) ORDER BY s.SEQ_IN_INDEX SEPARATOR ', '), ' HAVING COUNT(*) > 1), ''', s.INDEX_NAME, ''', NULL)') AS e FROM information_schema.STATISTICS s JOIN information_schema.COLUMNS c ON c.COLUMN_NAME = s.COLUMN_NAME WHERE s.TABLE_SCHEMA = DATABASE() AND s.TABLE_NAME = 'seo_fix_actions' AND c.TABLE_SCHEMA = DATABASE() AND c.TABLE_NAME = 'seo_fix_actions' AND s.NON_UNIQUE = 0 GROUP BY s.INDEX_NAME HAVING SUM(c.COLLATION_NAME IS NOT NULL) > 0) x), 'SELECT NULL INTO @rh_dup'), 'SELECT NULL INTO @rh_dup');
PREPARE rh_stmt FROM @rh_sql;
EXECUTE rh_stmt;
DEALLOCATE PREPARE rh_stmt;
SET @rh_sql = IF(@rh_need AND @rh_dup IS NULL, CONCAT('ALTER TABLE `seo_fix_actions` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @rh_coll), 'SELECT 1');
PREPARE rh_stmt FROM @rh_sql;
EXECUTE rh_stmt;
DEALLOCATE PREPARE rh_stmt;
SET @rh_migration_warning = IF(@rh_dup IS NULL, @rh_migration_warning, CONCAT_WS(' | ', @rh_migration_warning, CONCAT('seo_fix_actions skipped, duplicate keys under ', @rh_coll, ' in unique index ', @rh_dup)));
SET @rh_sql = IF((SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'seo_fix_actions' AND COLUMN_NAME = 'payload' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin') > 0, 'ALTER TABLE `seo_fix_actions` MODIFY `payload` JSON NULL', 'SELECT 1');
PREPARE rh_stmt FROM @rh_sql;
EXECUTE rh_stmt;
DEALLOCATE PREPARE rh_stmt;
SET SESSION group_concat_max_len = @rh_gcl;
SET SESSION lock_wait_timeout = @rh_lwt;
