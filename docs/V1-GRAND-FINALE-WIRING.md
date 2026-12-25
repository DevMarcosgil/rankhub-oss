# RankHub v1.0 Grand Finale Pack — Wiring Guide

Migrations `646`–`649` (sit after `642`–`645` from Next-Wave 5-Pack and `639`–`641` from PR #772).

1. Import `{ mountV1GrandFinale } from './v1/mount-grand-finale.js'` in `src/server.js` / `src/app.js` and call `mountV1GrandFinale(app, { getScope })`.
2. Link `/v1-grand-finale.css` in `views/layout.ejs` and `views/layout-app.ejs`.
3. Mount the 4 partials (`owner-morning-brief.ejs` on Today/Home, `integrations-dark-hub.ejs` & `platform-domain-cutover.ejs` on Settings, `saas-onboarding-wizard.ejs` on Workspace Setup).
4. Run `node --test test/v1-grand-finale.pure.test.js`, `npm run map`, `npm run gates`, `npm run typecheck`, and `python scripts/deploy.py`.
