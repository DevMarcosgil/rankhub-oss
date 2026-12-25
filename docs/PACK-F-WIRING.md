# Pack F — Proposal Covers System Wiring Guide

## Migrations Used (`695`–`699`)
- `migrations/695-pack-f-proposal-settings-and-covers.sql`
- `migrations/696-pack-f-interior-catalog-15.sql`
- `migrations/697-pack-f-scope-checklists-and-photos.sql`
- `migrations/698-pack-f-proposals-esign-workflow.sql`
- `migrations/699-pack-f-work-orders-and-lowes-buy-list.sql`

## Exact Mount Point (`src/app.js`)
```js
import { mountPackF } from './proposals/mount-pack-f.js';

mountPackF(app, { getScope });
```

## CSS & Partials
- **CSS:** Link `/pack-f.css` in ROS & public proposal layouts (tokens only; zero hex outside `:root`).
- **Partials:** `views/partials/pack-f-interior-checklist.ejs` → `views/ros/jobs.ejs` (fallback: `/api/proposals/covers/catalog`).

## Feature Flags & Defaults (Ship Dark)
- `PROPOSAL_NUDGE_SEND_ENABLED=false`
- `PROPOSAL_LIVE_SEND_ENABLED=false`

## Blocking Owner Settings (Left Empty / Placeholder)
- Margin rate (`margin_rate_bps` = `NULL`), terms/warranty wording (`[NEEDS YOUR WORDING]`), catalog costs (`unit_cost_cents` = `NULL`), display mode (`NULL`).

## CHANGELOG Line
- `[Gemini] Pack F (Migrations 695-699): Ship Proposal Covers System — Cover 3 house style, 15-line interior catalog (NULL costs, tape-measured), both-sides auto-doubling scope checklist, 6-shot photo routine, 26-149 starter template, cost/(1-margin) pricing with editor-only incomplete flag, send-gated 48h nudge, zero-deposit GBB e-sign to auto work order + schedule hold + Lowe's pack-size buy list.`
