# Pack E — Stack Steps 4–6 Wiring Guide (`Migrations 690–694`)
- Migrations: `690-pack-e-offline-sync-outbox.sql`.
- Mount in `src/app.js`: `import { mountPackE } from './stack/mount-pack-e.js'; mountPackE(app, { getScope });`
- **Single React Island Pilot Justification (Step 4):** Mounted ONLY on `#pe-board-island` (Classic Board filter & quick-stage bar — highest client-side interaction density). Record before/after bundle size, INP, and build time on integration; do NOT add a second island.
- **Step 5 Acceptance Gate:** Airplane-mode test harness included in `test/pack-e.pure.test.js` proving offline job create + photo add + status edit lands exactly once on reconnect (even on duplicate retry).
- CHANGELOG: `[Gemini] Pack E (Migration 690): Ship Stack Steps 4-6 — HTMX Classic partial endpoints, single React island board pilot spec, Capacitor/SQLite offline outbox with UUIDs/tombstones/conflict resolution/exactly-once airplane-mode harness, and Fastify-only hygiene audit.`
