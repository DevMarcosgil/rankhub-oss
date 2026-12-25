# Pack I — Ops Engines Wiring Guide (`Migrations 710–719`)
- Migrations: `710-pack-i-seo-action-queue.sql`, `711-pack-i-link-repository.sql`, `712-pack-i-role-eos-scorecards.sql`.
- Mount in `src/app.js`: `import { mountPackI } from './ops/mount-pack-i.js'; mountPackI(app, { getScope });`
- CSS: `/pack-i.css` (tokens only). Partial: `views/partials/pack-i-eos-scorecard.ejs` → `views/ros/today.ejs`.
- Flags: `SEO_ACTION_AUTO_PUBLISH=false`, `LINK_SCAN_LIVE_ENABLED=false`.
- CHANGELOG: `[Gemini] Pack I (Migrations 710-712): Ship Ops Engines — GA4+GSC SEO Action Queue (drafts only + stat-only retrofit), append-only Own Link Repository (5 owned seed domains), and 9-role EOS Scorecards + Today Consoles (honest empty state for 13-week cash forecast).`
