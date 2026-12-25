// src/crm/app-connectors-r4.js - GHL parity Batch R4 (W4.8 + W4.9, D-A3-072..089): workflow triggers and actions for 18 outside
// apps, behind CRM_APP_CONNECTORS (default off; off = the step reports blocked, the hook answers 404, connecting is refused).
//
//   connection   one per app per project (crm_app_connections, migration 560). The owner pastes the app's own token / API key;
//                it is sealed at rest (src/vault.js, bound to workspace + project + app) and only a mask ever leaves. Disconnect
//                switches the row off; nothing is deleted.
//   actions      the App connector workflow step (app_connector): one of the documented REST / GraphQL calls of that app, built
//                by buildRequest() from the step's name=value inputs after merge fields are filled in. The step never calls out
//                inside its transaction: it queues one crm_marketing_outbox row (provider 'apps'; the secret is NOT in it) and
//                the outbox job sends it after commit (sendAppRow). With "Save result as variable" the step waits for the
//                answer and saves the app's id / link field, the same two-visit pattern as the Google Sheets lookup.
//   triggers     every connection has its own public hook, POST /hooks/apps/<32 hex> (the token is the credential, like
//                /hooks/in). parseAppEvent() turns that app's webhook body into { event_key, email, phone, data }, the
//                contact is matched in the project (created only when the connection says so) and the existing
//                marketplace_app_trigger is raised with app_key + event_key, so a workflow filters on both. Handshakes:
//                Asana's X-Hook-Secret is echoed and kept sealed, monday's challenge is echoed, Notion's verification token
//                is kept sealed for the owner to paste back into Notion.
//   substitutes  Google Forms and Google Contacts have no API-key webhook or REST write a server can use without a Google
//                OAuth app review, so both go through a short Apps Script the owner deploys in their own Google account
//                (APPS[..].script): the script posts form submissions / contact changes to the hook, and does the action
//                (submit a form response, create a contact) when this step posts to its /exec URL with the shared secret.
//
// Nothing here sends a customer message. Every query carries workspace_id and project_id.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, fail, activity, createContact } from './store.js';
import { seal, unseal } from '../vault.js';
import { config } from '../config.js';
import { emailOf, digitsOf, matchContact } from './inbound-hooks.js';
import { normalizeIngest, raiseIngest } from './workflow-ingest.js';
import { withFlags } from '../context.js';
import * as outbox from './marketing-outbox.js';

export const appConnectorsOn = () => config.crm?.appConnectors === true;
function needOn() { if (!appConnectorsOn()) fail(403, 'App connectors are off on this server (CRM_APP_CONNECTORS is not set)'); }

export const HOOK_TOKEN = /^[a-f0-9]{32}$/;
export const MAX_BODY = 65536;
const RESPONSE_CAP = 65536;
const TIMEOUT_MS = 15000;
const UA = 'RankHub app connector (https://ops.example.com)';
const binding = (w, p, app) => `crm-app-conn:${w}:${p}:${app}`;
const hookBinding = (w, p, app) => `crm-app-hook:${w}:${p}:${app}`;
export const maskSecret = (s) => { const v = String(s || ''); return v.length > 6 ? `••••${v.slice(-4)}` : '••••'; };
const enc = (v) => encodeURIComponent(String(v ?? ''));
const clean = (v, max = 300) => (v == null ? '' : String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max));

// ---------------------------------------------------------------------------------------------- the catalog
// auth: how the secret travels. extra: inputs not named in `fields` become record fields / properties / column values.
// out: the answer field a "Save result as variable" step keeps (dotted path into the JSON reply).
const bearer = (s) => ({ Authorization: `Bearer ${s}` });
const json = (o) => JSON.stringify(o);
const omit = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ''));
const SCRIPT_URL = /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{10,120}\/exec$/;

const bridgeScript = (app) => `// RankHub ${app === 'google_forms' ? 'Google Forms' : 'Google Contacts'} bridge. Paste into script.google.com (File > New project),
// set the two values below, Deploy > New deployment > Web app (Execute as: Me, Who has access: Anyone), and paste the /exec
// address into RankHub. ${app === 'google_forms' ? 'Add an installable trigger: From form > On form submit > onFormSubmit.' : 'Enable the People API advanced service (Services > People API). Add a time-driven trigger on syncContacts every 15 minutes.'}
const RANKHUB_HOOK = 'PASTE THE HOOK ADDRESS FROM RANKHUB';
const SHARED_SECRET = 'PASTE THE SECRET YOU SAVED IN RANKHUB';
function doPost(e) {
  const req = JSON.parse(e.postData.contents || '{}');
  if (req.secret !== SHARED_SECRET) return ContentService.createTextOutput(JSON.stringify({ error: 'forbidden' }));
  let out = {};
${app === 'google_forms' ? `  if (req.action === 'submit_response') {
    const form = FormApp.openById(req.inputs.form_id);
    const resp = form.createResponse();
    form.getItems().forEach(function (item) {
      const v = req.inputs[item.getTitle()];
      if (v === undefined) return;
      const t = item.getType();
      if (t === FormApp.ItemType.TEXT) resp.withItemResponse(item.asTextItem().createResponse(String(v)));
      else if (t === FormApp.ItemType.PARAGRAPH_TEXT) resp.withItemResponse(item.asParagraphTextItem().createResponse(String(v)));
      else if (t === FormApp.ItemType.MULTIPLE_CHOICE) resp.withItemResponse(item.asMultipleChoiceItem().createResponse(String(v)));
    });
    out = { id: resp.submit().getId() };
  }` : `  if (req.action === 'create_contact') {
    const p = People.People.createContact({ names: [{ unstructuredName: req.inputs.name || '' }], emailAddresses: req.inputs.email ? [{ value: req.inputs.email }] : [], phoneNumbers: req.inputs.phone ? [{ value: req.inputs.phone }] : [] });
    out = { id: p.resourceName };
  }`}
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}
${app === 'google_forms' ? `function onFormSubmit(e) {
  const answers = {};
  e.response.getItemResponses().forEach(function (r) { answers[r.getItem().getTitle()] = String(r.getResponse()); });
  UrlFetchApp.fetch(RANKHUB_HOOK, { method: 'post', contentType: 'application/json', payload: JSON.stringify({ event: 'form.submitted', form_id: e.source.getId(), respondent_email: e.response.getRespondentEmail(), answers: answers }) });
}` : `function syncContacts() {
  const props = PropertiesService.getScriptProperties();
  const opts = { personFields: 'names,emailAddresses,phoneNumbers', pageSize: 200 };
  const token = props.getProperty('syncToken'); if (token) opts.syncToken = token; else opts.requestSyncToken = true;
  const r = People.People.Connections.list('people/me', Object.assign(opts, { requestSyncToken: true }));
  if (token) (r.connections || []).forEach(function (p) {
    UrlFetchApp.fetch(RANKHUB_HOOK, { method: 'post', contentType: 'application/json', payload: JSON.stringify({ event: p.metadata && p.metadata.deleted ? 'contact.deleted' : 'contact.changed', resource: p.resourceName, name: (p.names || [{}])[0].displayName || '', email: ((p.emailAddresses || [{}])[0].value) || '', phone: ((p.phoneNumbers || [{}])[0].value) || '' }) });
  });
  if (r.nextSyncToken) props.setProperty('syncToken', r.nextSyncToken);
}`}
`;

