-- 255_pm_portal_hash_not_null.sql (2026-10-17): pm_portal_links keeps its one UNIQUE key on the hashed token, NOT NULL.
-- Migration 253 hashed the portal tokens and emptied the raw `token` column (now NULLable, never written again), but left
-- the old UNIQUE key on that raw column and the new UNIQUE key on token_hash CHAR(64) NULL. The rule "no nullable column
-- in a UNIQUE key of a pm_ table" (test/realty-field-migrations.test.js) is a data-integrity rule: MySQL lets a nullable
-- UNIQUE column repeat NULL. The raw column drops out of the key; the hash is the key and is NOT NULL.
-- Every row already has a hash (253 backfilled the older rows, every insert since writes one); the UPDATE only covers a
-- row that somehow has none, with a value nobody can present, so the ALTER cannot fail on live data.
UPDATE pm_portal_links SET token_hash = SHA2(CONCAT('retired:', id, ':', UUID()), 256), revoked_at = COALESCE(revoked_at, NOW(3)) WHERE token_hash IS NULL;
ALTER TABLE pm_portal_links MODIFY COLUMN token_hash CHAR(64) NOT NULL, DROP INDEX uq_pm_portal_token;
