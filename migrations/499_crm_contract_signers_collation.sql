-- resumable
-- 499_crm_contract_signers_collation.sql (2026-11-25).
-- Migration 441 already ran live (schema_migrations / schema_migration_runs on the 2026-11-24
-- read-only live snapshot: applied 2026-11-14 04:22:16, state complete). That file must not
-- be rewritten (checksum immutability). It created crm_contract_signers with DEFAULT CHARSET=utf8mb4
-- and no COLLATE, so on production MariaDB 11.8 the table is utf8mb4_uca1400_ai_ci while field_jobs
-- and the rest of the live schema are utf8mb4_unicode_ci — the same mix 142 exists to prevent.
-- The live table had no rows in that snapshot.
--
-- This follow-up converts only crm_contract_signers to the same target 142 uses: the collation of
-- field_jobs, falling back to @@collation_database. No collation name is hard-coded. If the table
-- is already aligned, or is missing, every statement is SELECT 1 / SELECT NULL (replay-safe). A
-- unique-index collision under the target collation skips the CONVERT and records a warning, as 142
-- does. 441 itself is left untouched.
SET @rh_lwt = @@SESSION.lock_wait_timeout;
SET SESSION lock_wait_timeout = 120;
SET @rh_gcl = @@SESSION.group_concat_max_len;
SET SESSION group_concat_max_len = 65536;
SET @rh_migration_warning = NULL;
SET @rh_coll = COALESCE((SELECT TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'field_jobs' AND TABLE_COLLATION LIKE 'utf8mb4%' AND TABLE_COLLATION <> 'utf8mb4_bin'), @@collation_database);
SET @rh_need = ((SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'crm_contract_signers' AND BINARY TABLE_COLLATION <> BINARY @rh_coll) + (SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'crm_contract_signers' AND COLLATION_NAME IS NOT NULL AND COLLATION_NAME <> 'utf8mb4_bin' AND BINARY COLLATION_NAME <> BINARY @rh_coll)) > 0;
SET @rh_sql = IF(@rh_need, COALESCE((SELECT CONCAT('SELECT NULLIF(CONCAT_WS('', '', ', GROUP_CONCAT(x.e SEPARATOR ', '), '), '''') INTO @rh_dup') FROM (SELECT CONCAT('IF(EXISTS(SELECT 1 FROM `crm_contract_signers` WHERE ', GROUP_CONCAT(CONCAT('`', s.COLUMN_NAME, '` IS NOT NULL') ORDER BY s.SEQ_IN_INDEX SEPARATOR ' AND '), ' GROUP BY ', GROUP_CONCAT(IF(c.COLLATION_NAME IS NULL, CONCAT('`', s.COLUMN_NAME, '`'), CONCAT('CONVERT(', IF(s.SUB_PART IS NULL, CONCAT('`', s.COLUMN_NAME, '`'), CONCAT('LEFT(`', s.COLUMN_NAME, '`, ', s.SUB_PART, ')')), ' USING utf8mb4) COLLATE ', @rh_coll)) ORDER BY s.SEQ_IN_INDEX SEPARATOR ', '), ' HAVING COUNT(*) > 1), ''', s.INDEX_NAME, ''', NULL)') AS e FROM information_schema.STATISTICS s JOIN information_schema.COLUMNS c ON c.COLUMN_NAME = s.COLUMN_NAME WHERE s.TABLE_SCHEMA = DATABASE() AND s.TABLE_NAME = 'crm_contract_signers' AND c.TABLE_SCHEMA = DATABASE() AND c.TABLE_NAME = 'crm_contract_signers' AND s.NON_UNIQUE = 0 GROUP BY s.INDEX_NAME HAVING SUM(c.COLLATION_NAME IS NOT NULL) > 0) x), 'SELECT NULL INTO @rh_dup'), 'SELECT NULL INTO @rh_dup');
PREPARE rh_stmt FROM @rh_sql;
EXECUTE rh_stmt;
DEALLOCATE PREPARE rh_stmt;
SET @rh_sql = IF(@rh_need AND @rh_dup IS NULL, CONCAT('ALTER TABLE `crm_contract_signers` CONVERT TO CHARACTER SET utf8mb4 COLLATE ', @rh_coll), 'SELECT 1');
PREPARE rh_stmt FROM @rh_sql;
EXECUTE rh_stmt;
DEALLOCATE PREPARE rh_stmt;
SET @rh_migration_warning = IF(@rh_dup IS NULL, @rh_migration_warning, CONCAT_WS(' | ', @rh_migration_warning, CONCAT('crm_contract_signers skipped, duplicate keys under ', @rh_coll, ' in unique index ', @rh_dup)));
SET SESSION group_concat_max_len = @rh_gcl;
SET SESSION lock_wait_timeout = @rh_lwt;
