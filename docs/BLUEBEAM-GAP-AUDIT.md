# Bluebeam Revu parity — gap audit (RankHub Field)

Built 2026-10-31 by session marco-b4 from the Bluebeam Revu 21.11.0 static map
(`jarvis/projects/bluebeam-revu/FINDINGS.md`: 391 vendor feature ids, 40 MCP tools, Script Engine
commands, the Quantity Takeoff profile, the sample takeoff PDF's annotation keys) walked against
main `26f1231d` by grepping `src/field/`, `src/routes/`, `public/field-*.js`, `src/ia.js`.

Scope (Marcos 10/31): **all of Revu — every feature, function and the UI.** Build order is
takeoff first (family A), because Field estimating needs it, then B → I. Out of scope: 3D, CAD /
Office plugins, the Brewery printer driver, Bluebeam cloud AI.

Status: DONE = live on main · PARTIAL = live, named piece missing · MISSING = not built ·
SKIP = out of scope by decision. Clean-room: every row names the behaviour, never vendor code.
Vendor names appear only as references. A row is DONE only when the live page shows real data,
page loads spend $0, and a test covers it (`docs/project/PHASE-F-RUNBOOK.md`).

## Counts (94 capability rows A–I, plus 5 SKIP rows)
| DONE | PARTIAL | MISSING | SKIP (in A–I) |
|---|---|---|---|
| 4 | 32 | 57 | 1 |

Counted with `grep -E '^\| BB-[A-I][0-9]+ \|' docs/BLUEBEAM-GAP-AUDIT.md | grep -c '| MISSING |'` etc.
Lane 1 (plan takeoff, 2026-10-31): BB-A01 DONE; A02/A03/A10/A21 PARTIAL.
Phase F (measures REST + MCP, 2026-11-01): BB-H02/H04 PARTIAL.

## What RankHub Field has today (the baseline the rows are judged against)
- Measure editor on aerial tiles: facets, tagged edges (eave, rake, ridge, hip, valley,
  flashing), pitch from state LiDAR or by hand, "measure from the pin", live totals, waste
  table, two-page report PDF, CSV, materials estimate, proposal and material order from a
  measure (`src/field/measure.js`, `geometry.js`, `public/field-lines.js`, `field-labels.js`).
- "Own image" measures: upload an image, calibrate it, draw on it (`calibrate`,
  `createImageMeasure`, `public/field-measure-image.js`). Images only, not PDF pages.
- Imports: GAF QuickMeasure XML (`measure-import.js`). PDF writer is hand-rolled
  (`src/field/pdf.js`); there is **no PDF reader** in `package.json`.
- Documents: folders, upload, Drive mirror, templates, generated documents, signatures
  (`documents.js`, `files.js`, `doc-signing.js`); job thread with translation (`job-thread.js`);
  photos and checklists with PDF export.

## A. Takeoff and measurement (build first)
| ID | Capability (our words) | Status | Evidence / next work |
|---|---|---|---|
| BB-A01 | Open a plan **PDF** on a job and measure on its pages (not only an image or aerial tiles) | DONE | Open a job PDF as a plan (documents row "Measure this plan"), pages rasterised by a job: `src/field/plan.js`, `src/tools/field-plan.js`, `src/field/plan-pdf.js`, `migrations/335_field_plan_takeoff.sql`, `test/field.plan.*.test.js`. |
| BB-A02 | Page scale: calibrate by two points on the drawing or type "1 in = 20 ft"; per page range; stored with the document | PARTIAL | One scale per page on main. Feature branch `codex/bluebeam-completion-2026-11-27` adds sheet ranges with one atomic revision and server-side recalculation; phone-browser and data-path checks pass. Production verification pending. Stored on the page row: `src/field/plan.js`, `src/tools/field-plan.js`, `public/field-plan-state.js`, `public/field-plan-math.js`, `migrations/335_field_plan_takeoff.sql`, `test/field.plan.*.test.js`. |
| BB-A03 | Several scales on one sheet (viewports) and a per-viewport total | PARTIAL | Viewports read, one scale per page (`src/field/plan-pdf.js`, `src/field/plan.js`). |
| BB-A04 | Length measurement with caption, label, unit choice | PARTIAL | On the feature branch, individual lengths have display units and separate caption toggles for label, total, and segments; live acceptance pending. Main has length on plans (`src/field/plan.js`, `src/tools/field-plan.js`, `public/field-plan-state.js`, `test/field.plan.*.test.js`). Edges carry ft-in labels (`field-labels.js`); no free Length tool off the roof outline, no unit choice (ft only). |
| BB-A05 | Polylength (open polyline) with rise/drop | MISSING | Tested on feature branch: `public/field-plan-math.js`, `src/field/plan.js`, `test/field.plan.store.test.js`. Live verification pending. |
| BB-A06 | Perimeter (closed polyline, no area) | MISSING | Tested on feature branch with the closing edge, length-only totals, and CSV: `test/measure-plan-editor.pure.test.js`, `test/field.plan.store.test.js`. Live verification pending. |
| BB-A07 | Area polygon with cutouts (holes), segment labels on-segment, centroid marker | PARTIAL | Branch implementation subtracts drawn interior polygons from one area, labels the boundaries, and marks the net-area centroid. Server recalibration and CSV share the net quantity. Production acceptance pending. |
| BB-A08 | Volume = area × depth; wall area = length × depth; depth unit separate from length unit | MISSING | Branch editor, saved markup data, totals and CSV support separate depth units. Store and mobile browser fixtures cover recalibration and net volume. Live acceptance pending. |
| BB-A09 | Slope on Length and Area as pitch / degrees / grade, slope-adjusted area | PARTIAL | Main has pitch per roof facet. Branch adds pitch, degrees and grade for individual plan lengths and areas. Mobile reload, store recalibration and CSV covered; live acceptance pending. |
| BB-A10 | Count markup: click to drop markers, grouped, styles (check, square, circle, diamond, triangle), total per subject | PARTIAL | Branch offers five count styles per group. Store test covers grouped subject totals and phone Chromium checks each rendered style and persisted selection. Live acceptance pending. Main has one style (`src/field/plan.js`, `src/tools/field-plan.js`, `public/field-plan-state.js`, `test/field.plan.*.test.js`). |
| BB-A11 | Diameter, Radius (circle / sector), Angle measurements | MISSING | Branch implements four drawing tools. Store, CSV and phone browser fixtures cover fixed control points, scale and degree quantities. Live acceptance pending. |
| BB-A12 | Caption content flags per measurement (area, length, volume, depth, wall area, width, height, label, count…) | MISSING | Branch caption fields are specific to each measurement and persist on the markup. Editor and mobile canvas tests cover changing the caption while preserving quantities. Live acceptance pending. |
| BB-A13 | Dynamic fill / magic fill: click inside a closed region of the plan raster to make an Area | MISSING | Built on branch `claude/bluebeam-a13-magic-fill-2026-12-01` behind FIELD_PLAN_FILL (default off): flood fill on the page bitmap (`public/field-plan-fill.js`) traced to a polygon and dispatched as an ordinary Area markup, enclosed islands as cutouts (`public/field-plan-state.js`, `public/field-plan.js`, `test/field.plan.fill.pure.test.js`). Live acceptance pending. |
| BB-A14 | Spaces: named regions on a page; totals split by space | MISSING | Branch editor and store support named polygon boundaries, nested spaces, individual count markers, and totals outside spaces. Live acceptance pending. |
| BB-A15 | Layers: assign markups to layers, show / hide per layer | MISSING | Branch supports persistent markup assignments and per-tab layer visibility. Store and phone browser fixtures cover save and reload. Live acceptance pending. |
| BB-A16 | Legend markup: a table on the drawing summarising subjects and subtotals, live | MISSING | Branch editor places a sheet legend and updates its table during drawing. Browser fixture checks the painted subject table after editing and reloading. Live acceptance pending. |
| BB-A17 | Subject-based tool: subject + appearance + measurement settings saved as a reusable tool (tool chest) | MISSING | Branch supports private, device-local subject tools with appearance and measurement settings. A browser fixture reopens a saved count tool and persists a new markup. Live verification pending. |
| BB-A18 | Measurements panel: totals by subject for the current page / document with units | PARTIAL | The branch panel switches scope and units. Chromium checked metric totals across two saved sheets. Live verification pending. Totals by subject per sheet and per document in the plan editor (`public/field-plan-state.js` sheetTotals / planTotals, `src/field/plan.js`, `test/measure-plan-editor.pure.test.js`). Measurements list page exists (`measure-pages.js`) at the measure level, not per markup subject. |
| BB-A19 | Export the takeoff as CSV / XML of markups (one row per markup with all columns) | PARTIAL | Branch editor downloads full saved markup CSV and XML. Chromium verified two sheets, persisted quantities, CSV formula escaping and XML text. Release verification pending. Plan CSV rows, one per markup (`src/field/measure.js`, `test/field.plan.*.test.js`). `/field/measure/:id.csv` and `/field/measures.csv` are per measure, not per markup. |
| BB-A20 | Quantity link: subtotals pushed to a live sheet (Marcos: Google Sheets, never xlsx) | MISSING | Target (my default): one tab per job in the Roofing Books sheet via Tally's VPS custodian. Branch has saved subject subtotals. Tally’s current inbox schema and sheet map need a takeoff entry and per-job tab support in the Jarvis repository. |
| BB-A21 | Import a Bluebeam takeoff PDF: read standard `/Measure` scale + the private measurement keys into a RankHub measure | PARTIAL | Standard scale read from the PDF (`src/field/plan-pdf.js`, `test/field.plan.*.test.js`); private measurement keys and the markups are not imported. Fixture: the shipped sample PDF (534 measurements). Keys listed in FINDINGS §4. |
| BB-A22 | Export a PDF with standard measurement annotations that Revu opens with the right totals | MISSING | Extend `src/field/pdf.js` writer with annotation dictionaries (`/Polygon` + `/Measure`). |
| BB-A23 | Measurement snap: to content lines, grid, other markups | MISSING | Editor snaps line ends to existing nodes only (`snapEnd`). |
| BB-A24 | Aerial roof measure (RankHub's own lane: facets, edges, pitch, auto measure, GAF import) | DONE | `measure.js`, `roof-auto.js`, `measure-import.js`; bench 2 of 6 vs GAF (UNVERIFIED drafts by design). |
| BB-A25 | Geo-referenced plan PDFs: detect geo info, set control points / geo viewport, coordinates per markup | MISSING | Vendor ids `Measure.DetectGeoInfo`, `SetGeoControlPointsDialog`; PDF keys `BBGeo*`. Later; Field's parcels already carry lat/lng. |

## B. Markup editor
| ID | Capability | Status | Evidence / next work |
|---|---|---|---|
| BB-B01 | Text box, typewriter, note (sticky), callout with multi-leader | MISSING | |
| BB-B02 | Line, arrow, polyline, polygon, rectangle, ellipse, arc, cloud, cloud+ (cloud with callout) | PARTIAL | Lines/polygons exist only as roof geometry in the measure editor. |
| BB-B03 | Pen / highlighter freehand, eraser, lasso select | MISSING | |
| BB-B04 | Highlight / underline / strikethrough / squiggly on page text; redaction marks | MISSING | Needs text layer from BB-A01's reader. |
| BB-B05 | Appearance: colour, fill, opacity, line width, line styles (solid, dashes, cloudy), line endings, fonts, hatch patterns | MISSING | |
| BB-B06 | Image markup (file, camera, scanner), snapshot of a region as a markup | PARTIAL | Photos attach to jobs; not as page markups. |
| BB-B07 | Group / ungroup, bring forward / send back, lock, format painter, align and distribute | MISSING | |
| BB-B08 | Dimension markup (two-point length with extension lines) | MISSING | |
| BB-B09 | Hyperlink and file-attachment markups | MISSING | |
| BB-B10 | Markup undo history with a text per transaction | PARTIAL | Measure revisions exist (`revision`); no per-action undo stack. |
| BB-B11 | Tool chest: saved tools, recent tools, tool sets shared per workspace | MISSING | (same as BB-A17, broader) |
| BB-B12 | Copy / paste / paste-in-place / multiply markups across pages | MISSING | `copyMeasure` copies a whole measure only. |

## C. Markups List
| ID | Capability | Status | Evidence / next work |
|---|---|---|---|
| BB-C01 | List of every markup with columns: subject, label, layer, space, page, status, colour, author, dates, comments, length, area, volume, wall area, depth, width, height, slope, rise/drop, count, units | MISSING | |
| BB-C02 | Sort, filter (by any column), search within comments, column chooser, column order saved per profile | MISSING | |
| BB-C03 | Custom columns: number, text, choice list, date, checkmark, formula (with references to other columns) | MISSING | |
| BB-C04 | Status / state models: review states per markup with history (who, when), custom state models | PARTIAL | Measure has status (`draft`, `final`); no per-markup states or history. |
| BB-C05 | Summary export: CSV, XML, PDF summary (table with thumbnails) | PARTIAL | CSV per measure only. |
| BB-C06 | Import / export markups between documents (markup exchange file) | MISSING | |
| BB-C07 | Capture (images attached to a markup) shown in the list and the summary | MISSING | |
| BB-C08 | Markup thumbnails (PNG) | MISSING | |

## D. Document (pages, structure)
| ID | Capability | Status | Evidence / next work |
|---|---|---|---|
| BB-D01 | Insert blank / insert from file, extract, replace, delete, reverse, rotate, crop pages | MISSING | |
| BB-D02 | Page labels (styles, prefixes, ranges) and thumbnails panel | MISSING | |
| BB-D03 | Bookmarks tree (create, nest, colour, actions) and auto bookmarks from page labels | MISSING | |
| BB-D04 | Places (named destinations) and hyperlinks (URI / go-to page) added by rect or by text match | MISSING | |
| BB-D05 | Flatten / unflatten markups into page content | MISSING | |
| BB-D06 | Reduce file size, repair, properties (author, title, custom), security (password, permissions) | PARTIAL | Documents carry access settings (`setAccess`); no PDF-level security. |
| BB-D07 | Combine files, split, batch link (auto-hyperlink sheet names across a set) | MISSING | |
| BB-D08 | Sets: a virtual binder of many PDFs with sheet-name ordering and revision stacking | MISSING | Job documents folders exist (`listFolders`), no revision stacking. |
| BB-D09 | Document folders, upload, rename, move, archive, Drive mirror, templates, generated documents | DONE | `documents.js`, `files.js`; Drive mirror via `enqueueMirror`. |
| BB-D10 | Header and footer, page numbering, watermark stamping across pages | MISSING | |
| BB-D11 | Deskew, colour processing (analyse used colours, recolour content) | MISSING | |
| BB-D12 | Print: page range, batch print many documents, print markups on / off | PARTIAL | `@media print` CSS only (`public/app.css`, `skin-field.css`); no page-range or batch print. |
| BB-D13 | Email a document or a page range as attachment from the job | PARTIAL | Proposals and reports mail attachments (`proposals.js`, `reports.js`); not any document / page range. |
| BB-D14 | Export a document to Word / Excel / PowerPoint / HTML / RTF / text / PDF-A / images (whole, page region), markups as images | PARTIAL | Report builder exports (`report-builder.js`); no conversion of an arbitrary PDF. 26 vendor ids. |
| BB-D15 | New blank PDF, PDF package (portfolio), create PDF from files / images, layered PDF | PARTIAL | `plans.js` builds plan PDFs (grep hit only, not verified live); no blank / package / layered. |

## E. Search, redaction, compare, text
| ID | Capability | Status | Evidence / next work |
|---|---|---|---|
| BB-E01 | Text search in page content (case, whole word, wildcards / regex, page range) with hit rectangles | MISSING | |
| BB-E02 | Visual search (find similar symbols on drawings) and count them | MISSING | |
| BB-E03 | Search results → highlight / underline / count markups in one step; search and replace text inside markups | MISSING | |
| BB-E04 | Redaction: mark areas, apply (remove content), by search | MISSING | |
| BB-E05 | Compare documents (cloud the differences) and overlay pages (colour per revision) | MISSING | |
| BB-E06 | Extract page text as JSON (page label + text) | MISSING | |
| BB-E07 | OCR of scanned pages (searchable text layer) | MISSING | Tesseract is on the VPS (`/c/Program Files/Tesseract-OCR` locally); run server-side only. |
| BB-E08 | Spell check in markups | MISSING | |
| BB-E09 | Translate markup text (auto-detect, from / to language) | PARTIAL | Job thread translates messages (`job-thread.js`); not markups. |

## F. Stamps, snapshots, forms
| ID | Capability | Status | Evidence / next work |
|---|---|---|---|
| BB-F01 | Stamps: library of PDF stamps, place with origin / offset / rotation / scale / opacity / blend, dynamic date-time, batch stamp a page range | MISSING | |
| BB-F02 | Custom stamp with form fields and a dialog on placement (text, radio, combobox) | MISSING | |
| BB-F03 | Digital signature markup; sign and lock | PARTIAL | `doc-signing.js` signs documents (request, sign, PNG); not as a PDF signature field. |
| BB-F04 | Forms: create fields (text, check, radio, list, signature), fill, import / export form data, calculations | PARTIAL | `forms` page exists in `ia.js` (web forms), not PDF forms. |
| BB-F05 | Snapshot a page region to clipboard / as markup; copy page to snapshot | MISSING | |

## G. Collaboration (Studio-style)
| ID | Capability | Status | Evidence / next work |
|---|---|---|---|
| BB-G01 | Sessions: several people mark up the same document live, each markup owned by its author, chat / record of actions | PARTIAL | Job thread (`job-thread.js`, `chat.js`) is per job, not per document page; no live co-editing. |
| BB-G02 | Projects: document library with check-out / check-in, versions, permissions, folders | PARTIAL | Documents + Drive mirror; no check-out, no versions. |
| BB-G03 | Session reports and per-markup status by reviewer | MISSING | |
| BB-G04 | Open a document by link (share link) in the web viewer, read-only or review role | PARTIAL | `field-share.js` shares pages; no document viewer role. |
| BB-G05 | Offline work with later sync | PARTIAL | Photo / offline replay queue (`/field/offline/replay`); not for markups. |

## H. Script / API / MCP (every family reachable by code)
| ID | Capability | Status | Evidence / next work |
|---|---|---|---|
| BB-H01 | REST: list / read / create / update / delete markups on a document page; shapes and properties as JSON | MISSING | `docs/API.md` has no field document or measure endpoint. |
| BB-H02 | REST: measures list / read / create / import / export (PDF, CSV, Bluebeam-compatible PDF) | PARTIAL | `src/api/field-measures.js`: `GET /api/v1/field/measures`, `/{id}`, `/{id}/export.csv`, `/{id}/export.pdf`, `POST /api/v1/field/jobs/{id}/measures` (draw, manual or plan takeoff from a document), documented in `docs/API.md` and the openapi paths. Missing: the Bluebeam-compatible PDF export (markups written back into the PDF) is not built; no update or delete route. |
| BB-H03 | REST: pages (count, info, scale, labels), bookmarks, places, links, custom columns, state models, search, text, stamp, open | MISSING | Mirrors the vendor's 40-tool surface in our names. |
| BB-H04 | MCP: the same as named tools with `confirm=true` on writes (`field_markups`, `field_markup_add`, `field_measures`, `field_measure`, `field_measure_import`, `field_document_pages`, `field_document_search`, …), descriptions per the `tool-design` skill | PARTIAL | `src/api/mcp-tools.js` `PLAN_TOOLS`: `field_measures`, `field_plan`, `field_plan_open`, `field_plan_scale`, `field_plan_save` (writes need `confirm=true`), documented in `docs/MCP.md`. Missing: markup-level tools (one markup add / update / delete) and document pages / search tools. |
| BB-H05 | Batch scripts: a command list run over many documents (combine, flatten, stamp, export) on the VPS job runner | MISSING | `src/jobs/*` job starters exist; add a document batch job type. |
| BB-H06 | Transaction text on every write (shows in the document's history) | MISSING | |
| BB-H07 | Document JavaScript (form calculations) | SKIP | Not wanted: RankHub forms calculate server-side. |

## I. UI shell
| ID | Capability | Status | Evidence / next work |
|---|---|---|---|
| BB-I01 | Viewer with tabs per document, left / right / bottom panels (thumbnails, bookmarks, tool chest, properties, markups list, measurements, spaces, layers, search, sets, signatures, forms) | MISSING | The measure editor is one page (`field-measure.js`); no document shell. |
| BB-I02 | Profiles: saved panel layouts and toolbars per workflow (takeoff, review, field issues, simple) | MISSING | |
| BB-I03 | MultiView: split the view up to 16 ways, side by side, synced pan and zoom | MISSING | |
| BB-I04 | Keyboard shortcuts for every tool, editable | PARTIAL | Edge palette keys 1–9 and Delete in the measure editor only. |
| BB-I05 | Zoom / fit page / fit width / rotate view / full screen / presentation / dimmer / rulers / grid | PARTIAL | Map zoom only. |
| BB-I06 | Properties panel for the selected markup (appearance + measurement fields) | PARTIAL | Facet / edge properties in the editor; not generic. |
| BB-I07 | Dark / light skin, phone width | DONE | `skin-field.css`, phone-width review done 10/17. |
| BB-I08 | Welcome / getting-started workflows with sample files | PARTIAL | `get-started`, `launchpad` pages exist; no sample takeoff document. |

## Not built, by decision (SKIP)
| ID | Capability | Why |
|---|---|---|
| BB-S01 | 3D PDF viewing, IFC / model tree | Out of scope (Marcos 10/31). |
| BB-S02 | CAD / Office / SolidWorks plugins, "create PDF" from Office | Out of scope. |
| BB-S03 | PDF printer driver | Out of scope. |
| BB-S04 | Cloud AI space-boundary and viewport detection (paid vendor cloud) | Out of scope; RankHub's LiDAR auto-measure is the equivalent for roofs. |
| BB-S05 | Vendor tool sets, stamps, sample PDFs shipped as content | Licensed content; we author our own. |
| BB-H07 | Document JavaScript | See H. |

## Build order (one lane each, worktree + PR + VPS tests + announced deploy)
1. A01–A02 + the PDF reader decision (plan PDF on a job, page scale) — unlocks everything else.
2. A04–A12 measurement types on a page (Length, Polylength, Perimeter, Area + cutouts, Volume / depth, Count, Angle, Diameter / Radius, captions).
3. A14–A18 spaces, layers, legend, tool chest, measurements panel.
4. A19–A22 exports, sheet link, Bluebeam PDF import / export (fixtures: sample PDF + Phase C exports).
5. C01–C08 Markups List with custom columns and state models.
6. B01–B12 markup editor tools.
7. H01–H06 API + MCP for everything above (docs/API.md, docs/MCP.md, openapi.js, tests).
8. D (incl. D12–D15 print / email / export / new PDF), E (incl. E09), F, G, I families in that order; A25 geo last.

## Vendor feature-id coverage (added 10/31 after the rea-lab scan)
`docs/BLUEBEAM-FEATURE-MAP.tsv` maps every one of the 391 feature ids found in the main
assembly (`Document.*`, `Markup.*`, `Measure.*`, `View.*`, `Tab.*`, `Toggle.*`, `Align.*`,
`Edit.*`, `Form.*`, `Help.*`, `File.*`, `Signature.*`, `Search.*`, `Export.*`, `Window.*`,
`Zoom.*`, `Studio.*`, `Batch.*`) to one row above; 0 ids are unmapped. Rows with the most ids:
I05 view / zoom 31, B07 align / group / order 27, D14 export formats 26, I01 shell 21, D01 pages
16, G02 projects / DMS 16, F04 forms 15, D09 documents 14, B02 drawing tools 13, I03 MultiView
12, I08 help 12, B12 edit 11, F03 signatures 11. Rows with no vendor id (A01, A03, A09, A12,
A17, A19–A22, B05, C03, C08, E02, E03, F02, G04, G05, H01–H04, H06, I02, I04, I07) come from
the MCP tool list, the profile XML and the PDF keys instead. Regenerate the map with the
mapper script kept in the jarvis project (`projects/bluebeam-revu/`), never by hand.

Sources: `jarvis/projects/bluebeam-revu/FINDINGS.md` (sections 2–7), `PLAN.md` (phases A–F),
`D:\My Drive\Claude\bluebeam-revu\raw-revu-mcp-tools-list-21.11.0.json` (vendor text, private).