export const APPS = {
  airtable: { row: 'D-A3-072', label: 'Airtable', base: 'https://api.airtable.com/v0', auth: bearer, help: 'A personal access token (airtable.com/create/tokens) with data.records:write on the base.',
    events: ['webhook.notification'], hookHelp: 'Create the webhook with the Airtable Web API (POST /v0/bases/{baseId}/webhooks, notificationUrl = this hook), or post your own JSON from an Airtable automation "Run a script" step.',
    actions: {
      create_record: { label: 'Create record', method: 'POST', fields: [['base_id', 'Base id (app...)', true], ['table', 'Table name or id', true]], extra: 'Record fields (Field name=value)', path: (i) => `/${enc(i.base_id)}/${enc(i.table)}`, body: (i, x) => json({ fields: x, typecast: true }), out: 'id' },
      update_record: { label: 'Update record', method: 'PATCH', fields: [['base_id', 'Base id', true], ['table', 'Table', true], ['record_id', 'Record id (rec...)', true]], extra: 'Fields to change', path: (i) => `/${enc(i.base_id)}/${enc(i.table)}/${enc(i.record_id)}`, body: (i, x) => json({ fields: x, typecast: true }), out: 'id' },
    },
    parse: (b) => (b?.webhook?.id && b?.base?.id ? { event_key: 'webhook.notification' } : null) },
  apify: { row: 'D-A3-073', label: 'Apify', base: 'https://api.apify.com/v2', auth: bearer, help: 'An Apify API token (Console > Settings > Integrations).',
    events: ['ACTOR.RUN.SUCCEEDED', 'ACTOR.RUN.FAILED', 'ACTOR.RUN.ABORTED', 'ACTOR.RUN.TIMED_OUT'], hookHelp: 'On the Actor or task: Integrations > Webhook, URL = this hook.',
    actions: { run_actor: { label: 'Run Actor', method: 'POST', fields: [['actor_id', 'Actor id or username~actor-name', true]], extra: 'Actor input (name=value)', path: (i) => `/acts/${enc(i.actor_id)}/runs`, body: (i, x) => json(x), out: 'data.id' } },
    parse: (b) => (b?.eventType ? { event_key: b.eventType } : null) },
  asana: { row: 'D-A3-074', label: 'Asana', base: 'https://app.asana.com/api/1.0', auth: bearer, help: 'A personal access token (My settings > Apps > Developer apps).',
    events: ['task.added', 'task.changed', 'task.removed', 'story.added'], hookHelp: 'POST /api/1.0/webhooks with resource = the project gid and target = this hook. The X-Hook-Secret handshake is answered here.',
    actions: {
      create_task: { label: 'Create task', method: 'POST', fields: [['project_gid', 'Project gid', true], ['name', 'Task name', true], ['notes', 'Notes', false]], path: () => '/tasks', body: (i) => json({ data: omit({ name: i.name, notes: i.notes, projects: [i.project_gid] }) }), out: 'data.gid' },
      add_comment: { label: 'Comment on a task', method: 'POST', fields: [['task_gid', 'Task gid', true], ['text', 'Comment', true]], path: (i) => `/tasks/${enc(i.task_gid)}/stories`, body: (i) => json({ data: { text: i.text } }), out: 'data.gid' },
    },
    parse: (b, h) => {
      const hs = h['x-hook-secret'];
      if (hs) return { handshake: { headers: { 'X-Hook-Secret': String(hs).slice(0, 200) }, body: {}, keep: String(hs).slice(0, 200) } };
      const e = Array.isArray(b?.events) ? b.events[0] : null;
      return e ? { event_key: `${e.resource?.resource_type || 'resource'}.${e.action || 'event'}` } : null;
    } },
  basecamp: { row: 'D-A3-075', label: 'Basecamp', base: (s) => `https://3.basecampapi.com/${enc(s.account_id)}`, settings: [['account_id', 'Basecamp account id (the number in 3.basecamp.com/<id>/)', /^\d{1,12}$/]], auth: (s) => ({ ...bearer(s), 'User-Agent': UA }), help: 'An OAuth access token for Basecamp 4 (launchpad.37signals.com).',
    events: ['todo_created', 'todo_completed', 'message_created', 'comment_created'], hookHelp: 'Project > Webhooks > Add a webhook, payload URL = this hook.',
    actions: { create_todo: { label: 'Create to-do', method: 'POST', fields: [['project_id', 'Project (bucket) id', true], ['todolist_id', 'To-do list id', true], ['content', 'To-do', true], ['description', 'Notes', false]], path: (i) => `/buckets/${enc(i.project_id)}/todolists/${enc(i.todolist_id)}/todos.json`, body: (i) => json(omit({ content: i.content, description: i.description })), out: 'app_url' } },
    parse: (b) => (b?.kind ? { event_key: b.kind, email: emailOf(b.creator?.email_address) } : null) },
  calcom: { row: 'D-A3-076', label: 'Cal.com', base: 'https://api.cal.com/v2', auth: (s) => ({ ...bearer(s), 'cal-api-version': '2024-08-13' }), help: 'A Cal.com API key (Settings > Developer > API keys).',
    events: ['BOOKING_CREATED', 'BOOKING_RESCHEDULED', 'BOOKING_CANCELLED', 'MEETING_ENDED'], hookHelp: 'Settings > Developer > Webhooks, subscriber URL = this hook.',
    actions: {
      create_booking: { label: 'Book a time', method: 'POST', fields: [['event_type_id', 'Event type id', true], ['start', 'Start (ISO time, UTC)', true], ['name', 'Attendee name', true], ['email', 'Attendee email', true], ['time_zone', 'Attendee time zone', true]], path: () => '/bookings', body: (i) => json({ start: i.start, eventTypeId: Number(i.event_type_id), attendee: { name: i.name, email: i.email, timeZone: i.time_zone } }), out: 'data.uid' },
      cancel_booking: { label: 'Cancel a booking', method: 'POST', fields: [['booking_uid', 'Booking uid', true], ['reason', 'Reason', false]], path: (i) => `/bookings/${enc(i.booking_uid)}/cancel`, body: (i) => json(omit({ cancellationReason: i.reason })), out: 'data.uid' },
    },
    parse: (b) => (b?.triggerEvent ? { event_key: b.triggerEvent, email: emailOf(b.payload?.attendees?.[0]?.email), name: clean(b.payload?.attendees?.[0]?.name, 160) } : null) },
  calendly: { row: 'D-A3-077', label: 'Calendly', base: 'https://api.calendly.com', auth: bearer, help: 'A Calendly personal access token (Integrations > API & Webhooks).',
    events: ['invitee.created', 'invitee.canceled', 'invitee_no_show.created', 'routing_form_submission.created'], hookHelp: 'POST https://api.calendly.com/webhook_subscriptions with url = this hook (scope organization or user).',
    actions: {
      single_use_link: { label: 'Single-use scheduling link', method: 'POST', fields: [['event_type_uri', 'Event type URI (https://api.calendly.com/event_types/...)', true]], path: () => '/scheduling_links', body: (i) => json({ max_event_count: 1, owner: i.event_type_uri, owner_type: 'EventType' }), out: 'resource.booking_url' },
      cancel_event: { label: 'Cancel a scheduled event', method: 'POST', fields: [['event_uuid', 'Scheduled event uuid', true], ['reason', 'Reason', false]], path: (i) => `/scheduled_events/${enc(i.event_uuid)}/cancellation`, body: (i) => json(omit({ reason: i.reason })), out: 'resource.canceled_by' },
    },
    parse: (b) => (typeof b?.event === 'string' && b.payload ? { event_key: b.event, email: emailOf(b.payload.email), name: clean(b.payload.name, 160) } : null) },
  clickup: { row: 'D-A3-078', label: 'ClickUp', base: 'https://api.clickup.com/api/v2', auth: (s) => ({ Authorization: s }), help: 'A ClickUp personal API token (pk_..., Settings > Apps).',
    events: ['taskCreated', 'taskUpdated', 'taskStatusUpdated', 'taskCommentPosted'], hookHelp: 'POST /api/v2/team/{team_id}/webhook with endpoint = this hook.',
    actions: {
      create_task: { label: 'Create task', method: 'POST', fields: [['list_id', 'List id', true], ['name', 'Task name', true], ['description', 'Description', false]], path: (i) => `/list/${enc(i.list_id)}/task`, body: (i) => json(omit({ name: i.name, description: i.description })), out: 'url' },
      add_comment: { label: 'Comment on a task', method: 'POST', fields: [['task_id', 'Task id', true], ['comment_text', 'Comment', true]], path: (i) => `/task/${enc(i.task_id)}/comment`, body: (i) => json({ comment_text: i.comment_text }), out: 'id' },
    } },
  fathom: { row: 'D-A3-079', label: 'Fathom', base: 'https://api.fathom.ai/external/v1', auth: (s) => ({ 'X-Api-Key': s }), help: 'A Fathom API key (Settings > API Access).',
    events: ['new_meeting'], hookHelp: 'Settings > API Access > Webhooks, destination = this hook (summary / transcript included as you choose).',
    actions: { list_meetings: { label: 'Recent meetings', method: 'GET', fields: [['created_after', 'Only after (ISO time, optional)', false]], path: (i) => (i.created_after ? `/meetings?created_after=${enc(i.created_after)}` : '/meetings'), out: 'items.0.url' } },
    parse: (b) => (b?.meeting_title || b?.recording_id || b?.share_url ? { event_key: 'new_meeting', email: emailOf(b.calendar_invitees?.[0]?.email) } : null) },
  google_forms: { row: 'D-A3-080', label: 'Google Forms', bridge: true, base: (s) => s.script_url, settings: [['script_url', 'Your Apps Script web app address (https://script.google.com/macros/s/.../exec)', SCRIPT_URL]], auth: () => ({}), help: 'A shared secret you make up; type the same value into the Apps Script below.',
    events: ['form.submitted'], hookHelp: 'The Apps Script below posts every submission to this hook (installable trigger On form submit).', script: bridgeScript('google_forms'),
    actions: { submit_response: { label: 'Submit a form response', method: 'POST', fields: [['form_id', 'Form id (from its edit address)', true]], extra: 'Answers (Question title=value)', out: 'id' } },
    parse: (b) => (b?.event === 'form.submitted' ? { event_key: 'form.submitted', email: emailOf(b.respondent_email) } : null) },
  google_contacts: { row: 'D-A3-081', label: 'Google Contacts', bridge: true, base: (s) => s.script_url, settings: [['script_url', 'Your Apps Script web app address (https://script.google.com/macros/s/.../exec)', SCRIPT_URL]], auth: () => ({}), help: 'A shared secret you make up; type the same value into the Apps Script below.',
    events: ['contact.changed', 'contact.deleted'], hookHelp: 'The Apps Script below checks your contacts every 15 minutes and posts each change to this hook.', script: bridgeScript('google_contacts'),
    actions: { create_contact: { label: 'Create a Google contact', method: 'POST', fields: [['name', 'Name', true], ['email', 'Email', false], ['phone', 'Phone', false]], out: 'id' } },
    parse: (b) => (typeof b?.event === 'string' && /^contact\./.test(b.event) ? { event_key: b.event, email: emailOf(b.email), phone: digitsOf(b.phone), name: clean(b.name, 160) } : null) },
  housecallpro: { row: 'D-A3-082', label: 'Housecall Pro', base: 'https://api.housecallpro.com', auth: (s) => ({ Authorization: `Token ${s}` }), help: 'A Housecall Pro API key (App Store > API, MAX plan).',
    events: ['customer.created', 'customer.updated', 'job.created', 'job.completed', 'estimate.created'], hookHelp: 'Settings > Webhooks, URL = this hook.',
    actions: {
      create_customer: { label: 'Create customer', method: 'POST', fields: [['first_name', 'First name', true], ['last_name', 'Last name', false], ['email', 'Email', false], ['mobile_number', 'Mobile', false]], path: () => '/customers', body: (i) => json(omit({ first_name: i.first_name, last_name: i.last_name, email: i.email, mobile_number: i.mobile_number })), out: 'id' },
      create_lead: { label: 'Create lead', method: 'POST', fields: [['customer_id', 'Customer id', true]], extra: 'Other lead fields (name=value)', path: () => '/leads', body: (i, x) => json({ customer_id: i.customer_id, ...x }), out: 'id' },
    },
    parse: (b) => {
      if (typeof b?.event !== 'string') return null;
      const cu = b.customer || b.job?.customer || b.estimate?.customer || {};
      return { event_key: b.event, email: emailOf(cu.email), phone: digitsOf(cu.mobile_number || cu.home_number), name: clean([cu.first_name, cu.last_name].filter(Boolean).join(' '), 160) };
    } },
  hubspot: { row: 'D-A3-083', label: 'HubSpot', base: 'https://api.hubapi.com', auth: bearer, help: 'A HubSpot private app access token (Settings > Integrations > Private apps) with crm.objects.contacts.write / deals.write.',
    events: ['contact.creation', 'contact.propertyChange', 'deal.creation', 'deal.propertyChange'], hookHelp: 'In the private app: Webhooks > Target URL = this hook; or a HubSpot workflow "Send a webhook" action.',
    actions: {
      upsert_contact: { label: 'Create or update contact (by email)', method: 'POST', fields: [['email', 'Email', true]], extra: 'Other properties (firstname, lastname, phone, ...)', path: () => '/crm/v3/objects/contacts/batch/upsert', body: (i, x) => json({ inputs: [{ idProperty: 'email', id: i.email, properties: { email: i.email, ...x } }] }), out: 'results.0.id' },
      create_deal: { label: 'Create deal', method: 'POST', fields: [['dealname', 'Deal name', true]], extra: 'Other properties (amount, pipeline, dealstage, ...)', path: () => '/crm/v3/objects/deals', body: (i, x) => json({ properties: { dealname: i.dealname, ...x } }), out: 'id' },
    },
    parse: (b) => {
      const first = Array.isArray(b) ? b[0] : null;
      if (first?.subscriptionType) return { event_key: first.subscriptionType, data: first };
      return null;
    } },
  jotform: { row: 'D-A3-084', label: 'Jotform', base: 'https://api.jotform.com', auth: (s) => ({ APIKEY: s }), help: 'A Jotform API key with full access (Settings > API).',
    events: ['form.submitted'], hookHelp: 'Form > Settings > Integrations > Webhooks, URL = this hook.',
    actions: { add_submission: { label: 'Add a submission', method: 'POST', form: true, fields: [['form_id', 'Form id', true]], extra: 'Answers (question number=value)', path: (i) => `/form/${enc(i.form_id)}/submissions`, body: (i, x) => Object.entries(x).map(([k, v]) => `${enc(`submission[${k}]`)}=${enc(v)}`).join('&'), out: 'content.submissionID' } },
    parse: (b) => {
      if (!b?.formID && !b?.rawRequest) return null;
      let raw = {}; try { raw = typeof b.rawRequest === 'string' ? JSON.parse(b.rawRequest) : (b.rawRequest || {}); } catch { raw = {}; }
      return { event_key: 'form.submitted', email: findEmail(raw) || findEmail(b), data: { ...b, rawRequest: undefined, ...raw } };
    } },
  klaviyo: { row: 'D-A3-085', label: 'Klaviyo', base: 'https://a.klaviyo.com/api', auth: (s) => ({ Authorization: `Klaviyo-API-Key ${s}`, revision: '2024-10-15', Accept: 'application/json' }), help: 'A Klaviyo private API key with profiles:write and events:write.',
    events: ['flow.webhook'], hookHelp: 'In a Klaviyo flow, add a Webhook action with destination URL = this hook and a JSON body that includes "event" and "email".',
    actions: {
      upsert_profile: { label: 'Create or update profile', method: 'POST', fields: [['email', 'Email', true], ['phone_number', 'Phone (E.164)', false], ['first_name', 'First name', false], ['last_name', 'Last name', false]], path: () => '/profile-import', body: (i) => json({ data: { type: 'profile', attributes: omit({ email: i.email, phone_number: i.phone_number, first_name: i.first_name, last_name: i.last_name }) } }), out: 'data.id' },
      track_event: { label: 'Track an event', method: 'POST', fields: [['metric_name', 'Metric name', true], ['email', 'Profile email', true]], extra: 'Event properties (name=value)', path: () => '/events', body: (i, x) => json({ data: { type: 'event', attributes: { properties: x, metric: { data: { type: 'metric', attributes: { name: i.metric_name } } }, profile: { data: { type: 'profile', attributes: { email: i.email } } } } } }) },
    } },
  linear: { row: 'D-A3-086', label: 'Linear', base: 'https://api.linear.app/graphql', auth: (s) => ({ Authorization: s }), help: 'A Linear personal API key (Settings > Security & access).',
    events: ['Issue.create', 'Issue.update', 'Comment.create'], hookHelp: 'Settings > API > Webhooks, URL = this hook.',
    actions: { create_issue: { label: 'Create issue', method: 'POST', graphql: true, fields: [['team_id', 'Team id', true], ['title', 'Title', true], ['description', 'Description (markdown)', false]], path: () => '', body: (i) => json({ query: 'mutation IssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }', variables: { input: omit({ teamId: i.team_id, title: i.title, description: i.description }) } }), out: 'data.issueCreate.issue.url' } },
    parse: (b) => (b?.type && b?.action ? { event_key: `${b.type}.${b.action}`, email: emailOf(b.data?.creator?.email || b.actor?.email) } : null) },
  monday: { row: 'D-A3-087', label: 'monday.com', base: 'https://api.monday.com/v2', auth: (s) => ({ Authorization: s, 'API-Version': '2024-10' }), help: 'A monday.com API token (Profile > Developers > My access tokens).',
    events: ['create_pulse', 'update_column_value', 'change_status_column_value'], hookHelp: 'Board > Integrations > Webhooks, URL = this hook (the challenge is answered here).',
    actions: { create_item: { label: 'Create item', method: 'POST', graphql: true, fields: [['board_id', 'Board id', true], ['item_name', 'Item name', true]], extra: 'Column values (column id=value)', path: () => '', body: (i, x) => json({ query: 'mutation ($board: ID!, $name: String!, $cols: JSON) { create_item (board_id: $board, item_name: $name, column_values: $cols) { id } }', variables: { board: i.board_id, name: i.item_name, cols: json(x) } }), out: 'data.create_item.id' } },
    parse: (b) => {
      if (typeof b?.challenge === 'string') return { handshake: { body: { challenge: b.challenge.slice(0, 200) } } };
      return b?.event?.type ? { event_key: b.event.type } : null;
    } },
  notion: { row: 'D-A3-088', label: 'Notion', base: 'https://api.notion.com/v1', auth: (s) => ({ ...bearer(s), 'Notion-Version': '2022-06-28' }), help: 'A Notion internal integration secret; share the database with the integration.',
    events: ['page.created', 'page.properties_updated', 'comment.created'], hookHelp: 'Integration settings > Webhooks, URL = this hook. The verification token Notion sends is kept here for you to paste back.',
    actions: { create_page: { label: 'Create database page', method: 'POST', fields: [['database_id', 'Database id', true], ['title', 'Title', true], ['title_property', 'Title column name (default Name)', false]], extra: 'Text columns (column name=value)', path: () => '/pages', body: (i, x) => json({ parent: { database_id: i.database_id }, properties: { [i.title_property || 'Name']: { title: [{ text: { content: i.title } }] }, ...Object.fromEntries(Object.entries(x).map(([k, v]) => [k, { rich_text: [{ text: { content: v } }] }])) } }), out: 'url' } },
    parse: (b) => {
      if (typeof b?.verification_token === 'string') return { handshake: { body: { received: true }, keep: b.verification_token.slice(0, 200) } };
      return b?.type && b?.entity ? { event_key: b.type } : null;
    } },
  todoist: { row: 'D-A3-089', label: 'Todoist', base: 'https://api.todoist.com/api/v1', auth: bearer, help: 'A Todoist API token (Settings > Integrations > Developer).',
    events: ['item:added', 'item:completed', 'item:updated', 'note:added'], hookHelp: 'In your Todoist app console: Webhooks callback URL = this hook.',
    actions: { create_task: { label: 'Create task', method: 'POST', fields: [['content', 'Task', true], ['description', 'Description', false], ['due_string', 'Due (e.g. tomorrow 9am)', false], ['project_id', 'Project id', false]], path: () => '/tasks', body: (i) => json(omit({ content: i.content, description: i.description, due_string: i.due_string, project_id: i.project_id })), out: 'id' } },
    parse: (b) => (b?.event_name ? { event_key: b.event_name, email: emailOf(b.initiator?.email) } : null) },
};
export const APP_KEYS = Object.keys(APPS);

