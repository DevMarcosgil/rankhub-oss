# Spanish (Español) — translation inventory

RankHub's Spanish support, added on branch `claude/i18n-spanish-2026-12-14`. This file is the honest
accounting of what is translated, what is not, and why. It does not claim full coverage where coverage
is partial.

## How it works (framework)

- **Catalogs** live in `src/i18n-es.js`, keyed by the exact English string; a missing Spanish entry falls
  back to the English text itself — never a raw key, never a blank.
  - `ES` — the original W1.7 catalog (CRM shell/nav/tabs, settings pages, the Language page). Always on.
  - `ES_BODIES` — daily-work page bodies (W1.7 Batch R2). Joins the catalog while `CRM_I18N_PAGE_BODIES=1`
    or `I18N_ES=1`.
  - `ES_APP` — the app-wide core-surface catalog added by this build (ROS + Classic + wizards + customer
    documents). Joins the catalog only while `I18N_ES=1`. On a conflict the older catalogs win — their
    wording is proven; `ES_APP` only fills gaps.
- **Resolution** (`src/i18n.js`): `translator(lang)` looks the string up in the effective catalog;
  `languageFor(user, workspace)` resolves the person's own language (`users.language`), then the
  workspace's (`workspaces.language`), then English. Both columns already existed (migration 353) —
  **no new migration in this build**.
- **The switcher** (`views/partials/language-switcher.ejs`): two small forms labeled **English / Español**
  that POST to the always-on `POST /settings/language/me` and return to the current page. Included in
  both shells: Classic (`views/layout.ejs` account nav), the app shell (`views/layout-app.ejs` header),
  and the ROS topbar (`views/partials/ros-page-head-snippet.ejs`, so every ROS native page carries it).
  The endpoint's `return_to` guard was widened from ROS-only paths to any same-origin relative path
  (absolute URLs, protocol-relative targets, backslashes and whitespace are still refused).
- **The flag**: `I18N_ES` (env-driven, `config.i18nEs`, default OFF, deliberately **not** in
  `scripts/deploy.py` FEATURES_ON/FEATURES_OPT_IN). Flag off: no switcher renders anywhere and the
  `ES_APP`/`ES_BODIES` catalogs stay dormant — a deploy cannot expose a half-translated UI. The
  preference plumbing (saving a language, the Language settings page) is always on, as before.
- **Crew strings**: `crewTranslator` (used by the ROS daily-work pages via `ct()`/`crewTr`) now also
  activates under `I18N_ES`, not only `CRM_I18N_PAGE_BODIES`.

## Covered in this build (with I18N_ES on)

- **ROS shell/nav**: topbar (incl. Automations tab, Classic toggle, business switcher), dock app names,
  unified tab bar labels and group labels, settings groups and links (`ros-settings-engine`).
- **ROS Today**: KPI labels, queue badges, CTA labels, quick actions, count phrases (`{n} invoices open`, …).
- **ROS Jobs**: stage names (Needs Bid → Necesita cotización, …), board search placeholder, empty states,
  job-card peek rows (Type/Address/Phone/Scheduled/Status/Move/Peek).
- **ROS Money**: tab labels, KPI labels, action rows, empty states, payment-method words.
- **ROS Customers**: filter labels (All Customers / Owes Money / Open Jobs), add-customer CTA.
- **ROS Schedule**: Day/Week/Needs a Date modes; morning-pulse words were already bilingual inline.
- **ROS Flows / Automations** (`page-flows.ejs`): fully wrapped — headings, status and trigger labels,
  run lines, counts, the external-sends-off notice, empty state.
- **Settings**: the ROS settings groups/links; the company profile & logo strings.
- **Setup wizard**: both the ROS wizard (`page-setup-wizard.ejs`) and the Classic wizard
  (`views/setup/wizard.ejs`, `wizard-step.ejs`) — step labels, shorts and unlocks, all step bodies,
  progress line, seat text. (Trade-kit names and plan-tier names are data and stay as authored.)
