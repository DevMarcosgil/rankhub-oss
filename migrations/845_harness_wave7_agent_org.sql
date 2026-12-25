-- 845_harness_wave7_agent_org.sql (Harness Wave 7 — Agent Org, 2026-12-16)
-- Migration number: 845. The live tree's highest migration at build time was
-- 844 (Harness Wave 6 Brain), so W7 takes 845 — stated in the wave report per
-- repo rule 11.
-- Wave 3's Policy Engine enforces per-role monthly budgets on the 80/100 rule,
-- but until now the cap could only live in the workspace policy record: the
-- Agent Library (migration 830) carried no budget fields, so a hired role had
-- nothing for the gateway to read. This migration adds the cap where the
-- registry lives — on the package (the definition) and on the hire (the
-- hire-time snapshot, like the approval policy / credential scope / kill
-- criteria snapshots 830 already takes). Money is integer cents (repo rule).
-- The policy record's role_budgets entry stays the owner's override: when it
-- names a cap for a role it wins; otherwise the gateway reads the package cap.
-- Every statement is additive / IF NOT EXISTS, so a replay is a no-op.
ALTER TABLE va_agent_packages ADD COLUMN IF NOT EXISTS budget_cap_cents BIGINT NULL;
ALTER TABLE va_agent_hires ADD COLUMN IF NOT EXISTS budget_cap_cents BIGINT NULL;