// Plain data for the page, the MCP tool and the builder: no functions, no secrets.
export function appCatalog() {
  return APP_KEYS.map((key) => {
    const a = APPS[key];
    return { key, label: a.label, row: a.row, help: a.help, hook_help: a.hookHelp, events: a.events, bridge: !!a.bridge, script: a.script || '',
      settings: (a.settings || []).map(([k, l]) => ({ key: k, label: l })),
      actions: Object.entries(a.actions).map(([k, x]) => ({ key: k, label: x.label, fields: x.fields.map(([f, l, r]) => ({ key: f, label: l, required: !!r })), extra: x.extra || '', out: x.out || '' })) };
  });
}

// ---------------------------------------------------------------------------------------------- pure rules
function findEmail(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 4) return '';
  for (const [k, v] of Object.entries(o)) if (/e-?mail/i.test(k) && typeof v === 'string' && emailOf(v)) return emailOf(v);
  for (const v of Object.values(o)) { const e = findEmail(v, depth + 1); if (e) return e; }
  return '';
}
function findPhone(o, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 4) return '';
  for (const [k, v] of Object.entries(o)) if (/phone|mobile/i.test(k) && (typeof v === 'string' || typeof v === 'number') && digitsOf(v).length >= 7) return digitsOf(v);
  for (const v of Object.values(o)) { const p = findPhone(v, depth + 1); if (p) return p; }
  return '';
}
// Scalars only, dotted keys, at most 30: what the marketplace_app_trigger payload (fieldsOf) accepts.
export function flatData(o, prefix = '', out = {}, depth = 0) {
  if (!o || typeof o !== 'object' || depth > 3) return out;
  for (const [k, v] of Object.entries(o)) {
    if (Object.keys(out).length >= 30) break;
    if (v === undefined) continue;
    const key = (prefix ? `${prefix}.${k}` : k).replace(/[^A-Za-z0-9_ .-]/g, '_').slice(0, 40);
    if (v !== null && typeof v === 'object') { if (!Array.isArray(v)) flatData(v, key, out, depth + 1); else if (v.length && typeof v[0] !== 'object') out[key] = clean(v.join(', '), 300); else if (v.length) flatData(v[0], key, out, depth + 1); }
    else if (key) out[key] = clean(v, 300);
  }
  return out;
}
const GENERIC_EVENT = ['event', 'type', 'eventType', 'event_type', 'triggerEvent', 'kind', 'event_name', 'webhookEvent', 'topic'];
// Pure. The app's webhook body (and lower-cased headers) -> { event_key, email, phone, name, data } or { handshake }.
export function parseAppEvent(appKey, body, headers = {}) {
  const a = APPS[appKey];
  if (!a) fail(400, 'Unknown app');
  const h = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [String(k).toLowerCase(), v]));
  const b = body && typeof body === 'object' ? body : {};
  const got = a.parse ? a.parse(b, h) : null;
  if (got?.handshake) return { handshake: got.handshake };
  let key = got?.event_key || '';
  if (!key) for (const f of GENERIC_EVENT) if (typeof b[f] === 'string' && b[f].trim()) { key = b[f]; break; }
  if (!key && appKey === 'fathom') key = 'new_meeting';
  key = String(key || 'event').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64) || 'event';
  const src = got?.data || b;
  return { event_key: key, email: got?.email || findEmail(src), phone: got?.phone || findPhone(src), name: got?.name || clean(src.name || src.full_name || '', 160), data: flatData(src) };
}