- **Email wizard** (`page-email-wizard.ejs`): all three steps, provider cards, DNS words
  (OK / needs a look / missing), the turn-on confirmation.
- **Classic shell**: topbar (search, notifications, help, account menu, Simple/Advanced, command
  palette), workspace switcher, view toggle, bottom nav, skip links, the app-shell header.
- **Classic Jobs board** (`views/tools/field-board.ejs`): the full chrome — filters, sort drawer,
  new-job and from-template forms, list/board views, column headers (stage names translate; status
  `<option>` values deliberately stay English because the option text is the submitted value),
  job cards, quick-look slideover.
- **Classic job page** (`views/tools/field-job.ejs`): header and identity block, all tab names,
  section navigation, the overview read/edit forms, location & QR panel, customer-portal panel,
  trash banner, and every tab section heading (Labels, Job Costing, A/P, A/R, Checklists, Time,
  Timeline, Team, …).
- **Customer documents**: the public document page (`views/public/document.ejs`) and the branded PDF
  (`src/crm/invoice-pdf.js`) resolve their labels through the catalog — document kind
  (Invoice → Factura, Estimate → Presupuesto, Credit memo → Nota de crédito), Billed to, Due Date,
  Balance due, section headings, line-item columns, totals, the pay-online box, and the page footer.
  Language source: the person's own language on the staff PDF export (`/crm/export/document.pdf`),
  the workspace's language on the public `/d/<token>` page and its PDF. A project's own chosen label
  words (`brand.labels`, W6.1) still win over the catalog, as designed.

## Deferred — not translated in this pass, with reasons

- **Classic job page, deep tab bodies**: the field-level labels and helper text inside the Bids,
  Job Costing, A/P, A/R, Estimates, Budget, Tasks, Schedule, Proposals, Photos, Thread, Inbox, Log and
  Timeline tab bodies (hundreds of strings in the lower half of `field-job.ejs`). Tab names, section
  headings and the overview are covered; the deep form tail is the largest remaining chunk and should
  be its own pass so each money-bearing form can be checked as it is wrapped.
- **Long-tail admin and toolkit pages**: SEO/CRM toolkit pages beyond the CRM shell strings already in
  `ES`, Books detail pages, reports, and the Flows node editor (`/flows`) internals. The Flows
  *summary* page is covered; the node editor's palette and node forms are a separate surface with
  their own string system.
- **Engine-built sentences**: ROS Today queue item titles/subtitles and similar strings composed in
  the engines from customer data (e.g. "Price and send the bid" fallbacks, missed-caller lines) are
  data, not static labels; translating them needs per-engine message catalogs, not template wraps.
- **Client-side JavaScript strings**: text set by `public/*.js` (e.g. the board's geolocation notes,
  "Copied" flashes, the checklist PDF titles rendered client-side) is outside the server-rendered
  catalog pattern this build follows.
- **Server-composed data labels**: workflow names, board sort/preset labels, list-column labels,
  lead-source and creation-source names, plan-tier names and trade-kit names come from workspace or
  plan data. Where a template renders them through `tr()`/`bt()` the built-in values translate;
  custom values a workspace typed stay as typed (typed data is never translated, by design).
- **Field estimate PDFs** (`src/field/estimate-brand.js` via `beginBrandedPdf`): the shared letterhead
  accepts a translated page footer, but the field estimate body labels are not wired to the catalog in
  this pass. CRM documents (above) are.
- **Outbound message content**: email/SMS template bodies and merge-field content are governed by the
  separate outbound-language setting (W1.7) and are not part of the interface catalog.
