# Pack D — Vertical Agent Launch Buildables Wiring Guide

## Migrations Used (`680`–`689`)
- `migrations/680-pack-d-plan-bundle.sql` — `va_workspace_plans`, `va_plan_grant_overrides`
- `migrations/681-pack-d-ai-cost-ledger.sql` — `va_ai_cost_ledger`, `va_ai_cap_events`
- `migrations/682-pack-d-telephony-and-superadmin.sql` — `va_telephony_provisioning`, `va_superadmin_audit_log`, `va_superadmin_support_notes`
- `migrations/683-pack-d-work-log-and-packs.sql` — `va_work_log`, `va_trade_pack_adoptions`, `va_business_in_a_box_drafts`
- `migrations/684-pack-d-learn-and-progression.sql` — `va_learn_catalog_items`, `va_learner_progress`, `va_start_track_exercises`
- `migrations/685-pack-d-zettle-brain.sql` — `va_zettle_notes`, `va_zettle_links`
- `migrations/686-pack-d-mcp-and-workshop.sql` — `va_mcp_tokens`, `va_mcp_external_servers`, `va_workshop_tools`
- `migrations/687-pack-d-flows-and-canvas.sql` — `va_flow_templates`, `va_automation_canvases`
- `migrations/688-pack-d-code-library.sql` — `va_code_library_sets`, `va_code_library_documents`
- `migrations/689-pack-d-scale-and-trust.sql` — `va_rebill_draft_invoices`, `va_agency_child_workspaces`, `va_trust_pages_config`

## Exact Mount Point (`src/app.js`)
```js
import { mountPackD } from './launch/mount-pack-d.js';

mountPackD(app, { getScope, getHealthState });
```

## CSS & Partials
- **CSS:** Link `/pack-d.css` in the shared ROS layout and public layout (design tokens only; zero raw hex values outside `:root`).
- **Partials:**
  - `views/partials/pack-d-landing.ejs` → public `/verticalagent` route (fallback: standalone render).
  - `views/partials/pack-d-work-log.ejs` → `views/ros/all-tools.ejs` (fallback: `/api/launch/work-log`).
  - `views/partials/pack-d-telephony-checklist.ejs` → `views/ros/calls.ejs` (fallback: `/api/launch/telephony-checklist`).
  - `views/partials/pack-d-trust.ejs` → public `/trust` route (fallback: standalone render).

## Feature Flags & Defaults (All Ship Dark)
- `TELEPHONY_LIVE_ENABLED=false`
- `REBILL_AUTO_CHARGE_ENABLED=false`
- `MCP_EXTERNAL_LIVE_ENABLED=false`
- `FLOW_AUTO_SEND_ENABLED=false`
- `WORKSHOP_PROD_WRITE_ENABLED=false`

## File Inventory vs Prompt (All 23 Items)
- Phase 0 (#1–#4): `src/launch/phase0-core.js` + migrations `680`–`682`
- Phase 1 (#5–#10): `src/launch/phase1-pilot.js` + migration `683` (extends Grand Finale onboarding engine without duplicating it)
- Phase 2 (#11–#20): `src/launch/phase2-college-workshop.js` + migrations `684`–`688` (7 register flow picks documented in `STARTER_FLOW_GALLERY`)
- Phase 3 (#21–#23): `src/launch/phase3-scale-trust.js` + migration `689`

## SKIPPED-BLOCKED / PARKED
- None inside Pack D scope. Live Stripe charges, Twilio account creation, trademark filings, and DNS cutover are excluded per Section 10.

## CHANGELOG Line
- `[Gemini] Pack D (Migrations 680-689): Ship Vertical Agent Launch Buildables — one true flat plan bundle (Free/$49/$149), AI cost safety harness, Ship-Dark telephony checklist, audited platform super-admin, contractor onboarding extension, append-only Work Log, job brief, roofing starter pack, blueprint landing, Business-in-a-Box drafts, Learn shelf + progression + sandbox exercises, workspace Zettle, scoped MCP server/client, gated Workshop sandbox + Discuss builder, 10 send-gated flows + business canvas, private Code Library, dark rebilling, agency child provisioning, and real-health Trust package.`
