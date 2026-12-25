## What does this change do?

<!-- Plain description of the bug fixed or workflow added. -->

## Verification & Quality Checklist

- [ ] **Shell parity:** User-facing changes work in both **Classic** and **ROS** shells (and Spanish `src/i18n-es.js` keys are added for new `tr(...)` strings).
- [ ] **Tenant scoping & money rules:** All queries filter by `workspace_id` / `project_id`; money is integer cents; posted `Books` entries remain immutable.
- [ ] **Migrations (if any):** Additive & idempotent only (`migrations/<NNN>_<name>.sql`); number stated here: `N/A`
- [ ] **Synthetic data only:** Zero real customer PII, phone numbers, addresses, personal emails, or credentials in code, tests, or screenshots.
- [ ] **Tests & static gates run:**
  - `TEST_DATABASE_URL=... node scripts/quiet.mjs -- node --test test/<file>.test.js`
  - `npm run map` (if routes, tables, migrations, or tests changed)
  - `npm run typecheck`
  - `npm run gates -- --human` (0 new violations)

## Contributor License Agreement (CLA Required — No CLA, No Merge)

- [ ] I have read and agree to [`CLA.md`](../CLA.md), [`CONTRIBUTING.md`](../CONTRIBUTING.md), and [`TRADEMARK.md`](../TRADEMARK.md), and signed off my commits (`git commit -s`).
  - **Signed:** `<!-- Your Full Legal Name (GitHub handle / Organization if applicable) — YYYY-MM-DD -->`