- **Known wording compromise**: the setup wizard's "Review" button resolves to the base catalog's
  `Reseña` (the catalog's established word for Review in the CRM reviews context). Changing it needs
  a distinct source string or a catalog split; noted rather than silently diverging.

## Completion pass (Dec 15, branch `claude/i18n-es-complete-2026-12-15`)

Owner-reported gaps (phone screenshots, Dec 15) plus a full audit of both shells. **9,217 new
`ES_APP` entries** were added to `src/i18n-es.js` in this pass; no migration, no flag change
(`I18N_ES` is already live in production, so a merge + deploy is all that going live takes).

Now covered (was deferred or missing above):

- **Classic Photos**: the Photos dashboard (stat cards, activity chart, per-job lists), photo feed,
  photos grid, photo AI and camera pages — KPI/chart labels are translated where they are built
  (`src/tools/field-photos.js`), because the shared KPI/chart partials render them raw.
- **Más menu**: menu labels now pass through the same labelMap-then-`tr()` composition as the rest
  of the shell (`views/partials/bottom-nav.ejs`), so the Jobs and Photos sections translate.
- **Jobs board**: KPI cards (Open jobs / Open value / Needs a price, built in `src/tools/field.js`,
  `field-jn109.js`, `field-home.js`), Board/List view tabs, bulk-action controls
  (`views/partials/roofr-2026-controls.ejs`), and the **stage-category pills** — the category labels
  are code constants (`STAGE_CATEGORY_LABELS` in `src/field/board-view.js`), not user data, so they
  resolve through the catalog like stage names do.
- **Classic/ROS escape bar** ("Viewing Classic mode / Switch back to ROS").
- **Flows node editor**: server chrome in `views/flows/index.ejs` plus the client-rendered strings in
  `public/rankhub-flows.js`, which now reads a server-built dictionary (`window.RH_FLOW_I18N`)
  rendered through the catalog; node names/types/status values stay data.
- **Classic job-tab bodies** (the deep form tail of `field-job.ejs`) and the board page.
- **Full Classic sweep**: every non-public Classic template was routed through `tr()`/`bt()` —
  partials, settings, CRM, facility (incl. the Beattyville hall pages), simple, library, account,
  billing, agency, SaaS, PM (property management), layouts, errors, OAuth and setup — and the
  strings for all of those surfaces are translated (585 of 847 non-public templates have full
  key parity; the rest are exactly the `views/tools/` remainder below).
- **ROS deep pages**: all `views/ros/*.ejs` routed and translated, including the job brief,
  insurance, proposal, invoice, sign, portal, review and photo-report pages.
- **Guard test** (`test/i18n-es-coverage.pure.test.js`): (1) key parity — every literal passed to
  `tr/bt/ct/crewTr/mnT/trL` in the audited set (all non-public templates except `views/tools/`)
  must have a Spanish entry, and the parity failure set is pinned to `views/tools/` so the
  remainder cannot spread silently; (2) the Dec 15 screenshot-surface contract; (3) a
  hardcoded-string scanner over the audited set that fails on any raw English UI prose not in
  `test/fixtures/i18n-es-hardcoded-allowlist.json`.

Still not translated, with reasons:

- **Classic deep tools pages (`views/tools/**`, 262 templates, 8,542 tr-literals)**: wired through
  `tr()` on this branch (so they fall back to English today and need **catalog entries only** to
  light up — no further template work), but their translations were not written in this pass; the
  volume is roughly another full pass. This is the one remaining interface remainder.
- **`views/public/**` (61 templates)**: the customer-facing storefront/documents system — a
  separate surface; the customer document page itself is covered by the shipped documents catalog
  (see above). Not routed in this pass.
- **Allowlisted residuals (239 findings)**: composition fragments split by scriptlets inside
  attribute values, machine tokens (`{{contact.name}}`, JSON examples, URL/email placeholders),
  and the estimate Sketch editor's labels (`views/partials/est-sketch.ejs`, a client-heavy editor
  surface) — recorded in the allowlist fixture so any NEW hardcoded string still fails the guard.
- **User data is never translated**: job/stage names a workspace typed, workflow names, contact
  data, status `<option>` text that is itself the submitted value.
- **Pre-existing gloss**: the bare key `Run` resolves to `Tramo` (the stair/fence sense) from the
  shipped catalog; verb uses ("Run" a check) inherit it. Untouched in this pass to avoid breaking
  the measurement sense; a source-string split is the proper fix.