// "name=value" lines (the step's inputs) -> object. Keys are 1..60 printable characters without '='.
export function parseLines(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/).slice(0, 60)) {
    const i = line.indexOf('=');
    if (i < 1) continue;
    const k = line.slice(0, i).trim().slice(0, 60); const v = line.slice(i + 1).trim().slice(0, 5000);
    if (k && /^[^\u0000-\u001f]+$/.test(k)) out[k] = v;
  }
  return out;
}

// Pure. One documented request for app.action with the given inputs. `secret` goes into the auth header only (the Apps Script
// bridge is the one exception: a web app cannot read headers, so the shared secret travels in the JSON body to the owner's script).
export function buildRequest(appKey, actionKey, inputs, { secret, settings = {} } = {}) {
  const a = APPS[appKey];
  if (!a) fail(400, 'Unknown app');
  const act = a.actions[actionKey];
  if (!act) fail(400, `Unknown action ${clean(actionKey, 40)} for ${a.label}`);
  const s = String(secret || '');
  if (!s) fail(409, `${a.label} is not connected`);
  const all = { ...settings, ...(inputs || {}) };
  for (const [k, , req] of act.fields) if (req && !String(all[k] ?? '').trim()) fail(400, `${a.label} ${act.label}: ${k} is required`);
  for (const [k, , re] of a.settings || []) if (!re.test(String(settings[k] ?? ''))) fail(400, `${a.label}: the ${k} setting is missing or not valid${k === 'script_url' ? ' (an https://script.google.com/macros/s/.../exec address)' : ''}`);
  const named = new Set([...act.fields.map(([k]) => k), ...(a.settings || []).map(([k]) => k)]);
  const extra = act.extra ? Object.fromEntries(Object.entries(inputs || {}).filter(([k, v]) => !named.has(k) && v !== '').slice(0, 50)) : {};
  const i = Object.fromEntries(Object.entries(all).map(([k, v]) => [k, String(v ?? '').trim()]).filter(([, v]) => v !== ''));
  if (a.bridge) {
    const url = String(settings.script_url || '');
    if (!SCRIPT_URL.test(url)) fail(400, `${a.label}: the Apps Script address must be https://script.google.com/macros/s/.../exec`);
    return { method: 'POST', url, headers: { 'Content-Type': 'application/json' }, body: json({ secret: s, app: appKey, action: actionKey, inputs: { ...Object.fromEntries(act.fields.map(([k]) => [k, i[k]]).filter(([, v]) => v !== undefined)), ...extra } }) };
  }
  const base = typeof a.base === 'function' ? a.base(settings) : a.base;
  const url = `${base}${act.path ? act.path(i) : ''}`;
  if (new URL(url).origin !== new URL(base).origin) fail(400, 'That request would leave the app\'s own address');
  const headers = { ...a.auth(s), Accept: 'application/json' };
  if (a.auth(s).Accept) headers.Accept = a.auth(s).Accept;
  let body;
  if (act.method !== 'GET' && act.body) {
    body = act.body(i, extra);
    headers['Content-Type'] = act.form ? 'application/x-www-form-urlencoded' : 'application/json';
  }
  return { method: act.method, url, headers, body };
}

