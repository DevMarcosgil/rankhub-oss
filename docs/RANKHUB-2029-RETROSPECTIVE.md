# RankHub 2029 Retrospective — Field Estimating, SEO/AEO & Closed-Loop Architecture

Date: 2026-12-27  
Branch: `gemini/rankhub-2029-seo-estimating-2026-12-27`  
Feature flag: `SEO_FIELD_2029=1` (enabled in `scripts/deploy.py` `FEATURES_ON`, `.env.example`, and `docker-compose.selfhost.yml`; off when env unset)  
Migration: `migrations/949_seo_field_2029_bridge.sql` (renumbered from `944` after `origin/main` landed `G-08` `944`, `G-11+G-12` `945`, `G-02` `946`, `G-05` `947`, and `G-07` `948`)  
Scope: Both private `rankhub` and public open-source `rankhub-oss` (full parity, zero personal identifiers)

---

## 1. Before Building: Four Principal-Architect Questions Answered

### 1. What a top professional in 2029 does here that wasn't asked for
They stop making RankHub **bigger** — it already carries **453+ tools across 22 toolkits** and **945 migrations on `main`** — and instead close the **broken cross-domain feedback loops** inside its own database:

1. **Field Estimating -> Local AEO/GEO Proof:** RankHub stores locked, audited insurance-grade estimates (`field_estimates`, `field_estimate_areas`, `field_estimate_items`, `migrations/334_estimating_cotality.sql`), hashed `field_photos` (`migrations/090_field_photos.sql`), and final vendor `field_measures` + accuracy gate runs (`migrations/945_measurement_feed_gate_runs.sql`), yet local cost evidence in `src/seo/aiseo-local-data.js` still asked operators to manually paste TSV rows by hand.
2. **Human-Only Public Profiles -> Machine-Readable Buyer-Agent Discovery:** RankHub serves `/pros/<domain>/` (`src/profiles.js`, `src/routes/pros-public.js`) with `ProfessionalService` JSON-LD for human browsers (no prices shown), yet published no per-project `/pros/<domain>/llms.txt`, `agent.json`, `proof.json`, or `evidence.jsonld` linking verified service scopes, k-anonymous price bands, city work proof packs, estimator intake, and `G-01` AI Booking feeds.
3. **Free-Text Lead Sources -> Closed-Loop Search/AI-to-Ledger Attribution:** Marketing ROI in `src/books/p7b.js` joined `books_marketing_spend` against raw `field_jobs.lead_source` strings, omitting the intermediate funnel (`field_estimates` RCV -> signed `field_proposals` -> immutable `books_journal_lines` income), `lead_events` fallback, cross-period revenue, and 2029 answer/booking/voice engines (`ChatGPT Search`, `Perplexity`, `Google AI Mode`, `Claude`, `Copilot`, `AI Booking`, `AI Voice Intake`).
4. **Manual Dual-Repo Drift -> Enforced Public-Core Parity:** Shipping features into private `rankhub` alone leaves `rankhub-oss` behind or risks accidental PII leakage. Building OSS-safe modules with synthetic fixtures, `verify-open-source-clean.mjs`, and identical feature-branch parity keeps both repos mathematically aligned.

### 2. Original primary information started from (instead of stale summaries)
Stale prose summaries disagree with the code (for example, `README.md` still cites "88 tool pages" and "001...005" migrations). Primary sources inspected directly:

- **Schema & migrations:** `migrations/001` through `migrations/945` (including `079_field_jobs.sql`, `090_field_photos.sql`, `098_field_proposals.sql`, `171_books_ledger.sql`, `258_roofr_instant_estimator.sql`, `334_estimating_cotality.sql`, `530_lead_tracking.sql`, `943_referral_pilot.sql`, `944_voice_intake_ga.sql`, and `945_measurement_feed_gate_runs.sql`).
- **Module graph & routes:** `docs/MAP.md`, `src/ia.js`, `src/tools/index.js`, `src/app.js`, `src/security.js`, `src/routes/pros-public.js`, `src/api/ai-booking.js`, `src/ros/ros-request-scope.js`, `src/api/mcp-tools.js`, `bin/rankhub-mcp.js`.
- **Money, AI, & policy code:** `public/field-estimating-math.js`, `src/field/estimating.js`, `src/field/estimator-embed.js` (`TOKEN_RE`), `src/field/estimator-gate.js`, `src/field/measurement-feed.js`, `src/field/proposals.js`, `src/integrations/wordpress.js`, `src/books/p7b.js`, `src/profiles.js`, `src/seo/aiseo-agentic-readiness.js`, `src/seo/aiseo-local-data.js`, `src/harness/policy.js`, `tsconfig.json`, and `scripts/gates.mjs`.
- **OSS clean-room gates:** `scripts/build-open-source-release.mjs` and `scripts/verify-open-source-clean.mjs`.