## Residual pass (Dec 15, 2026 — branch `claude/i18n-es-residual-2026-12-15`, NOT deployed)

The signed-in verification walk on production (after the completion deploy) found a bounded set of
English leftovers. This pass closes them; the guard's screenshot-contract part 2 pins each one:

- **Jobs board**: the bulk "Move to stage" and "Blocks entering" selects now carry explicit
  `value=` attributes with translated display text (submitted values unchanged); board relative
  times ("14 h ago", "34 days in stage", "New to stage") route through the catalog via an optional
  translator on `agoText`/`timeInStage`/`cardChips` and the list-grid context.
- **Photos**: page headings/descriptions render through `tr()` in the phone header
  (`views/partials/m-head.ejs`); the two `src/ia.js` blurbs are catalogued; the tool footer
  translates the source name and joins Fetched/Cost labels to values with `&nbsp;` (the walk's
  "ObtenidoDec 15…" / "Costo$0.00" concatenations); dashboard status values and "never" translate;
  gallery stage group headings and filter selects translate display-only (values pinned).
- **ROS Capture**: the "Job Photo" fallback label is localized at the HTML page call site only;
  the `/api/ros/v2/capture` JSON keeps the English fallback.
- **/library**: destination names/taglines and category titles/taglines render through `tr()`.
- **Más menu**: the 20 leftover labels are catalogued.
- **Classic job page**: money card labels/sublabels translate at build time in `src/tools/field.js`;
  the "Job · <code>" heading translates its "Job" word in `field-work-head.ejs`; the Notes tab
  strings (including the client-side empty states, via an injected `RH_NOTES_I18N` dictionary in
  `public/notes.js`) and the Fotos "Other" group label translate. **Loan-status options**: every
  option in `jn-2026-panels.ejs` already carries an explicit stored `value=` (`draft`, `applied`,
  `approved`, `funded_progress`, `funded_final`, `declined`), so the display text is translated and
  the submitted/stored value cannot change.
- **CRM workflow editor + list** (`views/tools/crm-workflows.ejs`): fully wrapped and catalogued,
  including the 242 trigger/action catalogue labels and 17 categories (localized server-side in
  `builderFor` for the browser picker; keys/statuses stay canonical) and a targeted
  `RH_WF_I18N` dictionary for the builder's panel chrome in `public/workflow-builder.js`.
- **Guard**: `views/tools/crm-workflows.ejs`, `views/tools/field-dashboard.ejs` and
  `views/tools/field-photos.ejs` are promoted out of the no-parity remainder into the audited set
  (parity + hardcoded scanner); the remainder is now 259 templates.

Still open after this pass (unchanged scope): the rest of `views/tools/**` (259 templates) remains
wired-but-uncatalogued; the workflow builder's step-field labels (284), wait-mode/event/date-source
labels (16) and catalogue "what" descriptions render in English (the localization mechanism in
`builderFor` is in place, so a catalog-only follow-up closes them); the free-canvas inline script
strings and the `window.confirm` dialog strings in the workflow editor are not localized; the
workflow trigger narration line (`triggerLine`, flag-gated stats feature) is composed in English.

## Turning it on

Set `I18N_ES=1` in the app environment and restart. Nothing else changes: existing language
preferences (per-person and per-workspace) take effect on the wider catalog immediately, and anyone
can switch from the **English / Español** control in either shell.

## Tests

- `test/i18n-es-app.pure.test.js` — flag off: catalog dormant, resolution order unchanged.
- `test/i18n-es-app.flag.pure.test.js` — flag on: the core-surface contract (every string in the
  test's CORE list has a Spanish entry), contractor-vocabulary spot checks, placeholder survival,
  English fallback for unknown strings.
- `test/i18n-es-switcher.db.test.js` — flag on: switcher renders in both shells, switching persists
  `users.language` and returns to a Classic path, off-site `return_to` targets refused, board renders
  in Spanish after the switch.
- `test/i18n-es-switcher-off.db.test.js` — flag off: no switcher in either shell; the preference
  endpoint still persists.