// A dotted path into the JSON reply ('data.gid', 'results.0.id').
export function pick(obj, path) {
  if (!path) return null;
  let v = obj;
  for (const k of String(path).split('.')) { if (v == null) return null; v = v[k]; }
  return v == null || typeof v === 'object' ? (v == null ? null : JSON.stringify(v).slice(0, 2000)) : String(v).slice(0, 2000);
}

// ---------------------------------------------------------------------------------------------- connections
const settingsOf = (row) => { try { return JSON.parse(row.settings || '{}') || {}; } catch { return {}; } };
const secretOf = (row) => { try { return unseal(JSON.parse(row.secret), binding(row.workspace_id, row.project_id, row.app_key))?.s || ''; } catch { return ''; } };
const appOf = (v) => { const k = String(v || '').trim().toLowerCase(); if (!APPS[k]) fail(400, 'Unknown app'); return k; };

export async function connectApp(scope, input = {}) {
  needOn();
  const app = appOf(input.app);
  const a = APPS[app];
  const secret = String(input.secret ?? '').trim();
  if (!secret || secret.length > 2000) fail(400, `Paste the ${a.label} secret (token or API key)`);
  const settings = {};
  for (const [k, , re] of a.settings || []) {
    const v = String(input[k] ?? input.settings?.[k] ?? '').trim();
    if (!re.test(v)) fail(400, `${a.label}: ${k} is required and must look right`);
    settings[k] = v;
  }
  const sealed = JSON.stringify(seal({ s: secret }, binding(scope.workspaceId, scope.projectId, app)));
  const mask = maskSecret(secret);
  const create = input.create_contact === true || input.create_contact === '1' || input.create_contact === 'on' ? 1 : 0;
  return tx(async (db) => {
    const have = await db.get('SELECT id, hook_token FROM crm_app_connections WHERE workspace_id=? AND project_id=? AND app_key=?', [scope.workspaceId, scope.projectId, app]);
    let id; let token;
    if (have) {
      await db.run('UPDATE crm_app_connections SET secret=?, mask=?, settings=?, create_contact=?, active=1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [sealed, mask, json(settings), create, have.id, scope.workspaceId, scope.projectId]);
      id = Number(have.id); token = have.hook_token;
    } else {
      token = crypto.randomBytes(16).toString('hex');
      const r = await db.run('INSERT INTO crm_app_connections (workspace_id, project_id, app_key, secret, mask, settings, hook_token, create_contact, created_by) VALUES (?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, app, sealed, mask, json(settings), token, create, scope.userId ?? null]);
      id = Number(r.insertId);
    }
    await activity(db, scope, 'app_connection.saved', id, a.label);
    return { id, app, label: a.label, mask, hook_path: `/hooks/apps/${token}`, hook_url: `${String(config.appUrl || '').replace(/\/$/, '')}/hooks/apps/${token}` };
  });
}

export async function listConnections(scope) {
  const rows = await q('SELECT id, app_key, mask, settings, hook_token, create_contact, active, event_count, last_event_at, sent_count, last_sent_at, (hook_secret IS NOT NULL) AS has_hook_secret, created_at, updated_at FROM crm_app_connections WHERE workspace_id=? AND project_id=? ORDER BY app_key LIMIT 50', [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ ...r, id: Number(r.id), label: APPS[r.app_key]?.label || r.app_key, settings: settingsOf(r), hook_path: `/hooks/apps/${r.hook_token}`, has_hook_secret: !!Number(r.has_hook_secret) }));
}

// The secret Asana / Notion handed over in its handshake, for the owner (Notion asks for it back). Owner / admin only (the tool checks).
export async function revealHookSecret(scope, input = {}) {
  const app = appOf(input.app);
  const row = await one('SELECT * FROM crm_app_connections WHERE workspace_id=? AND project_id=? AND app_key=?', [scope.workspaceId, scope.projectId, app]);
  if (!row || !row.hook_secret) fail(404, 'No verification value has arrived for that app yet');
  try { return { app, value: unseal(JSON.parse(row.hook_secret), hookBinding(row.workspace_id, row.project_id, app))?.s || '' }; } catch { fail(409, 'The stored value could not be opened'); }
}

export async function disconnectApp(scope, input = {}) {
  const app = appOf(input.app);
  return tx(async (db) => {
    const row = await db.get('SELECT id FROM crm_app_connections WHERE workspace_id=? AND project_id=? AND app_key=?', [scope.workspaceId, scope.projectId, app]);
    if (!row) fail(404, 'That app is not connected');
    await db.run('UPDATE crm_app_connections SET active=0, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [row.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'app_connection.disconnected', row.id, APPS[app].label);
    return { disconnected: true, app };
  });
}

// ---------------------------------------------------------------------------------------------- the public hook
// One received post. Returns { status, body, headers? } for the route; never echoes storage errors or the secret.
export async function receiveAppHook(token, body, headers = {}) {
  if (!appConnectorsOn() || !HOOK_TOKEN.test(String(token || ''))) return { status: 404, body: { error: 'not_found' } };
  const conn = await one('SELECT * FROM crm_app_connections WHERE hook_token=?', [token]);
  if (!conn || !conn.active || !APPS[conn.app_key]) return { status: 404, body: { error: 'not_found' } };
  const parsed = parseAppEvent(conn.app_key, body, headers);
  const scope = { workspaceId: conn.workspace_id, projectId: conn.project_id, userId: null };
  if (parsed.handshake) {
    if (parsed.handshake.keep) {
      const sealed = JSON.stringify(seal({ s: parsed.handshake.keep }, hookBinding(conn.workspace_id, conn.project_id, conn.app_key)));
      await q('UPDATE crm_app_connections SET hook_secret=? WHERE id=? AND workspace_id=? AND project_id=?', [sealed, conn.id, conn.workspace_id, conn.project_id]);
    }
    return { status: 200, body: parsed.handshake.body, headers: parsed.handshake.headers };
  }
  const payload = normalizeIngest('marketplace_app_trigger', { app_key: conn.app_key, event_key: parsed.event_key, data: parsed.data });
  return withFlags({ actor: `app-hook:${conn.id}` }, () => tx(async (db) => {
    let contact = await matchContact(db, scope, parsed.email, parsed.phone);
    let created = false;
    if (!contact && conn.create_contact && (parsed.email || parsed.phone)) {
      contact = await createContact(db, scope, { name: parsed.name || parsed.email || parsed.phone, email: parsed.email, phone: parsed.phone, source: APPS[conn.app_key].label.slice(0, 40) });
      created = true;
    }
    await db.run('UPDATE crm_app_connections SET event_count=event_count+1, last_event_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [conn.id, conn.workspace_id, conn.project_id]);
    const event = await raiseIngest(db, scope, 'marketplace_app_trigger', contact ? contact.id : null, { ...payload, email: parsed.email, phone: parsed.phone, connection_id: Number(conn.id) }, { name: `${conn.app_key}.${parsed.event_key}` });
    return { status: 200, body: { received: true, app: conn.app_key, event_key: parsed.event_key, contact_id: contact ? Number(contact.id) : null, contact_created: created, event, note: contact ? undefined : 'No contact matched (the event carried no known email or phone); nothing enrolled.' } };
  }));
}

// ---------------------------------------------------------------------------------------------- the workflow step
export const APP_STEP = 'app_connector';
export const APP_STEP_LABEL = 'App connector (Airtable, Asana, Calendly, HubSpot, Notion and 13 more)';
export const APP_STEP_FIELDS = [
  ['app', 'App', `select:${APP_KEYS.join('|')}`],
  ['action', 'Action (see Automation > Admin > App connectors for each app\'s actions and inputs)', 'text'],
  ['inputs', 'Inputs, one name=value per line (merge fields allowed)', 'textarea'],
  ['out', 'Save the answer as variable (the run waits for it; letters, digits, _)', 'text'],
];
export const APP_STEP_REQUIRED = ['app', 'action'];
const VAR = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
export function appStepConfigErrors(cfg, name) {
  const out = [];
  const a = APPS[cfg?.app];
  if (cfg?.app && !a) out.push(`${name}: unknown app ${clean(cfg.app, 40)}`);
  else if (a && cfg.action && !a.actions[cfg.action]) out.push(`${name}: ${a.label} has no action ${clean(cfg.action, 40)} (${Object.keys(a.actions).join(', ')})`);
  if (cfg?.out && !VAR.test(String(cfg.out))) out.push(`${name}: the variable name is letters, digits and _`);
  return out;
}

export async function runAppStep(db, scope, run, step, cfg, c, { merge, dry = false, next }) {
  const ok = (detail, extra = {}) => ({ outcome: 'ok', detail, next, ...extra });
  const skip = (detail) => ({ outcome: 'skipped', detail, next });
  if (!appConnectorsOn()) return { outcome: 'blocked', detail: 'App connector: turned off (CRM_APP_CONNECTORS)', next };
  const a = APPS[cfg.app]; const act = a?.actions?.[cfg.action];
  if (!a || !act) return skip('App connector: pick an app and one of its actions');
  const W = run.workspace_id; const P = run.project_id;
  const conn = await db.get('SELECT * FROM crm_app_connections WHERE workspace_id=? AND project_id=? AND app_key=? AND active=1', [W, P, cfg.app]);
  if (!conn) return skip(`App connector: ${a.label} is not connected in this project`);
  const wantOut = cfg.out && VAR.test(String(cfg.out));
  if (wantOut && !dry) { // second visit: the answer row
    const row = await db.get("SELECT * FROM crm_marketing_outbox WHERE workspace_id=? AND project_id=? AND run_id=? AND provider='apps' AND action='app_connector' AND payload LIKE ? AND status<>'consumed' ORDER BY id DESC LIMIT 1", [W, P, run.id, `%"step_id":${json(String(step.id))}%`]);
    if (row) {
      if (row.status === 'queued') return { outcome: 'wait', detail: `${a.label}: waiting for the answer`, next: step.id, waitUntil: new Date(Date.now() + 15000) };
      await db.run("UPDATE crm_marketing_outbox SET status='consumed' WHERE id=? AND workspace_id=? AND project_id=?", [row.id, W, P]);
      if (row.status !== 'sent') return skip(`${a.label} ${act.label}: ${row.error || row.status}`);
      let p; try { p = JSON.parse(row.payload); } catch { p = {}; }
      return ok(`${a.label} ${act.label}: answered`, { vars: { [cfg.out]: p.result?.value ?? '' } });
    }
  }
  const inputs = {};
  for (const [k, v] of Object.entries(parseLines(cfg.inputs))) inputs[k] = await merge(v);
  try { buildRequest(cfg.app, cfg.action, inputs, { secret: 'shape-check', settings: settingsOf(conn) }); } catch (e) { if (e.crm || e.statusCode) return skip(`App connector: ${e.message}`); throw e; }
  if (dry) return ok(`Would send ${act.label} to ${a.label}`);
  await outbox.queue(db, { workspaceId: W, projectId: P }, run, 'apps', 'app_connector', { app: cfg.app, action: cfg.action, step_id: String(step.id), inputs, out: wantOut ? act.out || '' : '' });
  if (wantOut) return { outcome: 'wait', detail: `${a.label} ${act.label}: sent, waiting for the answer`, next: step.id, waitUntil: new Date(Date.now() + 15000) };
  return ok(`${a.label} ${act.label}: queued; it is sent after this step commits`);
}

// The outbox job (src/crm/marketing-outbox.js sendOne, provider 'apps'). Reads the connection now, so a disconnect after queueing
// stops the send. Returns { result } on 2xx; throws with the status only (never the request, never the secret).
export const adapters = { http: (...args) => globalThis.fetch(...args) };
export async function sendAppRow(row, p) {
  if (!appConnectorsOn()) throw new Error('App connectors are off (no credentials yet: CRM_APP_CONNECTORS)');
  const conn = await one('SELECT * FROM crm_app_connections WHERE workspace_id=? AND project_id=? AND app_key=? AND active=1', [row.workspace_id, row.project_id, String(p.app || '')]);
  if (!conn) throw new Error(`${APPS[p.app]?.label || 'That app'} is not connected`);
  const secret = secretOf(conn);
  if (!secret) throw new Error('The saved secret could not be opened; connect the app again (not connected)');
  const req = buildRequest(p.app, p.action, p.inputs || {}, { secret, settings: settingsOf(conn) });
  let res;
  try { res = await adapters.http(req.url, { method: req.method, headers: req.headers, body: req.body, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) }); }
  catch (e) { throw new Error(`${APPS[p.app].label} could not be reached (${String(e?.name || 'network').slice(0, 40)})`); }
  let body = null; try { body = await res.json(); } catch { body = null; }
  const status = Number(res.status) || 0;
  if (!(status >= 200 && status < 300) || (body && Array.isArray(body.errors) && body.errors.length && /graphql/.test(req.url))) {
    throw new Error(`${APPS[p.app].label} answered ${status}${status >= 200 && status < 300 ? ' with errors' : ''}`);
  }
  await q('UPDATE crm_app_connections SET sent_count=sent_count+1, last_sent_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?', [conn.id, conn.workspace_id, conn.project_id]);
  const value = p.out ? pick(body, p.out) : null;
  const text = body ? json(body) : '';
  return { result: { status, value, reply: text.length <= RESPONSE_CAP / 4 ? body : { truncated: true } } };
}

