# Vendored browser libraries (contracts §3: copied from the npm dist folders, pinned here, no CDN at runtime)

Copied 2026-10-04 by the Roofr 2 (measure) plan with `npm pack <name>@<version>` and `cp` from the tarball's `package/dist/`.
Re-vendor by repeating those two commands with a new version and updating this table in the same commit.

| Package | Version | Licence | Files here | Source path in the tarball |
|---|---|---|---|---|
| maplibre-gl@6.12.0 | 6.12.0 | BSD-3-Clause | `maplibre-gl.mjs`, `maplibre-gl-shared.mjs`, `maplibre-gl-worker.mjs`, `maplibre-gl.css` | `package/dist/` (6.x is ESM only: the main module imports `./maplibre-gl-shared.mjs` and loads `./maplibre-gl-worker.mjs` relative to its own URL, so all three stay side by side) |
| terra-draw@1.36.0 | 1.36.0 | MIT | `terra-draw.module.js` | `package/dist/terra-draw.module.js` |
| terra-draw-maplibre-gl-adapter@1.4.1 | 1.4.1 | MIT | `terra-draw-maplibre-gl-adapter.module.js` | `package/dist/terra-draw-maplibre-gl-adapter.module.js` (imports the bare specifier `terra-draw`; the page's import map resolves it) |
| sortablejs@1.15.7 | 1.15.7 | MIT | `Sortable.min.js` | `package/Sortable.min.js` (OSS track 2026-10-05; UMD, sets `window.Sortable`) |
| signature_pad@5.1.4 | 5.1.4 | MIT | `signature_pad.umd.min.js` | `package/dist/signature_pad.umd.min.js` (OSS track; UMD, sets `window.SignaturePad`) |
| fullcalendar@6.1.21 | 6.1.21 | MIT | `fullcalendar.global.min.js` | `package/index.global.min.js` (OSS track; the STANDARD bundle only: core, daygrid, timegrid, list, multimonth, interaction; sets `window.FullCalendar`. No scheduler / premium / headless-grid package is ever vendored) |

Loaded by `views/tools/field-measure.ejs` through an import map:
`maplibre-gl → /static/vendor/maplibre-gl.mjs`, `terra-draw → /static/vendor/terra-draw.module.js`, `terra-draw-maplibre-gl-adapter → /static/vendor/terra-draw-maplibre-gl-adapter.module.js`.

OSS track (2026-10-05) loaders, plain `<script src>` tags (no import map needed):
`Sortable.min.js` → views/tools/field-board.ejs and field-job.ejs (Checklists tab); `fullcalendar.global.min.js` → views/tools/field-dispatch.ejs;
`signature_pad.umd.min.js` → views/public/_signpad.ejs (proposals, change orders) and views/public/sign.ejs (document signing, Sign as me).
Licences and notices: THIRD_PARTY_NOTICES.md at the repo root. The OSS-track files are byte-identical to the npm
release (sha256 recorded there and checked by test/oss.vendor.test.js); `.gitattributes` keeps this folder `-text`.