### 3. Exact methods and tools used
- **Zero-dependency pure math & provenance leaf (`src/seo/field-evidence-math.js`):** BigInt integer-cent half-up rounding (`roundDiv`), k-anonymous (`MIN_K_ANONYMITY = 5`) nearest-rank quartiles, city geo-proof aggregation (`MIN_CITY_PROOF_JOBS = 3`), quantity scaling (`scalePriceBandForQuantity`), snapshot staleness/drift detection (`detectSnapshotDrift`), regex PII screening/redaction, and a self-contained FIPS 180-4 SHA-256 digest function (verified byte-for-byte against `node:crypto`) so the leaf has zero imports and widens the `tsconfig.json` `checkJs` ratchet under `"types": []`.
- **Two-file tool architecture (`docs/CONVENTIONS.md`):** Engine `src/seo/field-seo-2029.js` + adapter `src/tools/seo-field-2029.js`, gated behind `SEO_FIELD_2029=1` (`config.seo.field2029`).
- **Full-surface parity:** Classic EJS (`views/tools/seo-field-2029.ejs`), Guarded ROS (`src/ros/field-seo-2029-plugin.js`, `views/ros/page-grow-field-2029.ejs`, `src/ros/ros-request-scope.js`), public opt-in discovery endpoints (`/pros/:domain/{llms.txt,agent.json,proof.json,evidence.jsonld}`), REST `/api/v1/tools/seo/field-2029`, HTTP & stdio MCP (`SEO_FIELD_2029_TOOLS`), Policy Engine Tier 0/1/3 classification (`src/harness/policy.js`), verified WordPress draft push (`src/integrations/wordpress.js`), and Spanish `I18N_ES` translations (`src/i18n-es.js`).
- **Falsifiable verification toolchain:** Failing-first tests executed serially (`node scripts/quiet.mjs -- node --test <file>`) against real MariaDB 10.11+, `npm run map`, `npm run typecheck`, `npm run gates -- --human`, and clean-room export scan via `scripts/build-open-source-release.mjs` + `scripts/verify-open-source-clean.mjs`.

### 4. How we know the result is actually right (falsifiable invariants)
1. **Honest small-sample floor:** Mining `0..4` locked estimates returns `state: 'needs'` and writes **0** price snapshots; mining `0..2` jobs returns `state: 'needs'` and writes **0** city proof packs.
2. **Exact-cent math:** Mining `5` or `6` locked estimates and scaling to `24.5 SQ` matches hand-calculated BigInt unit rates (`roundDiv`) to the exact cent.
3. **Zero PII leakage:** Customer names, emails, phones, and street house numbers never appear in snapshots, city proofs, JSON-LD, HTML answer blocks, `/pros/:domain/{llms.txt,agent.json,proof.json,evidence.jsonld}`.
4. **Tier-3 publication gate & SSRF rejection:** Draft snapshots/proofs and disabled `agent_discovery_enabled=0` return `404` publicly; non-owner (`member`) approval/settings/WP-draft calls fail `403` and unapproved snapshot prices are redacted without `money.view`; off-domain URLs fail `400`.
5. **Closed-loop ledger reconciliation:** Seeded jobs across `Perplexity AI`, `ChatGPT Search`, `Instant Estimator`, `AI Booking`, and `lead_events` `phone_receptionist` (including cross-month income posting) reconcile to `books_journal_lines` with `0n` cent drift and `0` lead double-counts.
6. **Verified WordPress draft push:** Missing WP connection returns honest `state: 'needs'`; connected WP creates `status: 'draft'` verified by read-back and blocks duplicates (`409`).
7. **Flag-off invisibility & dual-repo clean-room parity:** With `SEO_FIELD_2029` unset, the tool, MCP wrappers, public endpoints, and ROS route stay absent. `map`, `typecheck`, `gates`, MariaDB tests, and OSS clean verification pass with `0` violations in both `rankhub` and `rankhub-oss`.

---

## 2. Rewritten Deeper Request

> Audit RankHub from primary code, migrations (`001..948`), and live protocol specs as if reviewing it from 2029. Identify the broken cross-domain feedback loops between Field Estimating, Field Photos, Accuracy Gate runs, SEO/AEO, public business discovery, AI Booking (`G-01`), AI Voice Intake (`G-08`), `Books` ledger attribution, and `rankhub` <-> `rankhub-oss` parity. Document the retrospective in `docs/RANKHUB-2029-RETROSPECTIVE.md`, build Waves 1 & 2 behind `SEO_FIELD_2029=1` (migration `949`) with failing-first tests, debug repo-wide broken test suites (`test_deploy_settings.py`, `gaps5.playbook.test.js`, `i18n-es-coverage.pure.test.js`), verify everything on MariaDB 10.11+ and `verify-open-source-clean.mjs`, and push identical feature branches & PRs to both `rankhub` and `rankhub-oss`.

---

## 3. 2029 Retrospective Feature & Architecture Ledger

