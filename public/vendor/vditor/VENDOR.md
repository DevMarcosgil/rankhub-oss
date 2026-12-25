# Vendored: Vditor 4.0.1 (copied, NOT a dependency)

- **Source:** github.com/Vanessa219/vditor — npm tarball `vditor@4.0.1` (pinned version).
- **License:** MIT (LICENSE in this folder). The bundled markdown engine (Lute) is
  Mulan PSL v2; highlight.js/KaTeX/etc. ship upstream but were NOT copied.
- **Why copied, not installed:** per owner direction (Dec 15, 2026) third-party code is
  copied in after an audit — never added as a live dependency, never loaded from a CDN.
  The editor's default asset base (`https://unpkg.com/vditor@4.0.1`) is overridden in
  the integration (`cdn: '/static/vendor/vditor'`) so every asset resolves locally.

## What was copied (4.0 MB of the 24 MB dist)

- `dist/index.min.js`, `dist/index.css` — the editor core.
- `dist/js/lute/lute.min.js` — the markdown engine the core loads at runtime.
- `dist/js/icons/{ant,material}.js` — toolbar icon sets.
- `dist/js/i18n/{en_US,es_ES}.js` — UI languages used by this app.

NOT copied: KaTeX, MathJax, Mermaid, ECharts, Graphviz, abcjs, markmap, flowchart,
plantuml, smiles-drawer, wavedrom, highlight.js styles — the math/diagram/chart/code
renderers. The integration disables those features, so the files are never requested.

## Audit (Dec 15, 2026, on the exact files above)

- `eval(`: 0 occurrences in index.min.js and lute.min.js. `sendBeacon`: 0.
- External URLs present are content-embed endpoints only (video/diagram embeds a
  markdown author can paste) plus the default unpkg asset base, which the local
  `cdn` override replaces. No telemetry/analytics endpoints in the copied files.
- Files are byte-identical to the published 4.0.1 tarball; no local modifications.
  To update: re-download the pinned tarball, re-audit, replace, note it here.
