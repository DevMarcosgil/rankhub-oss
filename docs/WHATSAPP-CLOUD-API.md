# WhatsApp through Meta's Cloud API (2026-10-31)

GoHighLevel parity rows GHL-030 (connect a WhatsApp Business number), GHL-546 (send a WhatsApp message or template) and the
Settings > WhatsApp quick start (S-399). GHL-031 (scheduled template send) is partial: the template send exists, the scheduler does not.

## What is built

| Piece | Where |
|---|---|
| Connection, gate, webhook parser, Graph client, templates | `src/crm/whatsapp.js` |
| Public webhook `GET/POST /hooks/whatsapp/<32-hex token>` | `src/routes/whatsapp-hooks.js` (allow-listed in `src/security.js`) |
| Settings > WhatsApp quick start (connect, webhook, templates, switch on) | `src/routes/settings-extra.js`, `views/settings/extra.ejs` |
| Send path: a WhatsApp draft goes through Meta when the project connected a number | `src/crm/phone/messages.js` (`deliverText`) |
| Template picker on a WhatsApp thread | `src/tools/crm-conversations.js`, `views/tools/crm-conversations.ejs` |
| Schema | `migrations/337_whatsapp_cloud_api.sql` |
| Tests | `test/crm.whatsapp.pure.test.js` (no DB), `test/saas.crm-whatsapp.test.js` (DB, fake Meta) |

## How a business connects (the page walks through it)

1. In Meta for Developers, add the WhatsApp product to the app. Under WhatsApp > API setup copy the phone number ID and the WhatsApp Business account ID. Make a system-user token with `whatsapp_business_messaging` and `whatsapp_business_management`. Copy the app secret from App settings > Basic.
2. Paste the four values into Settings > WhatsApp > Connect. RankHub reads the number once from Meta (display number, verified name), seals the token and secret in `project_connections` (kind `whatsapp`), and shows the masked ids.
3. In WhatsApp > Configuration set the webhook to the Callback URL and Verify token shown on the page, and subscribe to the `messages` field. Posts without a valid `X-Hub-Signature-256` are refused (403); without an app secret every post is refused (503).
4. Sync templates. Templates are written and approved in Meta's WhatsApp Manager; only approved ones can be sent.
5. Switch on: operator flag `CRM_WHATSAPP_ENABLED=1` (plus `CRM_SEND_ENABLED=1`), workspace switch `whatsapp_live` (Phone > Switches), and recorded consent on the contact.

## Rules in the send path

- Same consent, quiet-hours and daily-cap gates as SMS.
- A free-form text goes only within 24 hours of the contact's last inbound WhatsApp message. Outside that window the draft is blocked with a plain reason and the inbox offers an approved template instead.
- Inbound messages are idempotent on Meta's message id (`crm_phone_events`, key `wa:<id>`). STOP / START keywords update consent like SMS.
- Delivery statuses from Meta update `provider_response` (sent / delivered / read) or mark the row failed with the error code.
- A project with only Twilio's WhatsApp sender keeps the Twilio path; Meta is used only when a connection exists.

## Not done

- No scheduler for template sends (GHL-031).
- Inbound media is recorded as a caption or `[image]`; the media file itself is not downloaded.
- Meta's test number and sandbox were not exercised against a live account: no WhatsApp Business account exists under the Meta businesses we can see. Everything above ran against a fake Meta in tests.
