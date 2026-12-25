# Workflow triggers, filters and actions added in W4.1

Everything here extends the one workflow engine (`src/crm/workflows.js`). New code lives in `src/crm/workflow-w41.js` (database side),
`src/crm/workflow-filters.js` and `src/crm/workflow-cron.js` (pure). Migration `361_workflows_w4_1.sql`. Tests:
`test/crm.workflow-w4-1.pure.test.js` and `test/crm.workflow-w4-1.test.js`.

## Triggers

| Trigger | Raised by | Filters |
|---|---|---|
| User Replied (`user_replied`) | a staff reply that really went out (`messaging.requestSend`), never a draft, a blocked or a queued one | channel, user_id, body_contains |
| Task Reminder (`task_reminder`) | the reminder time of a task arriving (`followups.runFollowup`), once per reminder time | none |
| Messaging Error - SMS | the carrier's failed / undelivered report (`phone/messages.messageStatus`) | error_code |
| Funnel/Website PageView, Video Tracking, External Tracking Event | the website script, for a browser that earlier submitted a form (see below) | url_contains, utm_*, video_id, percent_min, event_name |
| Shopify Order Placed | the signed Shopify webhook (see below) | total_cents_min, items_contains, shop |
| Rental Booking | `rentals.bookStay` (already live before W4.1) | property |

### Website script
The script on the owner's site gives each browser a random id (`localStorage` key `rh_v`, no personal data). When that browser submits a
form with an email or phone, the id is tied to the contact (`crm_ext_visitors`, per project). From then on its page views, `<video>`
progress (25, 50, 75, 100 percent; add `data-rh-video="name"` to name a video) and `rankhub.track("event_name", "value")` calls raise the
triggers for that contact. A browser nobody has identified is counted on the Tracking page and raises nothing.

## Filters

* Customer Replied: `body_contains` (any of `a|b`), `body_is` (the whole reply equals any of `a|b`), `subject_contains`, `has_attachment`,
  `new_conversation` (yes or no). Email replies carry the subject and whether the message had an attachment.
* Every contact trigger: `in_workflow` / `not_in_workflow` (workflow numbers, `12|13`; a run that is active or waiting counts) and
  `has_tag` / `not_has_tag`. These read the database when the event is processed.
* Appointment Status / Booked: `event_type` (the calendar type: personal, round_robin, service, event ...), `modified_by`, `scenario`.
  `modified_by` is `user` (any signed-in person), `user:<id>`, `api` (an API key), `hook` (an inbound hook) or `system` (the customer's own
  link, a workflow, a scheduled job).
* Forms, surveys, quizzes: `terms_accepted` (yes or no). It reads a checkbox question whose label mentions terms, conditions, consent,
  agree or privacy. A form without such a question has no flag, and a yes or no filter does not match it. Several forms in one trigger:
  `form_id` takes `3|4|9`.

### Appointment re-entry (D-A3-042)
Re-entry is the workflow's own "Allow re-entry" setting, per contact. What a workflow sees:

* Booked: `appointment_booked`. `scenario=new` for a first booking, `scenario=rebooked` when the same contact had a cancelled booking on the
  same calendar before. Without re-entry a rebooked contact does not enter a workflow it already ran.
* Cancelled: `appointment_status` with status `cancelled` (scenario `cancelled`). A cancelled series raises one event per occurrence.
* Rescheduled: `appointment_status` with status `rescheduled` (scenario `rescheduled`), raised when the time moves. Before W4.1 a move raised nothing.
* Recurring: any of the above on an occurrence of a series also carries scenario `recurring`.

## Scheduler
Frequencies: interval, daily, weekly, monthly, or `cron` (five fields, `0 9 * * mon-fri`; steps, ranges, lists and month / weekday names;
at least 15 minutes between fires; at most 80 characters). Any frequency takes `skip_weekends` (a Saturday or Sunday fire moves to
Monday at the same time), `stop_on` (a date, the last day it may fire) and `stop_after` (a number of runs). When a limit is reached the
schedule ends; publishing again starts it over.

## Actions
* `record_add_task`, `record_send_email`: for company and custom-record workflows. A task needs a contact (the task table is per contact),
  so the run uses the company's first contact or the first contact linked to the record, and the task also shows on the company or record
  panel. With no contact the step is skipped with that reason. The email goes through the normal gate (consent, Outbound email switch) and is a
  blocked draft while the switch is off.
* `associate_contact_company`: link or unlink the run's contact and a company (the run's company, or one found or created by name).
* `associate_record` (W1.6) already links a custom record to a contact, company or opportunity.

## Unsubscribe links by channel
Trigger links page > Unsubscribe links by channel. One link per channel (SMS, email, WhatsApp, Google Business Profile messages, Facebook
Messenger, all). A click that carries the contact's own key switches that channel off for that contact (a consent row, Contact DND
raised). Google Business Profile messages and Facebook Messenger are recorded only: RankHub has no sender on them yet.

## Membership welcome email
Memberships > Settings > Welcome email. Members have no password: they open a personal sign-in link. The email carries that link
(valid up to 7 days, stored only as a hash, revocable like any member link), never a password. Sent when Outbound email is on and the
contact has not opted out; otherwise a blocked draft in the contact's conversation. Off by default.

## Shopify (flag `CRM_SHOPIFY_ENABLED=1`, off by default)
1. Operator sets `CRM_SHOPIFY_ENABLED=1`.
2. In the CRM, an owner or admin connects the store with the shop address and the webhook signing secret from the Shopify admin
   (Settings > Notifications > Webhooks, "Webhook signing secret"); RankHub returns the webhook URL `https://<app>/hooks/shopify/<token>`.
3. In Shopify, create a webhook for the event "Order creation", format JSON, to that URL.
4. A signed order raises Shopify Order Placed for the buyer (matched by email or phone; a new contact is made unless switched off).

Checks, in order: flag, token, `X-Shopify-Hmac-Sha256` (HMAC of the raw body, `timingSafeEqual`), topic `orders/create`, shop domain,
and an unseen `X-Shopify-Webhook-Id` (a replay is acknowledged and ignored). Not tried against a real store.
