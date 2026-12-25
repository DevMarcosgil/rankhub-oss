# RankHub MCP server

RankHub speaks the Model Context Protocol, so Claude Code (or any MCP client) can use every RankHub feature without a browser.

- **Remote (recommended):** `https://ops.example.com/mcp`, Streamable HTTP, stateless, JSON responses (no SSE: the host's LiteSpeed buffers streams). Built on the official `@modelcontextprotocol/sdk`.
- **Local stdio:** `bin/rankhub-mcp.js`, the same tool set, proxying to the REST API.

Both use an API key from **Settings > API keys** (see `docs/API.md` for scoping, rate limits and gates; MCP and REST share the key's per-minute limit).

## Setup in Claude Code

Remote:

```bash
claude mcp add --transport http rankhub https://ops.example.com/mcp --header "Authorization: Bearer <your rh_ key>"
```

Local stdio (needs this repo and `npm install`):

```bash
claude mcp add rankhub -e RANKHUB_API_KEY=<your rh_ key> -e RANKHUB_URL=https://ops.example.com -- node /path/to/rankhub/bin/rankhub-mcp.js
```

Then `/mcp` in Claude Code lists `rankhub` and its tools.

## Tools

| Tool | Maps to | Notes |
|---|---|---|
| `whoami` | `GET /api/v1/me` | key user, workspace, limits |
| `list_projects` | `GET /api/v1/projects` | ids for every other tool |
| `list_tools` | `GET /api/v1/tools` | every registry tool (453 in the live catalog on 2026-12-25, 430 named MCP wrappers; counted from `src/ia.js` at load): key, inputs, cost class; `toolkit` filter: seo, ai, traffic, local, content, ads, harness, pr, social, reports, apps, crm, field, pm, concierge, office, books, assets, realty, sites, netlife, grow |
| `run_tool` | `POST /api/v1/tools/{key}` | any tool by key, e.g. `{"tool": "seo/organic-rankings", "args": {"domain": "x.com"}}` |

Media library (`CRM_MEDIA_LIBRARY=1`): `run_tool` with `crm/media-library` uploads (`action: "upload"`, `filename`, `content_base64`) with a key that has the write scope. Making or turning off a share link (`action: "share"` or `"revoke-share"`) is refused for an API key; use a signed-in owner or admin. See `docs/API.md`.
| `domain_overview` | `seo/domain-overview` | |
| `keyword_research` | `seo/keyword-magic-tool` (`mode: "overview"` = `seo/keyword-overview`) | |
| `site_audit` | `seo/site-audit` | `run: true, action: "start"` queues a crawl (free) |
| `position_tracking` | `seo/position-tracking` | `run: true, action: "check"` is a paid rank check |
| `backlinks` | `seo/backlinks` | |
| `gbp_audit` | `local/gbp-audit` | owner only |
| `map_rank` | `local/map-rank` | grid runs are paid |
| `ai_visibility` | `ai/visibility` | |
| `run_report` | `/api/v1/reports...` | list, read the latest snapshot, or render live with `run: true` |
| `job_status` | `/api/v1/jobs...` | one job or the latest |
| `start_job` | `POST /api/v1/jobs` | paid starters need `run` + `confirm` |
| `list_actions`, `run_action` | `/api/v1/actions...` | every form button; publish needs `confirm`, spend needs `run` + `confirm` |
| `list_reports` | `GET /api/v1/catalog` | discovery: reports per catalog/toolkit with status and cost estimate |
| `get_report_schema` | `GET /api/v1/catalog/{report}/schema` | params, output, cost |
| `execute_report` | `POST /api/v1/catalog/{report}/execute` | `{report, params, dry_run?, max_cost_usd?, run?}`; `dry_run: true` quotes without spending |
| `organic_research`, `backlinks_research`, `competitors_research`, `paid_search_research`, `shopping_research`, `traffic_overview`, `audience_research` | `GET /api/v1/catalog?catalog=semrush&toolkit=<name>` | Semrush discovery tool names: list that toolkit's Semrush-named reports |
| `contacts_get-contact`, `contacts_get-contacts`, `contacts_create-contact`, `contacts_update-contact`, `contacts_upsert-contact`, `contacts_add-tags`, `contacts_remove-tags`, `contacts_get-notes`, `contacts_create-note`, `contacts_get-all-tasks`, `contacts_create-task`, `contacts_update-task` | `/api/v1/ghl/contacts...` | HighLevel MCP names over the native CRM; writes need the `write` scope |
| `opportunities_search-opportunity`, `opportunities_get-pipelines`, `opportunities_get-opportunity`, `opportunities_create-opportunity`, `opportunities_update-opportunity` | `/api/v1/ghl/opportunities...` | |
| `calendars_get-calendar-events`, `conversations_search-conversation`, `conversations_get-messages`, `locations_get-location`, `locations_get-custom-fields`, `list_locations` | `/api/v1/ghl/...` | read only |
| `conversations_send-a-new-message` | `POST /api/v1/ghl/conversations/messages` | always `send_disabled`: GoHighLevel keeps sending |
| `phone_countries` | `GET /api/v1/phone/countries` | allowed calling countries of a project (read) |
| `phone_report` | `GET /api/v1/phone/report` | calls by source, with the W9.2 keyword, deals and GBP lines when their flags are on (read) |
| `phone_pool_changes` | `GET /api/v1/phone/pool-changes` | pool change log, newest first (read) |
| `phone_messaging` | `GET /api/v1/phone/messaging` | texts report (read): analytics, restriction history, quality level and daily limit, each part only while its flag is on; listed only with `CRM_PHONE_MCP_READ` and one of `CRM_SMS_ANALYTICS`, `CRM_SMS_RESTRICTION_LOG`, `CRM_SMS_QUALITY`, `CRM_SMS_RAMP` |
| `phone_call_hours` | `GET /api/v1/phone/call-hours` | working hours for inbound calls per number (read); listed only with `CRM_PHONE_MCP_READ` and `CRM_CALL_HOURS` |
| (phone writes) | not an MCP tool | changing countries, numbers or routes needs an owner or admin session; API keys are refused by design, so use the Phone page |
| (flags) | | `phone_countries`, `phone_report` and `phone_pool_changes` appear in tools/list only when `CRM_PHONE_COUNTRY_GUARD`, `CRM_CALL_REPORT_V2` and `CRM_PHONE_POOL_LOG` are on |
| `usage`, `connectors` | `/api/v1/usage`, `/api/v1/connectors` | |

### Business apps (r14-ops)

Each is one `POST /api/v1/tools/{key}`: the page's own handler and JSON, with its role gates, the money.view scrub and the workspace's app entitlements. Every tool takes `project` / `project_domain` (default: the first project); reads also take `max_rows` and free-form `params`.

| Tool | Maps to | Notes |
|---|---|---|
| `books_home` | `books/home` | Books dashboard |
| `books_report` | `books/{report}` | `report`: reports, profit-loss, profit-loss-compare, profit-loss-by-class, profit-loss-by-location, profit-loss-by-job, balance-sheet, cash-flow, ar-aging, ap-aging, sales-by-customer, expenses-by-vendor, expenses-by-account, trial-balance, general-ledger, journal-report, reconcile (Books vs Jobs), alerts, receivables, payables, accounts, journal. Fields: `from`/`to` (period reports, default Jan 1 to today), `as_of` (balance sheet, trial balance, agings), `basis` cash/accrual (default the book setting; agings are accrual only), `compare` prior_period/prior_year, `account_id` (general ledger), `kind` (journal), `check` (alerts), `state`/`job`/`party` (receivables, payables) |
| `field_jobs` | `field/board` | job board; `search`, `status`, `type`, `sales_rep`, `crew`, `from`, `to`, `preset`, `workflow` |
| `field_job` | `field/job` | one job by `job` id (money lines, photos, checklists, proposals, Job Log); `tab` |
| `field_job_profit` | `field/profit` | per-job profit and margin; `search`, `status`, `archived`, `sort`, `dir` |
| `field_ar`, `field_ap` | `field/receivables`, `field/payables` | open items with aging; `state`, `job`, `party`, `from`, `to` |
| `field_work_orders` | `field/work-orders` | `wo`, `mine` |
| `field_calendar` | `field/calendar` | `month` (YYYY-MM), `view` |
| `field_proposals` | `field/proposals` | `job`, `status` |
| `field_timesheets` | `field/timesheets` | `week`, `worker`, `job` |
| `field_measure` | `field/measure` | one job's roof measures; `job`, `measure` (id for the facets, edges, totals and report URLs). Rules match the Roofr DIY editor (2026-10-31): `azimuth_deg` = downslope bearing (a drawn facet falls toward its longest tagged eave, with no eave across its longest flashing, transition, parapet or curb edge, else away from its ridge, else its longest side (#324); LiDAR keeps its fitted one); eaves and ridges are plan length, rakes, valleys and hips sloped; a valley or hip shared by two facets uses the larger facet factor; facet ids are UUID v4 |
| `field_estimates` | `field/estimates` | insurance-class estimates of a project with RCV, ACV, net claim; `job`, `status` (draft, locked); jobs.view, amounts money.view |
| `field_estimate` | `field/estimate` | one estimate by `id`: estimate + layout (the totals page), areas with quantities, lines with money, minimum charge adjustments, totals, `recap` (area, category, coverage, action, trade), summary, audit, vocabulary; `xml=true` adds the export text in the Cotality Estimate import vocabulary; also `recaps` (all five views with `percentage`), `measures` (the job's measures for a roof area) and each area's `strip` of quantities. The estimate page's forms call the same actions as the write tools below, so a person and an agent share one code path |
| `crm_dashboard` | `crm/dashboard` | `d` (named dashboard), `range`, `from`, `to`, `pipeline`, `quser`, `qsource`, `qmine`, `preview` |
| `crm_dashboards` | `crm/dashboards` | the dashboards you may open with your access (none, view, edit, full) and export right; `d` adds that one's access by role |
| `crm_membership_settings` | `crm/memberships` | member portal settings (`tab=settings`): portal name, accent, link life, welcome email and, with `CRM_MEMBERS_PORTAL_W84` on, the portal areas, browser icon link and page language; read-only |
| `crm_membership_reports` | `crm/memberships` | memberships reports (`tab=reports`): course, lesson, assessment and member progress and the course dashboard in `extra.reports`; with `CRM_MEMBERSHIP_REPORTS_REVENUE` on, offer and course revenue tables join `extra.reports.tables` and `extra.reports.dashboard.revenue`; read-only |
| `crm_course_import` | `crm/memberships` | import one course from JSON (`json`: title, description, categories with lessons; flag `CRM_MEMBERSHIP_COURSE_IMPORT`); needs `confirm=true`, which writes it (source `api`); preview on the page first; admin only |
| `crm_community_analytics` | `crm/memberships` | community analytics (`tab=communities`, flag `CRM_COMMUNITY_ANALYTICS`): totals, members not active in the window (`days` 7, 30 or 90), engagement per post, busiest hours in `extra.analytics`; `group` for one community; read-only |
| `crm_community_import` | `crm/memberships` | Skool CSV import into a community (`members_csv`, `posts_csv`; flag `CRM_COMMUNITY_IMPORT`); needs `confirm=true`, which applies it; preview on the page first; no notices are sent |
| `crm_leads` | `crm/opportunities` | Leads and quotes |
| `crm_payments` | `crm/payments` | invoices, estimates, payments (`tab`); on `tab=invoices`: `invs`, `invq`, `invsort`, `invpage` |
| `crm_contracts` | `crm/contracts` | contract templates and contracts (`tab`: contracts, templates, library, settings); `contract` opens one with its signing links (last six characters only) and files; `edit` opens a template |
| `crm_deal` | `crm/opportunities` | one deal by `opportunity`: fields, owner, notes, tasks, stages, members, extra contacts (`dealContacts`), files (`dealFiles`), win percent |
| `crm_companies` | `crm/companies` | companies with owner, tags and field values; filters, sort, saved lists, `export=csv` |
| `crm_forecast` | `crm/opportunities` (`tab=forecast`) | forecast summary, timeline by `period`, risk and data checks; needs money.view |
| `crm_pipelines` | `crm/opportunities` (`tab=pipelines`) | stages with color and win percent, pipeline look, switches, your access level |
| `crm_deals_export` | `crm/opportunities` (`export=csv`) | the deals of one pipeline as CSV in `extra.exportCsv` |
| `crm_contacts` | `crm/contacts` | one page of the list: `sort`, `size`, `page`, `search`, `regex`, `tag`, `contact_type`, `owner`, `list`, `deal`, `adv`, `tab`, `compare`, `contact`; creating tags, merging and duplicate rules are owner/admin in the app only, so no MCP write tool |
| `crm_tags` | `crm/custom-fields` | tags with count, color, category, description; `category` narrows |
| `crm_tasks` | `crm/tasks` | |
| `crm_reviews` | `crm/reputation` | |
| `crm_lead_sources` | `crm/attribution` | Where leads come from |
| `crm_appointment_report` | `crm/appointment-report` | `from`, `to`, `calendar`, `user`, `basis` |
| `pm_properties` | `field/properties` | needs properties.view |
| `pm_units` | `field/units` | `property_id`, `status` |
| `pm_maintenance` | `field/maintenance` | `status` (default open), `priority`, `property_id` |
| `concierge_moves`, `concierge_requests` | `concierge/moves`, `concierge/requests` | |

Writes press the page's button (`run: true` + `action`) and are refused before any REST call unless `confirm: true`. There is no `/api/v1/actions` route for these buttons (they are tool-page POSTs, which the actions list leaves out), so the tool route is the path. The page's permission checks run unchanged.

| Tool | Maps to (button) | Notes |
|---|---|---|
| `books_record_deposit` | `books/deposit` (`record-deposit`) | money; `deposit_date`, `bank_account_id`, `items[]` (keys like `payment:12` from `run_tool books/deposit`), `override_reason`; books.edit |
| `books_journal_entry` | `books/journal-new` (`post-entry`) | money; `entry_date`, `memo`, `lines[]` of `{account_id, debit, credit, basis, memo}` (up to 10); books.edit |
| `books_mark_ar_paid` | `books/receivables` (`mark-ar-paid`, or `mark-ar-unpaid` with `unpaid: true`) | money; `id`, `paid`, `paid_at`; money.edit |
| `field_job_move` | `field/job` (`move`) | `job_id`, `status`, `expected_status` (the current status, `""` for none; else 409); jobs.edit |
| `field_job_create` | `field/board` (`create`) | `contact_id` or `customer_name` (+ phone, email), `type`, `status`, `price`, `address`, `description`, `lat` + `lng` or `pin` ("lat, lng", HC-06), ...; jobs.edit |
| `field_proposal` | `field/proposal` | one proposal (`id`); an option not ready carries what is priced so far and what still needs a price or quantity |
| `field_change_orders` | `field/change-orders` | every change order; `status`, `q`; read only |
| `field_orders` | `field/orders` | material orders; `os`, `oq`, `osort` |
| `field_catalog` | `field/catalog` | items; `type`, `active`, `search`, `sort`, `supplier`; `cost_cents` null = no purchase price yet; estimate parts null and `unit_price_text` "no price yet" when empty; `prices[]` for other actions and grades |
| `field_catalog_price_save` | `field/catalog` (`price-save`, or `price-remove` with `remove: true` and `confirm_text` REMOVE) | `catalog_id`, `revision`; dollars for the four parts; empty stays empty; does not change the purchase cost |
| `field_templates` | `field/templates` | templates; `template` opens one |
| `field_roof_parts_load` | `field/catalog` (`load-parts`) | generic parts and brand products, costs empty; never changes an existing item |
| `field_proposal_parts` | `field/proposal` (`set-parts`) | `id`, `revision`, `option`, `pick` (full list of ticked catalog ids) |
| `field_proposal_part_price` | `field/proposal` (`price-part`) | `id`, `revision`, `catalog_id`, `cost`; writes the catalog cost; 409 if already priced |
| `field_proposal_part_qty` | `field/proposal` (`qty-part`) | `id`, `revision`, `option`, `catalog_id`, `qty` |
| `field_order_start` | `field/order` (`start-order`) | `proposal`, `option`; a draft only, nothing goes to a supplier |
| `field_measure_create` | `field/measure` (`create`) | `job_id`, `source` (draw, default; manual); an empty draft at revision 1; jobs.edit |
| `field_measure_save` | `field/measure` (`save`) | `measure_id`, `revision` (the one you read; stale = 409), `facets[]` of `{id, ring [[lng, lat], ...], pitch, pitch_source, pitch_locked?, structure?}`, `edges[]` of `{id, type}` (`id` = the edge key the read returns, `type` eave, rake, ridge, hip, valley, step, wall, transition, parapet, curb, none). Any facet `id` string is accepted; the server keeps a UUID v4 and mints one otherwise. Every area, length, azimuth and total is recomputed server-side; jobs.edit |
| `field_measure_finalize` | `field/measure` (`finalize`) | `measure_id`, `revision`; read-only afterwards, report PDF renders; jobs.edit |
| `crm_deal_save` | `crm/opportunities` (`save-deal`) | `opportunity_id`, then only what changes: `title`, `amount` (dollars), `close_date` (`none` clears), `contact_id`, `owner` (user id or `none`), `probability` (win percent, `none` = the stage's), `stage_id` + `expected_stage_id` (same move as the board), `status`, `lost_reason_id` |
| `crm_deal_note_add` | `crm/opportunities` (`add-deal-note`) | `opportunity_id`, `body`, `is_private` |
| `crm_call_log` | `crm/contacts` (`log-call`) | `contact_id`, `disposition_id`, `direction`, `duration_minutes`, `note`, `called_at`, `opportunity_id`, `idempotency_key` (required). Off unless `CRM_CALL_LOG_TOOL=1`. |
| `crm_deal_task_add` | `crm/opportunities` (`add-deal-task`) | `opportunity_id`, `title`, `due_date`, `owner`; also on the Tasks page |
| `crm_task_comment_add` | `crm/tasks` (`add-comment`) | `task_id`, `body` |
| `crm_task_bulk` | `crm/tasks` (`bulk-tasks`) | `ids`, `op` (complete, reopen, assign, delete), `assignee_ids` |
| `crm_deal_follower_add` | `crm/opportunities` (`add-follower`) | `opportunity_id`, `user_id` |
| `crm_deals_bulk` | `crm/opportunities` (`bulk-deals`) | `ids`, `op` (owner, pipeline, field, unarchive, move, status, archive), `owner`, `stage_id`, `field_key`, `field_value` |
| `crm_company_save` | `crm/companies` (`save-company-meta`) | `company_id`, `owner_id` (user id or `none`), `tags` |
| `crm_company_list_save` | `crm/companies` (`save-company-list`) | `name`, `list_id`, `share` (private, view, edit), `filters`, `sort`, `dir`, `columns` |
| `crm_company_import` | `crm/companies` (`company-import-preview`, `company-import-apply`) | `csv`, `mode`, `update_empty`; then `apply=true` with `batch_id` |
| `crm_contact_import` | `crm/contacts` (`import-preview`, `import-apply`) | `csv`, `kind` (contacts, deals), `source` (csv, hubspot, keap, mailchimp, salesforce), `mapping`, `mode`, `update_empty`, `verify_emails` (off, flag, reject), `auto_company`, `filename`; then `apply=true` with `batch_id` |
| `crm_deal_import` | `crm/contacts` (`import-preview` with `kind=deals`, `import-apply`) | `csv`, `source`, `mapping`, `mode`, `update_empty`; then `apply=true` with `batch_id`. Needs edit on the pipeline |
| `crm_import_history` (read) | `crm/contacts` (`tab=imports`) | `errors_batch` adds that import's error list as CSV |
| `crm_custom_fields` (read) | `crm/custom-fields` | `tab`; returns fields with `show_rules`, `show_mode`, `folder_name`, and `folders` |
| `crm_company_panel` (read) | `crm/companies` (`company=<id>`) | `company_id`, the list filters; returns `extra.panel` |
| `crm_record_panel` (read) | `crm/objects` (`type`, `record`) | `type`, `record_id`; returns `extra.panel` |
| `crm_labels` (read) | `crm/custom-fields` (`tab=labels`) | none |
| `crm_panel_link` | `crm/companies` or `crm/objects` (`link-conversations`, `link-appointments`) | `company_id` or `record_id` + `type`, `what`, `ids`, `unlink` |
| `crm_panel_conversation_start` | `crm/companies` or `crm/objects` (`start-conversation`) | `company_id` or `record_id` + `type`, `contact_id`, `channel` |
| `crm_panel_book` | `crm/companies` or `crm/objects` (`book-for`) | `company_id` or `record_id` + `type`, `calendar_id`, `contact_id`, `date` + `time` or `start_at` |
| `crm_panel_note_add` | `crm/companies` or `crm/objects` (`add-panel-note`) | `company_id` or `record_id` + `type`, `body` |
| `crm_records` (read) | `crm/objects` (`type`) | `type`, `sort` (`name`, `created`, `updated`, `links`, `cf:<field key>`), `dir`, `list` (a saved list id), `search`, `archived`, `created_from`, `created_to`, `field_key` + `field_op` (eq, neq, contains, empty, not_empty, gt, lt) + `field_value`, `page`; returns `extra.records`, `total`, `columns`, `lists`, `defs`, `fields` |
| `crm_record_import` | `crm/objects` (`import-preview`, `import-apply`) | `type`, `csv`, `mode`, `dedupe` (`name` or a unique field key), `update_empty`, `filename`; then `apply=true` with `batch_id`. The error list is the same download as the other imports (`crm_import_history`, `errors_batch`) |
| `crm_record_list_save` | `crm/objects` (`save-record-list`) | `type`, `name`, `list_id`, `share` (private, view, edit), `search`, `archived`, `created_from`, `created_to`, `field_key` + `field_op` + `field_value`, `sort`, `dir`, `columns` |
| `crm_association_save` | `crm/objects` (`save-assoc`) | `type`, `def_id`, `target_kind`, `label`, `reverse_label`, `relationship` (one_to_one, one_to_many, many_to_one, many_to_many), `limit`, `max_per_record`, `max_per_target`. Owner or admin; a plain API key is refused |
| `crm_record_link` | `crm/objects` (`add-link`) | `record_id`, `target_kind`, `target_id`, `label` (the relationship; its limits are checked) |
| `crm_record_note_share` | `crm/objects` (`share-note`) | `note_id`, `record_id`: show a contact or deal note on a linked record |
| `crm_field_file_add` | `crm/contacts`, `crm/companies`, `crm/opportunities` or `crm/objects` (`upload-field-file`) | `object` (contact, company, opportunity, record), `type` (for a record), `field_id`, `record_id`, `filename` + `content_base64`, or `data_url` for a signature |
| `crm_field_file_remove` | the same (`remove-field-file`) | `object`, `type`, `field_id`, `record_id` |
| `crm_form_from_template` | `crm/forms` (`create-from-template`) | `template` (roof-health-quiz, repair-or-replace-quiz, customer-satisfaction-survey, lead-qualifier-survey, roof-style-personality-quiz, storm-damage-qualifier-quiz, roof-urgency-calculator-quiz), `stage_id`, `title` |
| `crm_forms` | `crm/forms` (read) | `tab`, `edit`, `form`. Each form with fields, skip and disqualify rules, settings, opens_at, closes_at; `edit` also lists the contact fields that can become questions |
| `crm_form_settings` | `crm/forms` (`save-settings`) | `form_id`, then only what changes: theme, primary, button_style, image_url, image_layout, progress_bar, css, css_mobile, opens_at, closes_at, message_before, message_after, one_per_slide, save_progress, sticky_contact, capture_timezone, and for a quiz result_mode, categories, result_map |
| `crm_form_bulk_settings` | `crm/forms` (`bulk-settings`) | `form_ids` (or "all"), `exclude_ids`, `patch`. A form that cannot take the change is reported under `skipped` |
| `crm_qr_app_save` | `crm/qr-codes` (`save-qr`, kind app) | `name`, `ios_url` (App Store), `android_url` (Google Play), `target_url` (every other device, optional). Needs one store address. Counted scans |
| `crm_redirects` | `crm/url-redirects` (read) | none. `extra.rows`: each redirect with id, source_path, target_url, status_code, last check |
| `crm_form_clone` | `crm/forms` (`clone-question`, `clone-step`) | `form_id`, `key` or `step` |
| `crm_form_prefill_link` | `crm/forms` (`prefill-link`) | `form_id`, `contact_id`, `days`. A signed link that fills that contact's name, email and phone; never sent by the tool |
| `crm_form_analytics` | `crm/forms` (read, tab=analytics) | `form`, `days`. Views, starts, submissions, completion, time to complete, per-step drop-off, consent audit and mail drafts |
| `crm_form_submissions_export` | `crm/forms` (read, tab=submissions, export=csv) | `form`, `contact`, `type`, `from`, `to`. `extra.exportCsv` |
| `crm_form_notifications` | `crm/forms` (`save-settings`) | `form_id`, `notify_emails`, `autoreply_on`, `autoreply_subject`, `autoreply_body`. Drafts only |
| `crm_form_add_consent` | `crm/forms` (`add-consent`) | `form_ids`, `text`. Owner or admin |
| `crm_brand_voice_build` | `crm/brand-boards` (`build-voice`) | `sample_text` or `sample_url`, `replace`. Plain counting, no AI. Owner or admin |
| `crm_object_template_apply` | `crm/objects` (`apply-template`) | `template` (properties, vehicles, warranties, equipment). Owner or admin; refused when a key is taken |
| `crm_conversations` | `crm/conversations` (read) | `filter` (unread, all, recent, starred, mine, closed, deleted), `channel`, `assigned`, `tag`, `search`, `direction` (in, out), `follower`, `mention`, `sort`, `conds`, `match`, `c` (open a thread) |
| `crm_conversation_bulk` | `crm/conversations` (`bulk`) | `ids`, `op` (read, unread, assign, close, reopen, follow, unfollow, delete, restore), `assigned_to` |
| `crm_conversation_draft` | `crm/conversations` (`draft`) | `conversation_id`, `body`, `subject`, `cc`, `bcc`, `attachment_ids`, `snippet_id`. A draft only; nothing is sent |
| `crm_message_upload_start` | `crm/conversations` (`upload-start`) | `channel`, `filename`, `size`, `mime`: answers a signed `upload_url` to PUT the bytes to |
| `crm_message_upload_complete` | `crm/conversations` (`upload-complete`) | `upload_id` |
| `crm_conversation_inbound` | `crm/conversations` (`append-inbound`) | `channel`, `body`, `subject`, `contact_id` or `email` or `phone`. Records only |
| `crm_snippet_save` | `crm/conversations` (`save-template`) | `template_id`, `revision`, `name`, `channel`, `subject`, `body`, `folder_id`, `shared` |
| `crm_snippet_folder_save` | `crm/conversations` (`save-folder`) | `folder_id`, `name`. Owner or admin |
| `crm_team_chat` | `crm/conversations` (read, `tab=team`) | `chat` (open one chat) |
| `crm_team_chat_send` | `crm/conversations` (`chat-send`) | `chat_id`, `body` |
| `crm_chat_widget_save` | `crm/conversations` (`save-widget`) | widget fields plus office hours, offline message, intro, thanks, launcher links, `form_fields`, `sound`, `ga4`. Owner or admin |
| `crm_chat_flagged_release` | `crm/conversations` (`release-flagged` or `dismiss-flagged`) | `ids` or `reason`, `dismiss`. Owner or admin |
| `email_campaigns` | `crm/campaigns` (read) | `tab` (templates), `preview`, `category`. Email campaigns and templates |
| `crm_email_templates` | `crm/campaigns` (`tab=templates`) | `template`, `category`. Read an email template and its blocks |
| `crm_snippets` | `crm/conversations` (`tab=snippets`) | `folder`, `snippet_search`. Read text and email snippets |
| `email_campaign_stats` | `crm/email-stats` (read) | `campaign`, `tab` (overview, links, contacts, tagging), `metric`, `page`. A login limited to its own contacts sees only those |
| `email_sender_settings` | `crm/email-trust` (read) | `tab` (blocked, sender, types, topics, webhooks) |
| `email_system_emails` | `crm/email-system` (read) | `tab` (system, blocks) |
| `email_reputation` | `crm/email-reputation` (read) | `tab` (status, checks, postmaster) |
| `email_campaign_save` | `crm/campaigns` (`save-campaign`) | `name`, `subject`, `blocks` or `template_id`, `campaign_id`, `list_id`. A draft only |
| `email_campaign_snapshot` | `crm/campaigns` (`snapshot`) | `campaign_id`. Prepares drafts; nothing is sent |
| `email_campaign_schedule` | `crm/campaigns` (`schedule-campaign`) | `campaign_id`, `mode` (now, schedule, smart), `scheduled_at`. Every send gate still applies |
| `email_campaign_tag` | `crm/email-stats` (`tag-from-stats`) | `campaign_id`, `metric`, `tag`. Only contacts the user may see |
| `email_campaign_autotag` | `crm/email-stats` (`save-tagging`) | `campaign_id`, `open_tag`, `click_tag`. Owner or admin |
| `email_blocked_domain_add` | `crm/email-trust` (`add-blocked`) | `domain`, `reason`. Owner or admin |
| `email_blocked_domain_remove` | `crm/email-trust` (`remove-blocked`) | `domain`. Owner or admin |
| `email_sender_verify` | `crm/email-trust` (`request-verification`) | `address`. One link email to that address only. Owner or admin |
| `email_topic_save` | `crm/email-trust` (`save-topic`) | `topic_id`, `name`, `description`. Owner or admin |
| `email_system_email_save` | `crm/email-system` (`save-system-email`) | `key`, `subject`, `body`. The link or code token stays and the security sentence is always last. Owner or admin |
| `crm_activity_rule_save` | `crm/objects` (`save-activity-rule`) | `kind` (task, note, appointment), `target` (company or a record type key). Owner or admin |
| `crm_auto_company_save` | `crm/contacts` (`save-auto-company`) | `on`, `exclude`. Owner or admin; a plain API key is refused |
| `crm_field_rules_save` | `crm/custom-fields` (`save-field-rules`) | `field_id`, `rules` (`[{field, value}]`), `mode` (and, or). Owner or admin; a plain API key is refused |
| `crm_field_folder_save` | `crm/custom-fields` (`save-folder`) | `object_type`, `folder_id`, `name`, `rules`, `mode`. Owner or admin; a plain API key is refused |
| `crm_field_folder_delete` | `crm/custom-fields` (`delete-folder`) | `folder_id`. Owner or admin; a plain API key is refused |
| `crm_fields_bulk` | `crm/custom-fields` (`bulk-fields`) | `ids`, `op` (archive, restore, move), `folder_id`. Owner or admin; a plain API key is refused |
| `crm_labels_save` | `crm/custom-fields` (`save-labels`) | `contacts_singular`, `contacts_plural`, `companies_*`, `opportunities_*`. Owner or admin; a plain API key is refused |
| `social_library` | `social/planner` (tab `library`, read) | none. Hashtag groups and post templates of the project. Needs `SOCIAL_LIBRARY_ENABLED=1` and `CRM_SOCIAL_LIBRARY_API=1` |
| `social_post_search` | `social/planner` (tab `calendar`, read) | `q`. Text search of the project's posts, newest first. Same flags as `social_library` |
| `social_hashtag_save` | `social/planner` (`hashtag-save`) | `group_id` (edit), `name`, `tags`. Stores words only; nothing is posted. Same flags as `social_library` |
| `social_hashtag_delete` | `social/planner` (`hashtag-delete`) | `group_id`. Deletes the group only. Same flags as `social_library` |
| `social_template_save` | `social/planner` (`template-save`) | `template_id` (edit), `template_name`, `text`, `title`, `link`, `channels`. A template never schedules a post. Same flags as `social_library` |
| `social_template_delete` | `social/planner` (`template-delete`) | `template_id`. Deletes the template only. Same flags as `social_library` |
| `social_failed_copy` | `social/planner` (`failed-copy`) | `post_id` (a post with status failed). Creates a NEW draft on the same network with no time; the failed post is not changed or retried. Needs `CRM_SOCIAL_FAILED_COPY=1` |
| `crm_affiliates` | `crm/affiliates` (read) | `tab` (dashboard, campaigns, affiliates, commissions, import, settings), `affiliate` (profile), `status`, `days`. Read-only. Listed and answered only when `CRM_AFFILIATE_W85_ENABLED=1`. No affiliate write is an MCP tool: writes are owner or admin only, and an API key is never admin |
| `crm_contract_template_save` | `crm/contracts` (`save-template`) | `name`, `body`, `category`, `sign_modes` (draw, type, draw,type), `expiry_days`, `template_id`; owner or admin |
| `crm_contract_create` | `crm/contracts` (`create-contract`) | `template_id`, `contact_id`, `opportunity_id`, `title`; nothing is sent |
| `crm_contract_send` | `crm/contracts` (`send-contract`) | `contract_id`, `channel` (email, sms, link). Email and text go through the Outbound email and texting gates; `link` returns the signing link once in `result.link` |
| `crm_deal_contact_add` | `crm/opportunities` (`add-deal-contact`) | `opportunity_id`, `contact_id`, `role` |
| `crm_deal_file_add` | `crm/opportunities` (`add-deal-file`) | `opportunity_id`, `filename`, `content_base64` |
| `crm_deal_task_complete` | `crm/opportunities` (`complete-deal-task`) | `opportunity_id`, `task_id`, `completed` (false reopens) |
| `pm_maintenance_request` | `field/maintenance` (`add-request`) | `unit_id`, `description`, `category`, `priority`, `availability`, `entry_ok`, `pets`, `contact_id`; properties.edit |
| `field_estimate_create` | `field/estimates` (`create`) | `job_id`, `name`, `kind` structure (default), emergency, contents; `layout` (the totals page object, see docs/API.md Estimates); money.edit |
| `field_estimate_update` | `field/estimate` (`rename`) | `id`, `revision`, `name`, `kind`; money.edit |
| `field_estimate_layout` | `field/estimate` (`layout`) | `id`, `revision`, `layout` (whole object); every total recomputed; money.edit |
| `field_estimate_area_save` | `field/estimate` (`area-save`) | `id`, `revision`, `area` {id?, kind room, roof, exterior, general, name, parent_id?, measure_id? (roof: a measure of the same job), geometry}; room geometry L x W x H + openings (door, window, opening, missing_wall); quantities recomputed; money.edit |
| `field_estimate_area_delete` | `field/estimate` (`area-delete`) | `id`, `revision`, `area_id`; its lines stay without an area; money.edit |
| `field_estimate_area_quantities_from` | `field/estimate` (`area-quantities-from`) | `id`, `revision`, `area_id`, `quantities_from` measure or sketch; the roof area's numbers come from its linked measure or from the last roof sketch save (409 until one exists); the rest of the area stays; money.edit |
| `field_estimate_sketch_save` | `field/estimate` (`sketch-save`) | `id`, `revision`, `kind` floor, roof or exterior, `plan_id` when the estimate has more than one plan of that kind, `data` {markups [{id, type area, vertices_pt in feet, appearance {closed, seg_tags, attrs}}], units, grid_ft}; `data.props` holds the plan's defaults (`name`, `ceiling_ft`, `base_in`, `casing_in`, `door_h_ft`, `int_wall_in`, `ext_wall_in`, `locks`); a room may carry `base_in` and `wall_base` {wall: inches}; an opening row may also carry `casing_in`, `from_floor_ft`, `type`, `material`, `shape`, `hinge` a or b, `swing` in or out; every room or roof face becomes an area (attrs.area_id links one, the id comes back in the shape), quantities recomputed from the polygon; roof faces take `pitch` (0-18), edge tags in `seg_tags`, `slope_dir`, `tag_locked` (edges set by hand) and holes (`kind` hole, `parent` = face id); omitting `annotations` keeps marks already stored on that plan; money.edit |
| `field_estimate_gla_save` | `field/estimate` (`gla-save`) | `id`, `rooms` {area_id: true or false, counts as living}, `plans` {plan_id: true or false, below grade}; left-out rooms and plans use the default from their names; optional `exterior_wall_in` in inches (0.5–24; omit to preserve, 0 clears); report `GET /field/estimate/<id>/gla.pdf`; money.edit |
| `field_estimate_area_photos` | `field/estimate` (`area-photos`) | `id`, `area_id`, `photo_ids` (this job's photos, packet order; empty clears the room); the photo packet is `GET /field/estimate/<id>/packet.pdf`; money.edit |
| `field_estimate_sketch_delete` | `field/estimate` (`sketch-delete`) | `id`, `revision`, `kind` floor, roof or exterior, `plan_id` when there is more than one; the plan goes, its areas stay; money.edit |
| `field_estimate_annotations_save` | `field/estimate` (`annotations-save`) | `id`, `revision`, `kind` floor or roof, `plan_id` when the estimate has more than one plan of that kind, `annotations` the whole list (text, callout, line, arrow, rect, ellipse, pen, highlighter, photo). An empty list clears the marks. Marks are not quantities: areas and totals stay. A photo is `doc_id` of an image already filed on the job. money.edit |
| `field_estimate_plan_add` | `field/estimate` (`plan-add`) | `id`, `revision`, `kind` floor or roof, optional `name` (blank becomes Floor plan or Roof plan, then Floor plan 2); money.edit |
| `field_estimate_plan_rename` | `field/estimate` (`plan-rename`) | `id`, `plan_id`, `name`; does not move the estimate revision; money.edit |
| `field_estimate_plan_delete` | `field/estimate` (`plan-delete`) | `id`, `revision`, `kind`, `plan_id`; the plan goes, its areas stay; money.edit |
| `field_estimate_shapes` | `field/estimate` (`saved_shapes=1`) | optional `kind` floor or roof; the project's named shapes, ordered by name |
| `field_estimate_shape_save` | `field/estimate` (`shape-save`) | `name`, `kind` floor or roof, `data` the drawing (same markups as a plan); stored for every job in the project; area links are dropped; money.edit |
| `field_estimate_shape_delete` | `field/estimate` (`shape-delete`) | `shape_id`; money.edit |
| `field_estimate_roof_corner` | `field/estimate` (`roof-corner`) | `id`, `revision`, `face_id`, `seg`; `at=middle` or `x`,`y` in feet; adds a corner on that edge; optional `plan_id` when there is more than one roof plan; money.edit |
| `field_estimate_roof_hole` | `field/estimate` (`roof-hole`) | `hole_kind` skylight, opening or triangle; `width_ft`, `depth_ft`, centre `x`,`y`; the plan area comes off the face; optional `plan_id` when there is more than one roof plan; money.edit |
| `field_estimate_roof_dormer` | `field/estimate` (`roof-dormer`) | gable dormer: `width_ft` across the ridge, `depth_ft` along it, `pitch`, centre `x`,`y`; a rectangular hole plus a gable; optional `plan_id` when there is more than one roof plan; money.edit |
| `field_estimate_roof_unequal` | `field/estimate` (`roof-unequal`) | gable with two rafter runs: `length_ft`, `run_a_ft`, `run_b_ft`, `pitch`; the ridge sits at run A; optional `plan_id` when there is more than one roof plan; money.edit |
| `field_estimate_roof_properties` | `field/estimate` (`roof-properties`) | plan `name`, default `pitch`, `soffit_width_ft`, `fascia_height_ft`; soffit = (eaves + rakes) × width, fascia = eaves + rakes when the height is above 0; optional `plan_id` when there is more than one roof plan; money.edit |
| `field_estimate_roof_transform` | `field/estimate` (`roof-transform`) | `how` mirror, flip or rotate; `degrees` for rotate; the face takes its holes and dormer; optional `plan_id` when there is more than one roof plan; money.edit |
| `field_estimate_roof_from_measure` | `field/estimate` (`roof-from-measure`) | `measure_id` on the same job; facet rings become faces in local feet; `replace: true` when the plan already has faces (the first call is 409); optional `plan_id` when there is more than one roof plan; money.edit
| `field_estimate_exterior_from_plans` | `field/estimate` (`exterior-from-plans`) | `id`, `revision`; `floor_plan_id`, `roof_plan_id` and `plan_id` when that kind has more than one plan; builds elevations from the saved floor plan at each room's stored ceiling height; `roof_wall_height_ft` draws roof edges tagged wall; `replace: true` when the plan already has walls (the first call is 409). A wall that is still there, in the same order and with the same name, keeps its area. The delete of missing walls is limited to that exterior plan. money.edit |
| `field_estimate_stair_save` | `field/estimate` (`stair-save`) | `id`, `revision`, `stair_type` stairway, landing_return or landing_second; optional `plan_id` (the floor plan; the first one when omitted); `shape_id` to change one (omit to add); typed `risers`, `rise_ft`, `run_ft`, `overhang_ft`, `ceiling_type`, `base_in`; `floor_surface_sf` (Stair floor area) and `floor_perimeter_ft` (Stair edge length) are typed only and are never calculated; the word `blank` clears a field; money.edit |
| `field_estimate_items_save` | `field/estimate` (`item-save`) | `id`, `revision`, `items[]` (up to 200; each: description, action, unit, quantity_source or typed quantity, waste_pct, optional roof_waste and roof_waste_apply, four unit_*_cents components, apply_op, apply_tax[4], credit, provisional, coverage_key, depreciation, min_charge_group, note, ...); money.edit |
| `field_estimate_roof_waste` | `field/estimate` (`roof-waste`) | `id`, `revision`, `item_id`, `roof_waste` {use, valley_type, eave_starter, rake_starter, rows[{key valley or eave_starter or rake_starter, length, coefficient, amount}], waste_pct}, `apply` true copies a typed waste_pct into the line Waste % box. An empty percent is not copied and is not stored as 0. No coefficient is calculated. money.edit |
| `field_estimate_item_delete` | `field/estimate` (`item-delete`) | `id`, `revision`, `item_id`; money.edit |
| `field_estimate_lines_bulk` | `field/estimate` (`lines-bulk`) | `id`, `revision`, `line_id[]`, `patch` (coverage, overhead and profit, tax, provisional, depreciation, unit prices). A locked part is skipped. money.edit |
| `field_estimate_lines_import` | `field/estimate` (`lines-import`) | `id`, `revision`, `from_id` (another estimate on the same job), optional `area_id`, optional `item_ids`. A measured quantity is stored as typed when the destination area differs. money.edit |
| `field_estimate_lines_replace` | `field/estimate` (`lines-replace`) | `id`, `revision`, `criteria`, `patch` (unit prices or depreciation). A locked part is skipped. money.edit |
| `field_estimate_lock` | `field/estimate` (`lock`, or `unlock` with `unlock: true`) | `id`, `revision`; locked = read-only (writes 409). Unlock is refused while a revision of this estimate still exists. money.edit |
| `field_estimate_delete` | `field/estimate` (`delete`) | money; `id`; soft delete. Refused while a revision of this estimate still exists, and while the estimate is locked. money.edit |
| `field_claim` | `field/claim` | `job`; `tab` loss, policy, assignments, milestones, timeline, forms, documents; `q` and `kind` filter the timeline; `doc_q` filters the documents list; jobs.view; amounts need money.view; photos and files need documents.view; an API key needs jobs.view and money.view; without money.view, claim notes also mask amounts typed without $ |
| `field_claim_policy_save` | `field/claim` (`save-policy`) | `job_id`, `revision`, `policy_effective_on`, `policy_expires_on`; jobs.edit |
| `field_claim_coverage_save` | `field/claim` (`save-coverage`) | `job_id`, `coverage_key` A, B, C or D, `name`, `limit` and `deductible` in dollars; money.edit |
| `field_claim_coverage_delete` | `field/claim` (`delete-coverage`) | `job_id`, `coverage_id`; `confirm_delete` true or nothing is removed; money.edit |
| `field_claim_assignment_save` | `field/claim` (`save-assignment`) | `job_id`, `originator`, `firm`, `sent_on`, `received_on`, `status`; `assignment_id` to change one; jobs.edit |
| `field_claim_assignment_delete` | `field/claim` (`delete-assignment`) | `job_id`, `assignment_id`; `confirm_delete` true or nothing is removed; jobs.edit |
| `field_claim_milestone_save` | `field/claim` (`save-milestone`) | `job_id`, `name`, `happened_on`, `note`; `milestone_id` to change one; jobs.edit |
| `field_claim_milestone_delete` | `field/claim` (`delete-milestone`) | `job_id`, `milestone_id`; `confirm_delete` true or nothing is removed; jobs.edit |
| `field_claim_form_save` | `field/claim` (`save-form`) | `job_id`, `kind` authorization, completion or other, `title`, `body`, `signed_name`, `signed_on`; jobs.edit |
| `field_claim_form_delete` | `field/claim` (`delete-form`) | `job_id`, `form_id`; `confirm_delete` true or nothing is removed; jobs.edit |
| `field_claim_note` | `field/claim` (`add-note`) | `job_id`, `said`; jobs.edit |
| `field_claim_coverages_use` | `field/claim` (`use-coverages`) | `job_id`, `keys`, `estimate` (`id:revision`) or `estimate_id` plus `revision`, `replace`; copies the stored name, limit and deductible and recomputes the estimate; money.edit |
| `field_trades` | `field/trades` | read; `extra.trades` `{id, name, hourly_rate_cents}`; a rate not yet typed is null; jobs.view, the rate needs money.view |
| `field_trade_save` | `field/trades` (`save`) | `name`; `id` to change one; `rate` in dollars or `hourly_rate_cents`; blank `rate` or `clear_rate` true stores no rate; money.edit |
| `field_trade_delete` | `field/trades` (`delete`) | money; `id`; lines that use the name keep their labor price; money.edit |
| `field_estimate_use_labor` | `field/estimate` (`use-labor`) | `id`, `revision`, `item_id`; sets that line's labor unit price from saved hours times the trade rate; the server computes the cents; money.edit |
| `field_claim_totals` | `field/claim-totals` | `job`; `deductible_mode` stored, none or manual; `ids` to limit the sum. Omit `ids` to include only estimates with nothing newer under them. View switches `hide_components`, `hide_zero`, `include_tax_op`, `hide_separate_taxes`, `hide_coverage`. Read only. Does not change an estimate. Amounts need money.view |
| `field_estimate_revision_create` | `field/estimate` (`revision-create`) | `id`, `revision`; the estimate must be locked; copies it into a new draft, including plan names when the sketch table has them. A paid-when-incurred pointer is moved to the copied line, never left on the parent's line. money.edit |

| `field_estimate_audit_save` | `field/estimate` (`audit-save`) | `id`, `revision`, `audit_rules` `{off, expected_waste_pct, max_unit_materials_cents, acked}`. money.edit |
| `field_estimate_audit_correct` | `field/estimate` (`audit-correct`) | `id`, `revision`, `apply: true`. Sets waste to the typed percent. Does not change a price. money.edit |

Tool arguments common to the tool wrappers: `project` or `project_domain`, `tab`, `action`, `params`, and the gates `run`, `confirm`. `max_rows` (default 25) trims long tables in the reply; use the REST CSV export for full tables.

Other buttons added with the Roofr lanes have no named tool; press them with `run_tool` (`args: { action, ... }`, `run=true`): `field/work-orders` (`save-wo-items`, `import-wo-items`, `apply-instruction-template`, `attach-wo-photos`, `attach-wo-reports`), `field/order` (`save-order-details`, `import-template-lines`), `field/catalog` (`bulk`, `reorder`, `columns`, `archive-all`), `field/team` (`invite-many`, `seed-standard`, `role-group`, `reset-role`, `role-members`, `role-look`), `crm/payments` (`save-invoice-defaults`, `save-invoice-view`). `send-wo` sends a work order to a crew: only with the user's explicit yes.

GHL parity W2.2 buttons have no named tool either; press them with `run_tool` (`args: { action, ... }`, `run=true`, writes need an owner or admin): `crm/email-delivery` (`save-provider`, `delete-provider`, `reorder-providers`, `test-provider`, `save-unsub`, `save-reverify`, `send-test`; `risk-check` is a read), `crm/email-sequences` (`save-sequence` with `steps` as a list of `{delay_days, subject, body}`, `set-sequence-status`, `delete-sequence`, `enroll` with `contact_ids`, `stop-enrollment`), `crm/email-library` (`save-folder`, `delete-folder`, `move-item`, `import-html` with `html` or an https `url`, `create-share`, `revoke-share`, `accept-share`, `push-template`), and `crm/conversations` `save-widget` takes `pages` (one address per line). `send-test` and `test-provider` mail only the signed-in person. Mailgun needs `CRM_MAILGUN=1` on the server; chat voice notes can be switched off with `CRM_CHAT_VOICE=0`. The contact's own resubscribe link has no tool on purpose.

GHL parity W2.4 buttons have no named tool either; press them with `run_tool` (`args: { action, ... }`, `run=true`; writes need an owner or admin unless noted): `crm/whatsapp-templates` (`save-template`, `submit-template`, `clone-template`, `delete-template`, `save-optout`, `save-flow`, `publish-flow`; open to anyone who may see the contact: `schedule-template`, `cancel-scheduled`, `send-media`, `send-interactive`, `send-username`; the calls to Meta need `CRM_WA_ADVANCED=1`), `crm/social-dm` (`reply`; owner or admin: `save-quick-reply`, `delete-quick-reply`; needs `CRM_SOCIAL_DM=1`), `crm/sender-setup` (`save-dns`, `remove-dns`, `push-dns`, `save-sms`; the DNS part needs `CRM_DNS_AUTOSETUP=1`). `crm/email-dashboard` is read only (`source`, `days` or `from` and `to`, `tab=revenue`, `mode`, `window`) and its CSV is `GET /crm/export/email-dashboard.csv`. Every WhatsApp, Messenger and Instagram send still goes through consent, quiet hours, the daily cap and Meta's 24-hour window; a held message comes back with its reason.

GHL parity W2.5 buttons are also pressed with `run_tool` on `crm/channels` (owner or admin; every paid or filing step needs its server flag and `confirm=1`): domains `search-domain`, `buy-domain` (`confirm_price_cents` must equal the looked-up price; owner of record fields `first_name`, `last_name`, `address1`, `city`, `state`, `postal_code`, `country`, `phone`, `email`), `quote-transfer`, `start-transfer` (`epp_code`, `confirm_price_cents`), `refresh-transfer`, `cancel-transfer`, `check-pointing`; checks `save-checks` (`phone_check`, `block_landline`, `email_check`, `inbound_lookup`, `lookup_daily_cap`), `lookup-number`; `save-defaults`, `clear-defaults`, `apply-defaults`; ports `save-port`, `file-port` (`loa_name`, `provider_sid`), `refresh-port`, `complete-port`, `cancel-port`, `move-number` (`number_id`, `to_project_id`); A2P `file-brand`, `file-campaign`. Server flags, all off by default: `CRM_REGISTRAR=namecheap` with `NAMECHEAP_API_USER`, `NAMECHEAP_API_KEY`, `NAMECHEAP_USERNAME`, `NAMECHEAP_CLIENT_IP` and `REGISTRAR_MAX_PRICE_CENTS` (the most one purchase may cost; unset refuses every purchase; `NAMECHEAP_SANDBOX=1` to try first); `CRM_NUMBER_LOOKUP=1` (billed Twilio lookups); `CRM_A2P_FILING=1` (file the A2P brand and campaign with Twilio). A port-in is tracked here, not filed: file it in Twilio and record the request number.

GHL parity W3.1 (migration 359) has no named tool either; press it with `run_tool` (`args: { action, ... }`, `run=true`, writes need an owner or admin): `crm/calendars` takes `duplicate-calendar`, `delete-calendar` (with `confirm`; a soft delete), `add-note` and `delete-note` (any member adds, the author or an admin removes), and `update-calendar` takes `slug`, `layout`, `widget_order`, `widget_color`, `button_text`, `show_tz_picker`, `look_busy_pct`, `count_open_days`, `show_seats`, `durations`, `meeting_locations`, `consent_text`, `change_cutoff_hours`, `embed_origins` and `form_id`; `crm/calendar-tools` takes `save-settings`, `save-notice`, `delete-notice`, `seed-notices` and `restore-calendar`, and reads with `tab=settings|messages|embed|troubleshoot|activity|deleted` and `calendar=ID` (troubleshoot also `date` and `time`). Public booking: `/b/<token>`, `/book/<workspace key>/<slug>`, `/book/<key>?c=a,b`; a booking JSON POST takes `duration`, `location` and `consent`, and the attached form's answers as `form_answers`. Workflow steps `book_appointment` and `create_appointment_note` are in the step catalogue.
GHL parity W3.2 (migration 360) is pressed the same way (`run_tool`, `run=true`): `crm/calendars` also reads with `view=day|week|month`, `from`, `calendar=all`, the list filters (`status`, `from`, `to`, `assigned_user_id`, `q`, `price_min`, `price_max`, `source`, `sort`, `dir`, `columns`, `list`) and takes `set-price` (any writer; `price`, or `reset=1` for the listed price), `save-prefs` (my time zone, view and list columns), `save-list` and `delete-list`, and, for an owner or admin, `set-access` (`level=view|own|manage`) and `clear-access`; `update-calendar` takes `buffer_before_minutes`, and `book` takes `price` and `address`. `crm/calendar-tools` reads `tab=hours|schedules|groups` and takes `save-date-hours`, `delete-date-hours`, `save-schedule`, `delete-schedule`, `attach-schedule`, `detach-schedule`, `bulk-edit-schedules`, `save-group`, `set-group-active` and `delete-group`. `crm/calendar-setup` takes `save-category`, `delete-category`, `add-rental-block`, `remove-rental-block`, `save-rental-notice`, `delete-rental-notice`, `seed-rental-notices`, `test-rental-notice` (the test is shown to you as an alert and never goes to a guest) and `change-stay`; `save-listing` takes `category_id`, `price_rules`, `deposit`, `tax` and `cancel_days`, `save-service` takes `ask_location`, and `set-service-staff` takes `role_<user id>` and `price_<user id>`. Public: `/book/<key>/<group address>` (a group of calendars) and `/r/<token>/stay/<id>?t=<key>` (the guest's own cancel page; the key is the credential).

GHL parity W3.3 (migration 366), pressed the same way (`run_tool`, `run=true`): `crm/calendar-setup` takes `write-back` (turning one connection on makes it the person's only primary; the others go off) and `check-conflicts` (`connection_id`, `check_conflicts=1|0`: whether that connection's busy time blocks booking slots), both on your own connection only; a connection that stops working raises one alert to the person who connected it. `crm/calendars` takes `collect-balance` (`appointment_id`; needs manage rights on the calendar) and reads `payment` on each appointment it may show: price, coupon, paid, balance and the share per seat. `crm/payments` (`tab=online`) `save-booking-rule` takes `series_pay=first|all`. The public booking form takes `coupon`; a code that cannot be used is refused before anything is booked, with one message for every reason.

### Plan takeoff and measures (Bluebeam Phase F)

Same shape as the Business apps above: each is one `POST /api/v1/tools/{key}`, with `project` / `project_domain`; reads also take `max_rows` and `params`. Writes need `confirm=true` (refused locally without it) and the caller's `jobs.edit`.

| Tool | Maps to | Notes |
|---|---|---|
| `field_measures` | `field/measure` (no job) | every measure of the project, roof and plan alike (`field_measure`, singular, is one job's roof measures); `status` (draft, final), `type` (aerial, auto, own, typed, imported, plan), `q` (job code, address or customer). A refusal is a normal result with `statusCode` 403 (no jobs.view) and a `message`: check `statusCode` before reading `extra` |
| `field_plan` | `field/plan` | one plan takeoff by `measure`: revision, `extra.measure.revision`, `extra.pages[]` (`status` queued, ready or failed; scale; `pdf_viewports`), `extra.markups`. A refusal is a normal result with `statusCode` 403 (no jobs.view) or 404 (unknown measure) and a `message`: check `statusCode` before reading `extra` |
| `field_plan_open` | `field/plan`, `plan-open` | write; `job_id`, `document_id` (a PDF on the job); creates the draft measure; returns `measure_id`, `created` (false = this document was already open; the existing measure comes back), `pages` (a count of sheets either way), `queued`, `raster_job`; 400 not a PDF or unreadable, 404 document not on the job, 409 job archived, 413 over 200 pages |
| `field_plan_scale` | `field/plan`, `plan-scale` | write; `job_id`, `measure_id`, `page_id`, `revision`, `method` (points, ratio, pdf; pdf requires `viewport_id` from the page's `pdf_viewports`); `p1_pt`, `p2_pt`, `ref_len`, `ref_unit`, `ratio_text`, `viewport_id`; optional `page_range` (e.g. 1-3, 5, including the current sheet); 403 measure not on the job, 404 page not on the measure, 409 stale revision or final measure |
| `field_plan_save` | `field/plan`, `plan-save` | write; `job_id`, `measure_id`, `page_id`, `revision`, `markups` (`id` null = new, `type` length/area/count, `vertices_pt`); 403, 404 and 409 as above |
| `field_plan_analyze` | `field/plan`, `plan-analyze` | write, costs AI money; `job_id`, `measure_id`, optional `question` (500 characters), `pages` (sheet numbers, at most 20; default the first 20) and `analysis_id` (continue a failed analysis: keeps the sheets already read); returns `analysis_id`; 403 measure not on the job, 404, 409 an analysis is already running, 503 no Claude key |
| `field_plan_analysis` | `field/plan`, `plan-analysis` (read) | `job_id`, `measure_id`, optional `analysis_id` (default the latest): `analysis.status` queued, running, done or failed, `progress`, `sheets[]`, `summary`, `error`; `analysis` is null before the first run; `cost_usd` only for a caller who may see money; 403 and 404 as a normal result with `statusCode` |

`field_plan_analyze` and `field_plan_analysis` are the AI reading of a plan: the model reports only text printed on each sheet (notes, materials, printed dimensions, scale) with the sheet number beside every fact. It never measures and never estimates a size, area or price; quantities come only from scaled markups. Start one, then poll `field_plan_analysis` until `status` is `done` or `failed`; the sheets are drawn first, then read in time-boxed runs. A sheet whose Claude call fails is recorded as failed and is not sent again, because the request may have been charged and the spend ledger holds it; the analysis says so in plain words. Send the `analysis_id` of a failed analysis whose sheets were read to make the summary again without reading the sheets again.

`field_plan_save` replaces the page's markups: read `field_plan` first and resend the whole list, with new markups carrying `id: null`. Sheets are drawn in the background after `field_plan_open` (a batch of pages per run of the raster job, each page in its own worker thread), so poll `field_plan` until every page `status` is `ready` (pages start `queued`) before scaling or drawing.

### Bank and cards (r15-bank)

Statements go into Books as files, not through a bank API (Chase and Apple Card are not connected). The assistant downloads the statement in a browser, reads the file, and sends its **text** to these tools. Each tool is one `POST /api/v1/tools/books/bank*` call to the Bank pages (`src/tools/books-bank.js`), so the page's gates apply: every page needs books.view **and money.view**; writes need books.edit; paying a bill or expense by Match needs money.edit; finishing or undoing a reconciliation, an adjustment, auto-add rules and posting into a closed period need books.close. Every tool takes `project` / `project_domain`.

**Statement text.** `text` is the file content (CSV, or OFX/QFX). Limit: 700,000 bytes UTF-8 (`MAX_TEXT_BYTES` in `src/books/bank-parse.js`) and 5,000 rows; a bigger file is refused before anything is sent (`text_too_large`): split it by month. Amounts become integer cents; signs follow the ledger (money in positive; a payment or a card charge negative). `format`: auto (default), csv, ofx, qfx (= ofx). `mapping` (CSV only, column numbers from 0): `date`, `payee`, `memo`, `amount` or `debit` + `credit`, `fitid`, `date_format` (auto/mdy/dmy/ymd), `flip` (a card CSV that lists charges as positive), `has_header`. Without a mapping the header is guessed (Date / Posting Date / Transaction Date; Description / Payee / Details / Merchant; Amount; Money out / Money in). OFX/QFX carries its own signs and a unique id per line, so prefer it when the bank offers it. Always read the preview's `mapping`, `sample` and `money_in_cents` / `money_out_cents` before committing. The text is never logged and never echoed back in a reply.

| Tool | Maps to (button) | Notes |
|---|---|---|
| `bank_accounts` | `books/bank` | read; accounts (`kind` checking/savings/card/cash), ledger balance as the statement prints it, lines to review, last import, reconciled through; `extra.free` = ledger bank accounts not yet added |
| `bank_imports` | `books/bank-import` | read; past imports of `bank_account_id` (ids for `bank_import_undo`) |
| `bank_review_queue` | `books/bank-review` | read; ONE account (`bank_account_id`, default the first active), `status` new/matched/added/excluded/all, `offset` (pages of 50); each line has its rule suggestion and candidates (`ledger:<id>`, `deposit:<keys>`, `bill:<id>`, `expense:<id>`, `transfer:<line id>`); `extra.category_accounts` |
| `bank_rules` | `books/bank-rules` | read; rules and allowed categories; `edit` |
| `bank_rule_test` | `books/bank-rules` (`test-rule`) | read step, no confirm: the 90-day dry run of a rule; books.edit |
| `bank_reconcile_status` | `books/bank-reconcile` | read; open (or `reconciliation_id`) statement, difference, uncleared ledger lines with ids, history |
| `bank_spending` | `books/bank-spending` | read; `from`/`to` (default Jan 1 to today), `bank_account_id` (default all), `top` (1-100, default 10), `include_excluded`: totals in/out/net, top payees, by category (posted / suggested / not categorized), by month, by bank (`extra.analysis`, integer cents) |
| `bank_import_preview` | `books/bank-import` (`preview`) | read step, no confirm: `bank_account_id`, `text`, `format`, `filename`, `mapping`; new vs duplicate, totals, mapping, errors, already-imported; books.edit |
| `bank_import_commit` | `books/bank-import` (`commit`) | confirm; same args + `skip_errors`; returns `result.import_id`, `rows_new`, `rows_dup`, `rows_skipped`, `rows_auto_added`; the same file twice answers "already imported"; lines land as New (only owner auto-add rules post) |
| `bank_import_undo` | `books/bank-import` (`delete-import`) | confirm; `import_id`; refused while any of its lines is matched or added |
| `bank_line_action` | `books/bank-review` (`match` / `add` / `exclude` / `undo` / `note`) | confirm, money; `action`, `line_id`; match: `candidate`; add: `account_id` (+ `contact_id`, `job_id`, `memo`); exclude: `reason`; note (New line only, posts nothing): `note`; `override_reason` (closed period, books.close) |
| `bank_apply_rules` | `books/bank-review` (`apply-rules`) | confirm; refreshes suggestions on New lines; posts nothing |
| `bank_rule_save` | `books/bank-rules` (`save-rule`) | confirm; `id` (update), `name`, `contains`, `direction`, `amount_min`, `amount_max`, `account_id`, `bank_account_id`, `contact_id`, `job_id`, `priority`, `active`; `auto_add` only when you set it (owner only) |
| `bank_rule_delete` | `books/bank-rules` (`delete-rule`) | confirm; `id` |
| `bank_reconcile_start` | `books/bank-reconcile` (`start`) | confirm; `bank_account_id`, `statement_end_on`, `ending_balance` (dollars as printed; a card: amount owed) |
| `bank_reconcile_tick` | `books/bank-reconcile` (`tick`) | confirm; `reconciliation_id`, `tick[]` (ledger line ids), `listed[]` |
| `bank_reconcile_finish` | `books/bank-reconcile` (`finish`) | confirm, money; only at a $0.00 difference, or `adjust` + `adjust_reason`; books.close |
| `bank_reconcile_undo` | `books/bank-reconcile` (`undo`) | confirm, money; books.close |
| `bank_account_create` | `books/bank` (`add-bank-account`) | confirm; `account_id` (from `extra.free`), `name`, `kind` (card = a liability account such as 2100 Credit Card), `last4`, `opening_balance`, `opening_on` |
| `bank_sheet_feed` | `books/bank` (`sheet-enable` / `sheet-disable` / `sheet-sync`) | confirm; `bank_account_id`, `action` enable (owner, books.close; `sheet_url` defaults to the project's Roofing Books sheet, `title` to "Bank Feed – <bank> ...<last4>"), disable (owner), sync (books.edit). Status in `bank_accounts` `extra.sheets` |
| `bank_account_update` | `books/bank` (`update-bank-account`) | confirm; `id`, `name`, `last4`, `active`, `opening_balance`, `opening_on` |

**Statement workflow.**

1. Download: Chase, account activity, download as CSV or QFX/OFX for the date range; Apple Card, card.apple.com, Statements, Export Transactions (CSV or OFX). Save to Downloads and read the file as text.
2. `bank_accounts`: find the account id (Chase = a checking account; Apple Card = a `card` account). If it is missing, `bank_account_create` with `confirm: true` on a ledger account from `extra.free`.
3. `bank_import_preview` with the text. Check the mapping, the sample signs (a purchase is negative on both the bank and the card) and the totals against the statement. For a card CSV with positive charges, add `mapping.flip: true`; for a header the guess misses, give the column numbers.
4. Ask the person, then `bank_import_commit` with the same args and `confirm: true`. A wrong mapping or sign: `bank_imports`, then `bank_import_undo`, then import again.
5. `bank_review_queue` per account: for each New line, `bank_line_action` match (a candidate) / add (a category) / exclude, with `confirm: true`. Recurring payees: `bank_rule_test`, then `bank_rule_save`, then `bank_apply_rules`.
6. `bank_reconcile_start` with the statement's ending date and balance, `bank_reconcile_status`, `bank_reconcile_tick` the cleared lines until the difference is 0.00, then the owner runs `bank_reconcile_finish`.
7. `bank_spending` for the period.

**Bank Feed (two-way sheet tab).** `bank_sheet_feed` with `action: "enable"` creates a RankHub-owned tab in the project's Google Sheet (for Acme Roofing, the Roofing Books), one tab per bank account, and keeps it in sync every minute (the worker's scheduler; a Drive version check and a RankHub line signature decide when to read; a full pass at least every 15 minutes). Columns: RankHub Line ID, Date, Money In, Money Out, Payee, Bank Memo, Suggested (read-only: an edit is put back on the next pass and logged), then Status (new / added / matched / excluded), Category (e.g. `6150 Fuel`), Job ID, Note, Match (editable). A sheet edit goes through the same Bank Review code as `bank_line_action`, with the permissions of the person who turned the feed on, never with a closed-period override: a Category typed on a new line adds it; Status `excluded` excludes it (Note = reason); Status `matched` + a Match key matches it; Status `new` undoes it; changing Category, Job ID or Note on a reviewed line undoes and redoes it. A Note typed on a new line is saved on the line in Books (it stays New, nothing posts); a Job ID or Match typed on a new line with nothing else is a draft and stays in the sheet. Changed in both places: RankHub wins and the sheet value is logged. Rows the owner adds (no numeric Line ID) are never touched; a sheet row is never deleted (a line whose import was deleted is marked "deleted in RankHub"). Every applied, refused, restored or conflicting edit is a `books.bank.sheet.*` activity row. Code: `src/books/bank-sheet.js`, migration 233.

### Analyze a plan from an AI app (plan-api-access)

RankHub does not run an AI model on plans here. The AI app is the analyst: RankHub takes the PDF and shows it the sheets. Two tools plus `field_plan` and `field_measures` from the section above; both new tools are plain `/api/v1` calls (`docs/API.md`, "Plan access for AI apps"), the same over the remote server and stdio.

| Tool | Maps to | Notes |
|---|---|---|
| `field_plan_upload_link` | `POST /api/v1/field/jobs/{job_id}/upload-link` | write; `job_id`, `confirm=true` (refused locally without it); needs jobs.edit. Returns `upload_url` (30 minutes, that one job, not single use), `expires_at` and a `post` curl line. 404 no such job, 403 cannot edit jobs, 409 archived job |
| `field_plan_sheet` | `GET /api/v1/field/plan/pages/{page_id}/image` | read; `page_id` (from `field_plan` `extra.pages[]`), optional `region` `[x0, y0, x1, y1]` in PDF points on the sheet as shown (origin top-left, y down, rotation applied; `sheet_size_pt` is the width and height as shown) and `max_edge` (default 1568, 64 to 4000). Returns an MCP image block (JPEG, base64) and a text block with `page_no`, `page_count`, `image_px`, `region_pt`, `sheet_size_pt`, `rotation`, `raster_px_per_pt`, `scale`, `pdf_scales`. 404 `not_ready` while the page is queued, 409 `page_failed` when it failed to render (do not keep polling), 404 `not_found` for a sheet this login may not read, 400 `bad_region`, `empty_region` or `bad_max_edge` |

The recipe:

1. `field_plan_upload_link` with the job id and `confirm: true`. The result has `upload_url`.
2. Put the PDF on the job. From a shell (Claude Code, a script): `curl -F "file=@plan.pdf;type=application/pdf" "<upload_url>"`; the answer is `{document_id, measure_id, pages, ...}` because the upload also opens the plan and queues its sheets. From a chat app that cannot POST a file (claude.ai): give the person the `upload_url`, they open it, choose the PDF and press Upload, then tell you it is done. Then find the plan with `field_measures` (`type: "plan"`, `q` = the job code). PDF only, up to 25 MB by default.
3. Poll `field_plan` (`measure` = the `measure_id`) until every entry of `extra.pages[]` has `status: "ready"`. A page with `status: "failed"` will not become ready by waiting (`field_plan_sheet` answers 409 `page_failed`): ask the person to press Try the failed sheets again on the plan page, then poll again. Sheets render in the background, about a minute each today.
4. `field_plan_sheet` for each `page_id`: read the title block, the printed scale, the dimensions and the notes yourself. Zoom into a detail with `region` (points on the sheet as the picture shows it: origin top-left, y down, rotation already applied; the text block gives `sheet_size_pt` as shown, and a picture pixel maps to points as `x = region_pt[0] + px * (region_pt[2] - region_pt[0]) / image_px[0]`, the same for y, using the `region_pt` and `image_px` of the reply that picture came with, never `raster_px_per_pt`) and a larger `max_edge` when the picture is too coarse to read.
5. Answer. Say which sheet each fact is printed on ("printed on sheet A-101", read from the image, not the PDF page number). Never estimate a size, an area or a price from a picture: the numbers come from the drawing's printed text or from a scaled takeoff (`field_plan` totals), and the AI does not write markups here.

The `upload_url` is a bearer link: anyone holding it can add PDFs to that job for 30 minutes. Give it only to the person you work for. Over stdio the image block is built by `bin/rankhub-mcp.js` from the JPEG the REST route returns (`rest.binary: 'image'` in `src/api/mcp-tools.js`); over HTTP `src/api/mcp.js` does the same from the in-process answer.

## Affiliates and events (W8.6, flags off by default)

With `CRM_AFFILIATE_API=1` the tools `affiliate_campaigns`, `affiliate_affiliates`, `affiliate_affiliate`, `affiliate_commissions` and `affiliate_dashboard` read the Affiliate Manager (read only, needs money.view). Contact email, phone and payout notes show only to an owner or admin in a session. There are no affiliate write tools: an affiliate change is owner or admin in the session UI, and an API key is never admin.

With `CRM_EVENTS=1` the tools `event_list` and `event_get` read events (read only, needs the project). There are no event write tools: an event changes only on the Events page or the REST routes, signed in as an owner or admin, and an API key is never admin. `event_get` gives sign-up counts; the names and emails of sign-ups go only to an owner or admin in a session, and to a login limited to its own contacts only the sign-ups of contacts it owns. Each tool is one REST call on `/api/v1/affiliates` or `/api/v1/events` (see docs/API.md).

## Realty / FlexMLS

17 tools, each one REST call under `/api/v1/realty` (`src/api/realty.js`, table in `src/realty/tools.js`). `flexmls_*` pass through to the official FlexMLS MCP server (`https://mcp.flexmls.com/mcp`, called as an MCP client by `src/integrations/flexmls-mcp.js`) or to the Spark API (`src/integrations/spark.js`); `realty_*` are workflows. Every tool takes `project` (whose connection to use; default the first project).

Credentials: per project in Settings > Connections (`/settings/connections`), kinds `flexmls` (FlexMLS MCP token) and `spark` (Spark access token, FlexMLS menu > My Spark Apps). Stored sealed, never shown again; `GET /api/v1/connectors` reports presence only (`realty.projects[<id>].flexmls|spark`). The internal workspace falls back to `FLEXMLS_MCP_TOKEN` / `SPARK_ACCESS_TOKEN`; customer workspaces never do. Missing token: `409 flexmls_not_connected` (how_to `Settings > Connections > FlexMLS`) or `409 spark_key_missing` (how_to `FlexMLS menu > My Spark Apps; then Settings > Connections > Spark`). An expired FlexMLS token answers `401 flexmls_token_expired`.

| Tool | REST | Needs | Gate / notes |
|---|---|---|---|
| `flexmls_search` | `POST /api/v1/realty/flexmls/search` | flexmls | read. `query` in plain English: the server runs SemanticSearchListingMetadata, passes its property_type / mls_status verbatim, builds the location (zip > county > city) and price/beds/baths filter, returns rows + `filter_used`. Or send `filter` + `property_type_codes` + `status_values`. `limit` max 25 |
| `flexmls_my_listings` | `POST /api/v1/realty/flexmls/my-listings` | flexmls | read |
| `flexmls_listing` | `POST /api/v1/realty/flexmls/listing` | flexmls | read. `{mls_number}`: detail fields, photos (800px URLs), open houses |
| `flexmls_market_stats` | `POST /api/v1/realty/flexmls/market-stats` | flexmls | read. `{location, property_type?, stats?: inventory,price,dom,absorption,ratio,volume, report_date? MM/YYYY}`: one merged 12-month table |
| `flexmls_help` | `POST /api/v1/realty/flexmls/help` | flexmls | read. FlexMLS help articles with their url |
| `flexmls_share_link` | `POST /api/v1/realty/flexmls/share-link` | flexmls | write scope (`readOnlyHint: false`): creates a public FlexMLS shared link; changes no listing |
| `flexmls_hot_sheet` | `POST /api/v1/realty/flexmls/hot-sheet` | spark, else flexmls | read. `{days, location?}`: Spark when a key exists; otherwise the official MCP search `ModificationTimestamp Ge days(-N)` (real data, any change; per-event types need Spark history) |
Spark-only tools below are **not on the MCP list** (no Spark key exists or can be had, 2026-10-11). Their REST routes and `src/integrations/spark.js` stay dormant; `REALTY_SPARK_TOOLS=1` lists them again.

| Tool | REST | Needs | Gate / notes |
|---|---|---|---|
| `flexmls_contacts` | `POST /api/v1/realty/flexmls/contacts` | spark | read (Spark `/contacts`) |
| `flexmls_saved_searches` | `POST /api/v1/realty/flexmls/saved-searches` | spark | read (Spark `/savedsearches`, `/contacts/<id>/savedsearches`) |
| `flexmls_collections` | `POST /api/v1/realty/flexmls/collections` | spark | read (Spark `/listingcarts`) |
| `flexmls_messages` | `POST /api/v1/realty/flexmls/messages` | spark | read. `kind: messages|notifications` (Spark legacy endpoints, not in today's Spark service list; Spark's answer is returned) |
| `flexmls_reverse_prospecting` | `POST /api/v1/realty/flexmls/reverse-prospecting` | spark | read. Runs each contact saved search (max 25) and reports those containing the listing |
| `flexmls_roster` | `POST /api/v1/realty/flexmls/roster` | spark | read (Spark `/accounts/roster`, `/accounts/by/office/<id>`, `/my/account`) |
| `realty_cma` | `POST /api/v1/realty/cma` | flexmls | read. `{mls_number|address, radius_miles=1, months=6, max_comps=10}`: Closed sales within `radius('<ListingKey>', r)`, same property type, `CloseDate Ge months(-m)`, beds +/-1, sqft +/-25%; comps table, median/IQR of $/sqft over the newest `max_comps`, implied range = subject sqft x Q1/median/Q3. No adjustments; missing fields named. Close fields verified live: `ClosePrice`, `CloseDate` (fallback lookup through SemanticSearchListingMetadata) |
| `realty_market_report` | `POST /api/v1/realty/market-report` | flexmls | read. Inventory, prices, DOM, absorption, sale-to-list tables + 3 summary lines computed from them |
| `realty_listing_to_crm` | `POST /api/v1/realty/listing-to-crm` | flexmls | **write, `confirm: true` required** (400 `confirm_required` otherwise, nothing read or written). Upserts the contact through `/api/v1/ghl/contacts/upsert`, adds tag `mls-<number>`, adds a note (address, list price, status, FlexmlsLink) |
| `realty_listing_post_draft` | `POST /api/v1/realty/post-draft` | flexmls | read. Draft caption + first 5 photo URLs from MLS facts; highlights only when matched in the remarks; never publishes |

`GET /api/v1/realty` lists the routes and whether this project has each connection. The FlexMLS menu mapped to these tools: `docs/realty/FLEXMLS-FEATURE-MAP.md`. Live read-only check (no DB): `node scripts/flexmls-smoke.mjs`.

## Semrush-style flow

An agent that knows the Semrush MCP can use the same three steps: `list_reports`, then `get_report_schema(report)`, then `execute_report(report, params)`. Reports in the `rankhub` catalog are named `toolkit/slug`. Every report carries its cost estimate. `dry_run: true` returns the exact paid calls a run would make, priced, without spending.

Semrush report names work too (`catalog: "semrush"`): `execute_report {report: "domain_organic", params: {domain: "x.com", database: "us"}}` returns RankHub data with Semrush column names in `data`. The Semrush discovery names that would clash with an existing RankHub tool keep their RankHub meaning: `domain_overview`, `keyword_research`, `position_tracking` and `site_audit`. Their Semrush report lists come from `list_reports {catalog: "semrush", toolkit: "keyword_research"}`.

## Gates

Same as the REST API: without `run: true` nothing is spent (refused paid calls appear in `spend.blocked`); with it, plan caps apply; publishing and sending need `confirm: true` and still pass the Social publish gate. Every MCP tool call is a REST call re-entered as the key user (`src/api/mcp.js`), so there is one implementation of the gates.

## Check it by hand

```bash
curl -s -X POST https://ops.example.com/mcp \
  -H "Authorization: Bearer $RANKHUB_API_KEY" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | jq '.result.tools | length'
```

## project_context (flag SEO_PROJECT_CONTEXT, default off)

Read-only. `project_context` takes `project` (id from `list_projects`) and returns the same object as `GET /api/v1/projects/:id/context` in [API.md](API.md): domain, service areas, tracked-keyword count, competitors, the latest audit score, and the connected Google sources as booleans. It is not listed and a call is refused as an unknown tool while the flag is off.
