# Pack G — Facility Pack Generalization Wiring Guide (`Migrations 700–704`)
- Migrations: `700-pack-g-facility-pages-and-portfolios.sql`.
- Mount in `src/app.js`: `import { mountPackG } from './facility/mount-pack-g.js'; mountPackG(app, { getScope });`
- CSS: `/pack-g.css` (Draft C blue-white tokens only, zero organizational logos).
- CHANGELOG: `[Gemini] Pack G (Migration 700): Generalize Facility Pack to any building/workspace — subdomain + path fallback, Elder/Volunteer two-key enforcement, multi-building portfolio rollup, and code-enforced card-only volunteer escalation to Needs Bid.`