| # | 2027-2029 Shift | State Before This Branch | Target 2029 Architecture | Status on This Branch |
|---|---|---|---|---|
| 1 | First-party proprietary pricing proof for AI answer engines | Manual TSV paste only (`src/seo/aiseo-local-data.js`) | Live k-anonymous (`k >= 5`) mining from locked `field_estimates` with BigInt Q1/Median/Q3, scaling calculator, drift detection & SHA-256 provenance digest | **Built & wired** (`src/seo/field-evidence-math.js`, `src/seo/field-seo-2029.js`, migration `949`) |
| 2 | Machine-readable structured pricing (`UnitPriceSpecification`) | `src/profiles.js` omits prices (`ProfessionalService` only) | Owner-approved `HomeAndConstructionBusiness` + `Offer` + `UnitPriceSpecification` JSON-LD using real `projects.name`, served at `/pros/:domain/evidence.jsonld` (human `/pros/:domain/` stays price-free) | **Built & wired** (`buildFieldEvidenceJsonLd`, `buildCombinedEvidenceJsonLd`) |
| 3 | Buyer-agent discovery (`llms.txt` per business) | Site-level `/llms.txt` for RankHub itself only | Opt-in per-project `/pros/:domain/llms.txt` passing `auditLlmsTxt` with price bands, city proofs, estimator intake & optional `G-01` AI Booking feed | **Built & wired** (`src/routes/pros-public.js`, `src/security.js`) |
| 4 | Autonomous agent capability card & proof feed (`agent.json`, `proof.json`) | Missing | Opt-in `/pros/:domain/agent.json` & `/pros/:domain/proof.json` advertising service area, price bands, city proofs, `G-12` gate status & `G-01` booking links | **Built & wired** (`buildProjectAgentCard`, `buildPublicProofFeed`) |
| 5 | Deterministic 2029 Agentic Quote Readiness score | Split across crawler check & manual worksheets | Unified 100-point rubric: AI crawler access (20), entity profile (20), `llms.txt` + `agent.json` (20), estimate + city proof (25), quote/AI-booking intake (15) | **Built & wired** (`scoreAgenticReadiness`) |
| 6 | Closed-loop AI/Search -> Estimate -> Proposal -> `Books` ROI | `src/books/p7b.js` tracks spend vs free-text `lead_source` | 15-surface canonical classifier (incl. `AI Booking`, `AI Voice Intake`), `lead_events` fallback, and cross-period `Books` revenue in BigInt cents & basis points | **Built & wired** (`classifyAcquisitionSurface`, `computeSurfaceAttribution`, `attributionReport2029`) |
| 7 | PII-safe public evidence firewall & `money.view` redaction | Regex check inside manual worksheet paste | Automated redaction + fail-closed `containsPii`, plus `money.view` redaction on unapproved draft snapshots & attribution | **Built & wired** (`containsPii`, `scrubEvidenceText`, `redactSnapshots`) |
| 8 | Governance & verified WordPress draft delivery | Generic tool fall-through rules | Explicit Policy Engine classification (Tier 0 read, Tier 1 draft mine/archive, Tier 3 owner-gated approve/settings/WP draft push) + read-back-verified WP draft HTML+JSON-LD | **Built & wired** (`src/harness/policy.js`, `pushEvidenceDraftToWordPress`) |
| 9 | City geo-proof packs with photo/measurement provenance | No roll-up linking jobs, `field_photos` SHA-256, and `field_measures` | k-anonymous (`n >= 3`) city proof packs with stage breakdown, before/after counts, final vendor measures & `G-12` gate status | **Built & wired** (`computeCityWorkProof`, `mineCityWorkProof`, `seo_field_city_proofs`) |
| 10 | Dual-shell, MCP, & bilingual parity | Scattered across Classic-only or MCP-only patches | Classic EJS + interactive Guarded ROS + REST `/api/v1` + 7 HTTP/stdio MCP tools (`SEO_FIELD_2029_TOOLS`) + Spanish `ES_APP` | **Built & wired** (`seo-field-2029`, `field-seo-2029-plugin.js`, `mcp-tools.js`, `i18n-es.js`) |
| 11 | Hardware/C2PA camera-enclave photo signing | Server-side SHA-256 content hashes & EXIF stripping | Native iOS Secure Enclave / C2PA certificate-authority signing of raw job photos | **Documented boundary** (needs external CA + iOS Xcode device signing; SHA-256 photo hash provenance is now aggregated in city proofs) |
| 12 | Live vendor Xactimate/Cotality monthly price feeds & binary `.ESX` | Reference templates + experimental XML export + `G-11` seam | Direct licensed vendor price-list feed sync & verified `.ESX` round-trip | **Documented boundary** (closed vendor schemas/licenses; `G-11` feed seam stays credential-gated) |

---

## 4. Honest Operational Limits
- **`SEO_FIELD_2029=1` is wired in `deploy.py` `FEATURES_ON` + `.env.example` + `docker-compose.selfhost.yml`**; `src/config.js` still reads `env.SEO_FIELD_2029 === '1'` so `RANKHUB_SEO_FIELD_2029=0` disables it instantly and flag-off tests remain intact.
- **Per-project public opt-in:** `/pros/:domain/{llms.txt,agent.json,proof.json,evidence.jsonld}` stays private (`404`) until an owner enables `public_enabled` + `agent_discovery_enabled` and approves snapshots/city proofs.
- **External dependencies preserved honestly:** Live GBP write-back, licensed vendor `.ESX` feeds, C2PA hardware certificates, and autonomous external booking commits remain explicitly parked rather than stubbed with fake data.
