// Executors for the workflow steps added in GHL parity wave 2, lane 9. workflows.js owns the engine loop and calls
// runExtra() from executeStep for every type listed in EXTRA_TYPES; the settings each step offers (EXTRA_FIELDS), the
// settings it needs before publishing (EXTRA_REQUIRED) and its publish-time checks live here so workflows.js stays small.
//
// A step returns the same shape executeStep always did: { outcome, detail, next, waitUntil? } plus, new in this lane,
//   vars        outputs later steps read as {{var.name}}
//   ctx         values merged into the run's context (find_opportunity sets opportunity_id)
//   setContact / setCompany   the run carries on with that contact / company (Create Contact, Find Contact, Find Company)
// With dry=true (Test workflow) nothing is written and nothing leaves; the step says what it would have done.
import crypto from 'node:crypto';
import { enqueue } from '../jobs.js';
import { config } from '../config.js';
import { activity, createContact, deleteContactRow } from './store.js';
import { emailOf, digitsOf, matchContact } from './inbound-hooks.js';
import { WEBHOOK_JOB, webhookBody } from './webhooks.js';
import { changeScore } from './engagement.js';
import { setType as setContactType } from './contact-profile.js'; // W1.1: the Set Contact Type step
import { emitEvent } from './events.js';
import { runW42Step } from './workflow-w42.js';
import * as T from './workflow-tools.js';
import { runUserCode, parseInputs, CODE_MAX_CHARS } from './workflow-code.js';
import * as outbox from './marketing-outbox.js';
import * as mk from '../integrations/marketing.js';

const sel = (arr) => `select:${arr.join('|')}`;
const OUT = ['out', 'Save result as variable (letters, digits, _)', 'text'];

export const EXTRA_FIELDS = {
  // ---- Internal tools ----
  text_formatter: [['op', 'What to do', sel(T.TEXT_OPS)], ['input', 'Text (merge fields and {{var.x}} allowed)', 'textarea'], ['a', 'First value (find, separator, start, or text to add)', 'text'], ['b', 'Second value (replace with, which part, or end)', 'text'], OUT],
  number_formatter: [['op', 'What to do', sel(T.NUMBER_OPS)], ['input', 'Number or phone (merge fields allowed)', 'text'], ['places', 'Decimal places', 'number'], ['currency', 'Currency code (default USD)', 'text'], ['min', 'Smallest (random)', 'text'], ['max', 'Largest (random)', 'text'], OUT],
  date_time_formatter: [['op', 'What to do', sel(T.DATE_OPS)], ['input', 'Date (YYYY-MM-DD, MM/DD/YYYY, a date-time, or now)', 'text'], ['format', 'Output format (YYYY-MM-DD, MMM D, h:mm A ...)', 'text'], ['amount', 'Amount (add / subtract)', 'text'], ['unit', 'Unit', sel(['minutes', 'hours', 'days', 'weeks', 'months', 'years'])], ['other', 'Other date (difference / compare)', 'text'], OUT],
  math_operation: [['op', 'Operation', sel(T.MATH_OPS)], ['a', 'First number (or a date for add_days / add_hours)', 'text'], ['b', 'Second number', 'text'], ['places', 'Round to decimal places', 'number'], OUT],
  array_formatter: [['op', 'What to do', sel(T.ARRAY_OPS)], ['input', 'List (comma separated, a JSON list, or {{var.x}})', 'textarea'], ['a', 'First value (separator, position, key name, or text)', 'text'], ['b', 'Second value (match value or end)', 'text'], OUT],
  goal_event: [['event', 'Jump here when this happens', sel(T.GOAL_EVENTS)], ['filter', 'Only when (one pair, like tag=paid or form_id=12; empty = any)', 'text']],
  split_a_b: [['percent_a', 'Send this share down path A (0 to 100)', 'number'], ['then', 'Path A, go to step', 'step'], ['else', 'Path B, go to step', 'step']],
  drip_mode: [['batch', 'Let this many contacts through', 'number'], ['every_amount', 'Every', 'number'], ['every_unit', 'Unit', sel(['minutes', 'hours', 'days'])]],
  custom_code: [['code', 'JavaScript (reads inputs, contact, vars, trigger; must return an object)', 'textarea'], ['inputs', 'Inputs, one name=value per line (merge fields allowed)', 'textarea'], OUT],
  custom_code_ai: [['prompt', 'Describe what the code should do', 'textarea'], ['code', 'JavaScript (written by the AI helper, edit before saving)', 'textarea'], ['inputs', 'Inputs, one name=value per line (merge fields allowed)', 'textarea'], OUT],
  marketplace_action: [['action_id', 'App action', 'marketplace'], ['inputs', 'Inputs, one name=value per line (merge fields allowed)', 'textarea']],
  // ---- Contact ----
  create_contact: [['name', 'Name (merge fields allowed)', 'text'], ['email', 'Email', 'text'], ['phone', 'Phone', 'text'], ['company', 'Company', 'text'], ['source', 'Source (default workflow)', 'text'], ['if_exists', 'If the email is already a contact', sel(['use_existing', 'update_empty_fields'])], ['switch', 'Carry on with this contact', sel(['no', 'yes'])], ['out', 'Save the contact id as variable', 'text']],
  find_contact: [['by', 'Look up by', sel(['email', 'phone', 'name', 'id'])], ['value', 'Value (merge fields allowed)', 'text'], ['switch', 'Carry on with the contact found', sel(['no', 'yes'])], ['if_missing', 'If nobody is found', sel(['continue', 'end'])], ['out', 'Save the contact id as variable', 'text']],
  edit_conversation: [['channel', 'Conversation', sel(['all', 'sms', 'email', 'chat'])], ['action', 'Do', sel(['mark_read', 'mark_unread', 'archive', 'unarchive'])]],
  copy_contact: [['project_id', 'Copy to project', 'project'], ['out', 'Save the new contact id as variable', 'text']],
  delete_contact: [],
  modify_contact_engagement_score: [['mode', 'Change', sel(['add', 'subtract', 'set'])], ['amount', 'Points', 'number']],
  set_contact_type: [['type', 'Contact type (Customer, Insurance, Supplier, Vendor, Crew lead or one you added)', 'text']],
  add_remove_contact_followers: [['mode', 'Do', sel(['add', 'remove', 'clear'])], ['user_id', 'Team member', 'user']],
  log_external_call: [['direction', 'Direction', sel(['outbound', 'inbound'])], ['duration_minutes', 'Length in minutes', 'number'], ['disposition_id', 'Outcome (number from Calls, optional)', 'number'], ['note', 'Note (merge fields allowed)', 'textarea']],
  find_custom_object_record_find_company: [['by', 'Find', sel(['name', 'domain', 'phone', 'id', 'contact_company', 'custom_record'])], ['value', 'Value (merge fields allowed; not needed for contact_company)', 'text'], ['record_type', 'Record type key (when finding a custom record, like property)', 'text'], ['record_field', 'Match on this field key (empty = the record name)', 'text'], ['switch', 'Carry on with this company', sel(['no', 'yes'])], ['if_missing', 'If none is found', sel(['continue', 'end'])], ['out', 'Save the company id as variable', 'text']],
  update_company_or_associated_contact: [['apply_to', 'Update', sel(['company', 'associated_contact'])], ['field', 'Field (name, domain, phone, address, a custom field key; contacts also name, phone, email, company)', 'text'], ['value', 'Value (merge fields allowed)', 'text']],
  // ---- Opportunities, appointments ----
  find_opportunity: [['which', 'Find the', sel(['latest', 'earliest'])], ['status', 'With status', sel(['any', 'open', 'won', 'lost'])], ['if_missing', 'If none is found', sel(['continue', 'end'])], ['out', 'Save the opportunity id as variable', 'text']],
  generate_one_time_booking_link: [['calendar_id', 'Calendar', 'calendar'], ['expires_days', 'Link works for (days, default 14)', 'number'], ['out', 'Save the link as variable', 'text']],
  // W3.1 D-A2-101 / D-A2-030
  book_appointment: [['calendar_id', 'Calendar', 'calendar'], ['after_days', 'Start looking this many days from now (0 = as soon as possible)', 'number'], ['window', 'Time of day', sel(['any', 'morning', 'afternoon'])], ['title', 'Appointment title (optional)', 'text'], ['out', 'Save the appointment id as variable (optional)', 'text']],
  create_appointment_note: [['body', 'Note (merge fields allowed)', 'textarea']],
  // ---- Send data, marketing ----
  google_sheets: [['op', 'Do', sel(['append', 'update', 'lookup', 'append_many', 'update_many', 'lookup_many', 'delete_row'])], ['spreadsheet_id', 'Spreadsheet id (from its web address)', 'text'], ['tab', 'Tab name', 'text'], ['match_column', 'Column to match on (letter, default A)', 'text'], ['match_value', 'Match value (update / lookup / delete by match; merge fields allowed)', 'text'], ['values', 'Row values separated by | (merge fields allowed)', 'textarea'], ['rows', 'Append many: one row per line, values separated by | (needs CRM_WORKFLOW_SHEETS_OPS)', 'textarea'], ['updates', 'Update many: one per line as match => value1|value2 (needs CRM_WORKFLOW_SHEETS_OPS)', 'textarea'], ['match_values', 'Look up many: one match value per line (needs CRM_WORKFLOW_SHEETS_OPS)', 'textarea'], ['row_number', 'Delete row: the row number (the header is row 1; needs CRM_WORKFLOW_SHEETS_OPS)', 'number'], ['limit', 'Look up many: at most this many rows (default 10)', 'number'], ['out', 'Save the lookup answer as variable', 'text']],
  // Batch R1 D-A3-052 / D-A3-055
  verify_email: [['out', 'Save the verdict (valid or invalid) as variable', 'text'], ['then', 'If valid, go to step', 'step'], ['else', 'If not valid, go to step', 'step']],
  generate_audit_report: [['out_url', 'Save the report link as variable', 'text'], ['out_score', 'Save the health score as variable', 'text']],
  add_to_google_analytics: [['event_name', 'Event name (letters, digits, _)', 'text'], ['param_value', 'Value to send with it (optional)', 'text']],
  add_to_google_adwords: [['gclid_field', 'Contact field holding the Google click id (default gclid)', 'text'], ['value_cents', 'Conversion value in cents (optional)', 'number']],
  add_to_custom_audience_facebook: [['audience_id', 'Audience id', 'text']],
  remove_from_custom_audience_facebook: [['audience_id', 'Audience id', 'text']],
  facebook_conversion_api: [['event_name', 'Event name (Lead, Purchase, ...)', 'text'], ['value', 'Value (optional)', 'text'], ['currency', 'Currency code (default USD)', 'text']],
};
export const EXTRA_REQUIRED = {
  text_formatter: ['op', 'input', 'out'], number_formatter: ['op', 'out'], date_time_formatter: ['op', 'input', 'out'], math_operation: ['op', 'a', 'b', 'out'], array_formatter: ['op', 'input', 'out'],
  goal_event: ['event'], split_a_b: ['percent_a'], drip_mode: ['batch', 'every_amount'], custom_code: ['code', 'out'], custom_code_ai: ['code', 'out'], marketplace_action: ['action_id'],
  find_contact: ['by', 'value'], edit_conversation: ['action'], copy_contact: ['project_id'], modify_contact_engagement_score: ['mode', 'amount'], set_contact_type: ['type'], add_remove_contact_followers: ['mode'],
  find_custom_object_record_find_company: ['by'], update_company_or_associated_contact: ['apply_to', 'field'], generate_one_time_booking_link: ['calendar_id', 'out'], book_appointment: ['calendar_id'], create_appointment_note: ['body'],
  google_sheets: ['op', 'spreadsheet_id', 'tab'], add_to_google_analytics: ['event_name'], add_to_custom_audience_facebook: ['audience_id'], remove_from_custom_audience_facebook: ['audience_id'], facebook_conversion_api: ['event_name'],
};
export const EXTRA_NUMERIC = ['project_id', 'calendar_id', 'percent_a', 'batch', 'every_amount', 'expires_days', 'disposition_id', 'value_cents', 'duration_minutes', 'places', 'action_id', 'after_days'];
export const EXTRA_TYPES = new Set(Object.keys(EXTRA_FIELDS));
// Steps that reach a provider: counted by the premium meter when they run.
export const PREMIUM = new Set(['app_connector', 'webhook_custom_webhook', 'google_sheets', 'send_slack_message', 'marketplace_action', 'add_to_google_analytics', 'add_to_google_adwords', 'add_to_custom_audience_facebook', 'remove_from_custom_audience_facebook', 'facebook_conversion_api', 'custom_code', 'custom_code_ai']);
// Steps that talk to the customer: the workflow's time window holds them outside open hours.
export const COMM_EXTRA = new Set(['draft_sms', 'draft_email', 'send_review_request', 'send_invoice', 'send_estimate', 'send_receipt', 'send_documents_and_contracts', 'send_slack_message', 'call', 'voicemail_ringless_drop', 'messenger', 'instagram_dm', 'gmb_messaging', 'facebook_interactive_messenger', 'instagram_interactive_messenger', 'reply_in_comments', 'whatsapp', 'send_live_chat_message', 'conversation_ai']);

const intIn = (v, lo, hi, dflt) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : dflt; };
const blank = (v) => v == null || String(v).trim() === '';
const FORMATTERS = { text_formatter: 'text', number_formatter: 'number', date_time_formatter: 'date', math_operation: 'math', array_formatter: 'array' };

// Publish-time checks beyond "this setting is empty". Returns messages; `name` is "Step 3 (Label)".
export function extraConfigErrors(step, name) {
  const cfg = step.config || {}; const errs = [];
  if (cfg.out && !T.VAR_NAME.test(String(cfg.out))) errs.push(`${name}: the variable name uses lowercase letters, digits and _ and starts with a letter`);
  if (step.type === 'split_a_b' && !blank(cfg.percent_a) && Number(cfg.percent_a) > 100) errs.push(`${name}: the share is 0 to 100`);
  if (step.type === 'drip_mode') {
    if (!blank(cfg.batch) && Number(cfg.batch) < 1) errs.push(`${name}: let at least 1 contact through`);
    if (!blank(cfg.every_amount) && Number(cfg.every_amount) < 1) errs.push(`${name}: the interval must be at least 1`);
  }
  if (step.type === 'goal_event' && !blank(cfg.filter)) {
    const f = T.parseGoalFilter(cfg.filter);
    if (!f) errs.push(`${name}: the filter is one pair like tag=paid`);
  }
  if (step.type === 'create_contact' && blank(cfg.name) && blank(cfg.email) && blank(cfg.phone)) errs.push(`${name}: give the new contact a name, email or phone`);
  if (step.type === 'add_remove_contact_followers' && cfg.mode !== 'clear' && blank(cfg.user_id)) errs.push(`${name}: choose the team member`);
  if (step.type === 'google_sheets') {
    if (!outbox.SHEET_ID.test(String(cfg.spreadsheet_id || '')) && !blank(cfg.spreadsheet_id)) errs.push(`${name}: the spreadsheet id looks wrong (copy it from the sheet's web address)`);
    if (!blank(cfg.match_column) && !outbox.COLUMN.test(String(cfg.match_column))) errs.push(`${name}: the match column is a letter like A or C`);
    // Batch R1 D-A3-065: the many-row operations have their own inputs (and their own flag)
    if (['append_many', 'update_many', 'lookup_many', 'delete_row'].includes(cfg.op)) {
      if (!config.crm?.workflowSheetsOps) errs.push(`${name}: ${cfg.op} needs CRM_WORKFLOW_SHEETS_OPS`);
      if (cfg.op === 'append_many' && blank(cfg.rows)) errs.push(`${name}: add the rows to append`);
      if (cfg.op === 'update_many' && blank(cfg.updates)) errs.push(`${name}: add the updates (match => values)`);
      if (cfg.op === 'lookup_many' && (blank(cfg.match_values) || blank(cfg.out))) errs.push(`${name}: a look up many needs match values and a variable name for the answer`);
      if (cfg.op === 'delete_row' && blank(cfg.row_number) && blank(cfg.match_value)) errs.push(`${name}: delete row needs a row number or a match value`);
    } else {
      if (cfg.op && cfg.op !== 'append' && blank(cfg.match_value)) errs.push(`${name}: ${cfg.op} needs a match value`);
      if (cfg.op === 'lookup' && blank(cfg.out)) errs.push(`${name}: a lookup needs a variable name for the answer`);
      if (cfg.op !== 'lookup' && cfg.op && blank(cfg.values)) errs.push(`${name}: add the row values`);
    }
  }
  if (step.type === 'custom_code' || step.type === 'custom_code_ai') {
    if (String(cfg.code || '').length > CODE_MAX_CHARS) errs.push(`${name}: the code is limited to ${CODE_MAX_CHARS} characters`);
  }
  if (['text_formatter', 'number_formatter', 'date_time_formatter', 'math_operation', 'array_formatter'].includes(step.type) && cfg.op) {
    const ops = { text_formatter: T.TEXT_OPS, number_formatter: T.NUMBER_OPS, date_time_formatter: T.DATE_OPS, math_operation: T.MATH_OPS, array_formatter: T.ARRAY_OPS }[step.type];
    if (!ops.includes(cfg.op)) errs.push(`${name}: pick one of the listed operations`);
  }
  return errs;
}
// Needs the database: a booking calendar, a marketplace action or a copy target that is not this project's is refused.
export async function extraPublishProblems(db, scope, def) {
  const out = [];
  for (const [i, s] of def.steps.entries()) {
    if (s.disabled) continue;
    const name = `Step ${i + 1} (${s.type})`; const cfg = s.config || {};
    if (s.type === 'generate_one_time_booking_link' && /^\d+$/.test(String(cfg.calendar_id || '')) && !await db.get('SELECT id FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=?', [Number(cfg.calendar_id), scope.workspaceId, scope.projectId])) out.push(`${name}: that calendar is not in this project`);
    if (s.type === 'book_appointment' && /^\d+$/.test(String(cfg.calendar_id || '')) && !await db.get('SELECT id FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [Number(cfg.calendar_id), scope.workspaceId, scope.projectId])) out.push(`${name}: that calendar is not in this project`);
    // Lane B D-A2-032 (CRM_CALENDAR_ACCESS_ALL): the person publishing must see the calendar the step books on (or links to) in full.
    else if (['book_appointment', 'generate_one_time_booking_link'].includes(s.type) && /^\d+$/.test(String(cfg.calendar_id || ''))) {
      const w32 = await import('./calendar-w32.js');
      const why = w32.accessAllOn() ? await w32.workflowCalendarProblem(db, scope, Number(cfg.calendar_id), scope.customUrl === true) : null;
      if (why) out.push(`${name}: ${why}`);
    }
    if (s.type === 'marketplace_action' && /^\d+$/.test(String(cfg.action_id || '')) && !await db.get('SELECT id FROM crm_marketplace_actions WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [Number(cfg.action_id), scope.workspaceId, scope.projectId])) out.push(`${name}: that app action is not installed or is switched off`);
    if (s.type === 'copy_contact' && /^\d+$/.test(String(cfg.project_id || '')) && !await db.get('SELECT id FROM projects WHERE id=? AND workspace_id=? AND id<>?', [Number(cfg.project_id), scope.workspaceId, scope.projectId])) out.push(`${name}: choose another project in this workspace`);
  }
  return out;
}

// ---------- shared lookups ----------
async function companyOf(db, run, c) {
  const id = run.company_id ?? c?.company_id ?? null;
  if (id == null) return null;
  return db.get('SELECT * FROM crm_companies WHERE id=? AND workspace_id=? AND project_id=?', [id, run.workspace_id, run.project_id]);
}
async function setCustomValue(db, run, object, recordId, key, value) {
  const f = await db.get('SELECT * FROM crm_custom_fields WHERE project_id=? AND workspace_id=? AND object_type=? AND field_key=? AND archived_at IS NULL', [run.project_id, run.workspace_id, object, key]);
  if (!f) return null;
  if (!value) await db.run('DELETE FROM crm_custom_field_values WHERE field_id=? AND record_id=? AND workspace_id=?', [f.id, recordId, run.workspace_id]);
  else await db.run('INSERT INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE value_text=VALUES(value_text)', [f.id, recordId, run.workspace_id, run.project_id, value]);
  return f;
}
const slim = (c) => (c ? { id: Number(c.id), name: c.name, email: c.email || '', phone: c.phone || '', company: c.company || '', source: c.source || '' } : null);

// ---------- the executor ----------
// x: { db, scope, run, step, cfg, c, dry, def, ok, merge, to, tz, ctx }
export async function runExtra(type, x) {
  const { db, scope, run, step, cfg, c, dry, ok, merge, to } = x;
  const W = run.workspace_id;
  const skip = (detail) => ({ outcome: 'skipped', detail, next: x.next });
  const blocked = (detail) => ({ outcome: 'blocked', detail, next: x.next });
  switch (type) {
    // ----- formatters -----
    case 'text_formatter': case 'number_formatter': case 'date_time_formatter': case 'math_operation': case 'array_formatter': {
      const out = String(cfg.out || '').trim();
      if (!T.VAR_NAME.test(out)) return skip('No valid variable name to save the result in');
      const m = async (v) => merge(String(v ?? ''));
      const get = async () => {
        const op = { op: cfg.op, a: await m(cfg.a), b: await m(cfg.b), places: cfg.places, format: cfg.format, amount: await m(cfg.amount), unit: cfg.unit, other: await m(cfg.other), currency: cfg.currency, min: await m(cfg.min), max: await m(cfg.max) };
        if (type === 'text_formatter') return T.textFormat(await m(cfg.input), op);
        if (type === 'number_formatter') return T.numberFormat(await m(cfg.input), op);
        if (type === 'date_time_formatter') return T.dateFormat(await m(cfg.input), op, x.tz);
        if (type === 'math_operation') return T.mathOp(op, x.tz);
        return T.arrayFormat(await m(cfg.input), op);
      };
      let value;
      try { value = await get(); } catch (e) { return skip(`${FORMATTERS[type]} formatter: ${e.message}`); }
      return { ...ok(`${out} = ${T.show(value).slice(0, 120) || '(empty)'}`), vars: { [out]: value } };
    }
    case 'goal_event': return ok(`Goal point reached (${cfg.event || 'no event'})`);
    case 'split_a_b': {
      const pathA = T.splitPath(intIn(cfg.percent_a, 0, 100, 50), run.id || 0, step.id) === 'a';
      return { outcome: 'branch', detail: `Split ${cfg.percent_a}% to A: this contact took path ${pathA ? 'A' : 'B'}`, next: to(pathA ? cfg.then : cfg.else) };
    }
    case 'drip_mode': {
      const batch = intIn(cfg.batch, 1, 100000, 1);
      const unitMs = { minutes: 60000, hours: 3600000, days: 86400000 }[cfg.every_unit] || 3600000;
      const interval = intIn(cfg.every_amount, 1, 100000, 1) * unitMs;
      if (dry) return ok(`Would let ${batch} contact(s) through every ${cfg.every_amount} ${cfg.every_unit || 'hours'}`);
      await db.run('INSERT IGNORE INTO crm_workflow_drip (workspace_id, project_id, workflow_id, step_id, window_start, released) VALUES (?,?,?,?,?,0)', [W, run.project_id, run.workflow_id, step.id, new Date('2000-01-01T00:00:00Z')]);
      const row = await db.get('SELECT * FROM crm_workflow_drip WHERE workflow_id=? AND step_id=? AND workspace_id=? FOR UPDATE', [run.workflow_id, step.id, W]);
      const d = T.dripDecide({ windowStart: new Date(row.window_start).getTime(), released: Number(row.released) }, batch, interval, Date.now());
      if (!d.release) return { outcome: 'wait', detail: `Drip: ${batch} per ${cfg.every_amount} ${cfg.every_unit || 'hours'}; held for the next release`, next: step.id, waitUntil: new Date(d.until) };
      await db.run('UPDATE crm_workflow_drip SET window_start=?, released=? WHERE id=? AND workspace_id=?', [new Date(d.state.windowStart), d.state.released, row.id, W]);
      return ok(`Released (${d.state.released} of ${batch} in this window)`);
    }
    case 'custom_code': case 'custom_code_ai': {
      if (!config.crm?.codeEnabled) return blocked('Custom code: not run, CRM_WORKFLOW_CODE_ENABLED is off on this server');
      const out = String(cfg.out || '').trim();
      if (!T.VAR_NAME.test(out)) return skip('No valid variable name to save the result in');
      if (dry) return ok('Would run the custom code in the sandbox');
      const inputs = {};
      for (const [k, v] of Object.entries(parseInputs(cfg.inputs))) inputs[k] = await merge(v);
      const r = await runUserCode({ code: cfg.code, inputs, contact: slim(c), vars: x.vars, trigger: x.trigger });
      if (!r.ok) return skip(`Custom code: ${r.error}`);
      return { ...ok(`Custom code finished; saved as ${out}`), vars: { [out]: r.value } };
    }
    // ----- contact -----
    case 'create_contact': {
      const name = (await merge(cfg.name || '')).trim().slice(0, 160);
      const email = emailOf(await merge(cfg.email || ''));
      const phoneRaw = (await merge(cfg.phone || '')).trim().slice(0, 40);
      if (!name && !email && !phoneRaw) return skip('Create contact: no name, email or phone to go on');
      const company = (await merge(cfg.company || '')).trim().slice(0, 160);
      const source = String(cfg.source || 'workflow').slice(0, 40);
      const dup = email ? await db.get('SELECT * FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=? AND deleted_at IS NULL AND merged_into_id IS NULL LIMIT 1', [run.project_id, W, email]) : null;
      if (dry) return ok(dup ? `Would use the existing contact ${dup.id}` : `Would create the contact ${name || email || phoneRaw}`);
      let contact = dup; let created = false;
      if (dup) {
        if (cfg.if_exists === 'update_empty_fields') {
          await db.run('UPDATE crm_contacts SET name=IF(name=\'\', ?, name), phone=IF(phone=\'\', ?, phone), company=IF(company=\'\', ?, company), revision=revision+1 WHERE id=? AND workspace_id=?', [name || dup.name, phoneRaw, company, dup.id, W]);
        }
      } else {
        contact = await createContact(db, { workspaceId: W, projectId: run.project_id, userId: null }, { name: name || email || phoneRaw, email, phone: phoneRaw, company, source });
        created = true;
      }
      const res = { ...ok(created ? `Contact ${contact.id} created` : `Contact ${contact.id} already existed`), vars: cfg.out && T.VAR_NAME.test(cfg.out) ? { [cfg.out]: Number(contact.id) } : undefined };
      if (cfg.switch === 'yes') res.setContact = Number(contact.id);
      return res;
    }
    case 'find_contact': {
      const value = (await merge(cfg.value || '')).trim();
      let hit = null;
      if (value) {
        if (cfg.by === 'email') { const e = emailOf(value); hit = e ? (await db.get('SELECT * FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=? AND deleted_at IS NULL AND merged_into_id IS NULL LIMIT 1', [run.project_id, W, e]) || await db.get('SELECT * FROM crm_contacts WHERE project_id=? AND workspace_id=? AND extra_emails LIKE ? AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY id LIMIT 1', [run.project_id, W, `%"${e.replace(/[\\%_]/g, '\\$&')}"%`])) : null; } // W1.1: an other email finds the contact too
        else if (cfg.by === 'phone') hit = await matchContact(db, { workspaceId: W, projectId: run.project_id }, '', digitsOf(value));
        else if (cfg.by === 'id' && /^\d+$/.test(value)) hit = await db.get('SELECT * FROM crm_contacts WHERE id=? AND project_id=? AND workspace_id=? AND deleted_at IS NULL AND merged_into_id IS NULL', [Number(value), run.project_id, W]);
        else if (cfg.by === 'name') hit = await db.get('SELECT * FROM crm_contacts WHERE project_id=? AND workspace_id=? AND LOWER(name)=LOWER(?) AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY id LIMIT 1', [run.project_id, W, value]);
      }
      if (!hit) return cfg.if_missing === 'end' ? { outcome: 'end', detail: `Find contact: nobody matches ${cfg.by} ${value.slice(0, 40)}; workflow ended`, next: '' } : skip(`Find contact: nobody matches ${cfg.by} ${value.slice(0, 40)}`);
      const res = { ...ok(`Found contact ${hit.id}${dry ? '' : ''}`), vars: cfg.out && T.VAR_NAME.test(cfg.out) ? { [cfg.out]: Number(hit.id) } : undefined };
      if (cfg.switch === 'yes') res.setContact = Number(hit.id);
      return res;
    }
    case 'edit_conversation': {
      if (!c) return skip('No contact');
      const chans = cfg.channel && cfg.channel !== 'all' ? [cfg.channel] : ['sms', 'email', 'chat'];
      const convs = await db.all(`SELECT id, last_message_id FROM crm_conversations WHERE contact_id=? AND workspace_id=? AND project_id=? AND channel IN (${chans.map(() => '?').join(',')})`, [c.id, W, run.project_id, ...chans]);
      if (!convs.length) return skip('This contact has no such conversation');
      if (dry) return ok(`Would ${cfg.action} ${convs.length} conversation(s)`);
      for (const v of convs) {
        if (cfg.action === 'mark_read') await db.run('INSERT INTO crm_conversation_reads (conversation_id, user_id, workspace_id, project_id, last_read_id) SELECT ?, u.id, ?, ?, ? FROM users u WHERE u.workspace_id=? ON DUPLICATE KEY UPDATE last_read_id=GREATEST(last_read_id, VALUES(last_read_id))', [v.id, W, run.project_id, v.last_message_id, W]);
        else if (cfg.action === 'mark_unread') await db.run('UPDATE crm_conversation_reads SET last_read_id=0 WHERE conversation_id=? AND workspace_id=?', [v.id, W]);
        else if (cfg.action === 'archive') await db.run("UPDATE crm_conversations SET status='closed' WHERE id=? AND workspace_id=?", [v.id, W]);
        else if (cfg.action === 'unarchive') await db.run("UPDATE crm_conversations SET status='open' WHERE id=? AND workspace_id=?", [v.id, W]);
      }
      return ok(`${cfg.action.replace('_', ' ')}: ${convs.length} conversation(s)`);
    }
    case 'copy_contact': {
      if (!c) return skip('No contact');
      const target = await db.get('SELECT id, name FROM projects WHERE id=? AND workspace_id=? AND id<>?', [Number(cfg.project_id) || 0, W, run.project_id]);
      if (!target) return skip('Copy contact: choose another project in this workspace');
      if (c.email && await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=? AND deleted_at IS NULL', [target.id, W, c.email])) return skip(`Copy contact: ${target.name} already has this email`);
      if (dry) return ok(`Would copy ${c.name} to ${target.name}`);
      const copy = await createContact(db, { workspaceId: W, projectId: target.id, userId: null }, { name: c.name, email: c.email || '', phone: c.phone || '', company: c.company || '', source: `copy:${c.source || 'workflow'}`.slice(0, 40) });
      await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) SELECT workspace_id, ?, tag FROM crm_contact_tags WHERE contact_id=? AND workspace_id=?', [copy.id, c.id, W]);
      return { ...ok(`Copied to ${target.name} as contact ${copy.id}`), vars: cfg.out && T.VAR_NAME.test(cfg.out) ? { [cfg.out]: Number(copy.id) } : undefined };
    }
    case 'delete_contact': {
      if (!c) return skip('No contact');
      if (dry) return ok(`Would delete ${c.name} (blocked if they have invoices, jobs or signed documents)`);
      try { await deleteContactRow(db, { workspaceId: W, projectId: run.project_id, userId: null }, c.id); } catch (e) { if (e.crm) return skip(`Delete contact: ${e.message}`); throw e; }
      return { outcome: 'end', detail: `Contact ${c.id} deleted; workflow ended`, next: '' };
    }
    case 'modify_contact_engagement_score': {
      if (!c) return skip('No contact');
      if (dry) return ok(`Would ${cfg.mode} ${cfg.amount} point(s)`);
      const r = await changeScore(db, { workspaceId: W, projectId: run.project_id, userId: null }, c.id, cfg.mode, intIn(cfg.amount, 0, 100000, 0), `Workflow ${run.workflow_id}`, { workflow_id: run.workflow_id });
      return ok(r.changed ? `Score ${r.previous} to ${r.score}` : `Score stays ${r.score}`);
    }
    case 'set_contact_type': {
      if (!c) return skip('No contact');
      const want = (await merge(cfg.type || '')).trim();
      if (dry) return ok(`Would set the contact type to ${want || '(empty)'}`);
      try {
        const r = await setContactType({ workspaceId: W, projectId: run.project_id, userId: null }, c.id, want);
        return ok(r.changed ? `Contact type is now ${r.contact_type}` : `Contact type stays ${r.contact_type}`);
      } catch (e) { if (e.crm) return skip(`Set contact type: ${e.message}`); throw e; }
    }
    case 'add_remove_contact_followers': {
      if (!c) return skip('No contact');
      const uid = Number(cfg.user_id) || 0;
      if (cfg.mode !== 'clear' && !await db.get('SELECT id FROM users WHERE id=? AND workspace_id=?', [uid, W])) return skip('That team member is not in this workspace');
      if (dry) return ok(`Would ${cfg.mode} ${cfg.mode === 'clear' ? 'all followers' : `user ${uid}`}`);
      if (cfg.mode === 'add') { const r = await db.run('INSERT IGNORE INTO crm_contact_followers (workspace_id, project_id, contact_id, user_id) VALUES (?,?,?,?)', [W, run.project_id, c.id, uid]); return ok(r.affectedRows ? `User ${uid} now follows ${c.name}` : `User ${uid} already follows ${c.name}`); }
      if (cfg.mode === 'remove') { const r = await db.run('DELETE FROM crm_contact_followers WHERE contact_id=? AND user_id=? AND workspace_id=?', [c.id, uid, W]); return ok(`${r.affectedRows} follower(s) removed`); }
      const r = await db.run('DELETE FROM crm_contact_followers WHERE contact_id=? AND workspace_id=?', [c.id, W]);
      return ok(`${r.affectedRows} follower(s) cleared`);
    }
    case 'log_external_call': {
      if (!c) return skip('No contact');
      const direction = cfg.direction === 'inbound' ? 'inbound' : 'outbound';
      const mins = Math.min(600, intIn(cfg.duration_minutes, 0, 600, 0));
      const note = (await merge(cfg.note || '')).slice(0, 1000);
      let disp = null;
      if (!blank(cfg.disposition_id)) disp = await db.get('SELECT id, label FROM crm_call_dispositions WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [Number(cfg.disposition_id) || 0, W, run.project_id]);
      if (dry) return ok(`Would log an ${direction} call of ${mins} minute(s)`);
      const r = await db.run('INSERT INTO crm_call_logs (workspace_id, project_id, contact_id, disposition_id, direction, duration_sec, note) VALUES (?,?,?,?,?,?,?)', [W, run.project_id, c.id, disp?.id ?? null, direction, mins * 60, note]);
      await activity(db, { workspaceId: W, projectId: run.project_id, userId: null }, 'call.logged', r.insertId, `${direction} call with ${c.name} (workflow)`);
      await emitEvent(db, { workspaceId: W, projectId: run.project_id, userId: null }, 'call_details', c.id, { direction, status: 'completed', outcome: disp?.label || '', duration_sec: mins * 60, workflow_id: run.workflow_id });
      return ok(`Logged an ${direction} call (${mins} min) on ${c.name}'s timeline; nothing was dialled`);
    }
    case 'find_custom_object_record_find_company': {
      if (cfg.by === 'custom_record') return runW42Step(db, scope, run, step, cfg, c, { mergeText: merge, dry, next: x.next, target: to }); // W4.2 GHL-529: a custom-object record
      const value = (await merge(cfg.value || '')).trim();
      let co = null;
      if (cfg.by === 'contact_company') co = c?.company_id ? await db.get('SELECT * FROM crm_companies WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [c.company_id, W, run.project_id]) : null;
      else if (value) {
        const col = { name: 'name', domain: 'domain', phone: 'phone' }[cfg.by];
        if (cfg.by === 'id' && /^\d+$/.test(value)) co = await db.get('SELECT * FROM crm_companies WHERE id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL', [Number(value), W, run.project_id]);
        else if (col) co = await db.get(`SELECT * FROM crm_companies WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND LOWER(${col})=LOWER(?) ORDER BY id LIMIT 1`, [W, run.project_id, cfg.by === 'domain' ? value.replace(/^https?:\/\//i, '').replace(/\/.*$/, '') : value]);
      }
      if (!co) return cfg.if_missing === 'end' ? { outcome: 'end', detail: 'Find company: none found; workflow ended', next: '' } : skip('Find company: none found');
      const res = { ...ok(`Found company ${co.name} (${co.id})`), vars: cfg.out && T.VAR_NAME.test(cfg.out) ? { [cfg.out]: Number(co.id) } : undefined };
      if (cfg.switch === 'yes') res.setCompany = Number(co.id);
      return res;
    }
    case 'update_company_or_associated_contact': {
      const field = String(cfg.field || '').trim().toLowerCase();
      const value = (await merge(cfg.value ?? '')).slice(0, 500);
      const co = await companyOf(db, run, c);
      const scope2 = { workspaceId: W, projectId: run.project_id, userId: null };
      const applyTo = cfg.apply_to ?? cfg.target; // `target` is the name a definition stored before apply_to may carry
      if (applyTo === 'company') {
        if (!co) return skip('This record has no company');
        if (dry) return ok(`Would set ${field} on ${co.name}`);
        if (['name', 'domain', 'phone', 'address'].includes(field)) {
          if (field === 'name' && !value) return skip('A company name cannot be empty');
          if (field === 'name' && await db.get('SELECT id FROM crm_companies WHERE project_id=? AND workspace_id=? AND name=? AND id<>?', [run.project_id, W, value, co.id])) return skip('Another company already uses that name');
          await db.run(`UPDATE crm_companies SET ${field}=?, revision=revision+1 WHERE id=? AND workspace_id=?`, [field === 'domain' ? value.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').toLowerCase() : value.slice(0, field === 'address' ? 300 : 190), co.id, W]);
        } else {
          const f = await setCustomValue(db, run, 'company', co.id, field.replace(/^custom\./, ''), value);
          if (!f) return skip(`No company field ${field.slice(0, 40)}`);
        }
        await emitEvent(db, scope2, 'company_changed', { companyId: co.id }, { company_id: co.id, field, workflow_id: run.workflow_id });
        return ok(`${field} updated on ${co.name}`);
      }
      // associated contact: the run's own contact, or a company's first contact
      const target = c || (co ? await db.get('SELECT * FROM crm_contacts WHERE company_id=? AND workspace_id=? AND deleted_at IS NULL AND merged_into_id IS NULL ORDER BY id LIMIT 1', [co.id, W]) : null);
      if (!target) return skip('There is no associated contact');
      if (dry) return ok(`Would set ${field} on ${target.name}`);
      if (['name', 'phone', 'company'].includes(field)) {
        if (field === 'name' && !value) return skip('Name cannot be empty');
        await db.run(`UPDATE crm_contacts SET ${field}=?, revision=revision+1 WHERE id=? AND workspace_id=?`, [value.slice(0, field === 'phone' ? 40 : 160), target.id, W]);
      } else if (field === 'email') {
        const e = emailOf(value);
        if (value && !e) return skip('That is not an email address');
        if (e && await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND workspace_id=? AND email=? AND id<>?', [run.project_id, W, e, target.id])) return skip('Another contact already uses that email');
        await db.run('UPDATE crm_contacts SET email=?, revision=revision+1 WHERE id=? AND workspace_id=?', [e || null, target.id, W]);
      } else {
        const f = await setCustomValue(db, run, 'contact', target.id, field.replace(/^custom\./, ''), value);
        if (!f) return skip(`No contact field ${field.slice(0, 40)}`);
      }
      return ok(`${field} updated on ${target.name}`);
    }
    // ----- opportunities, appointments -----
    case 'find_opportunity': {
      if (!c) return skip('No contact');
      const status = ['open', 'won', 'lost'].includes(cfg.status) ? cfg.status : null;
      const deal = await db.get(`SELECT id, status FROM crm_opportunities WHERE contact_id=? AND workspace_id=? AND project_id=? AND archived_at IS NULL${status ? ' AND status=?' : ''} ORDER BY id ${cfg.which === 'earliest' ? 'ASC' : 'DESC'} LIMIT 1`, status ? [c.id, W, run.project_id, status] : [c.id, W, run.project_id]);
      if (!deal) return cfg.if_missing === 'end' ? { outcome: 'end', detail: 'Find opportunity: none found; workflow ended', next: '' } : skip('Find opportunity: none found');
      return { ...ok(`Found opportunity ${deal.id} (${deal.status || 'open'}); later steps act on it`), ctx: { opportunity_id: Number(deal.id) }, vars: cfg.out && T.VAR_NAME.test(cfg.out) ? { [cfg.out]: Number(deal.id) } : undefined };
    }
    case 'generate_one_time_booking_link': {
      if (!c) return skip('No contact');
      const cal = await db.get('SELECT id, name FROM crm_calendars WHERE id=? AND workspace_id=? AND project_id=? AND active=1', [Number(cfg.calendar_id) || 0, W, run.project_id]);
      if (!cal) return skip('Booking link: that calendar is not active in this project');
      const out = String(cfg.out || '').trim();
      if (!T.VAR_NAME.test(out)) return skip('No valid variable name to save the link in');
      if (dry) return ok(`Would make a single-use link to ${cal.name}`);
      const token = crypto.randomBytes(16).toString('hex');
      const days = intIn(cfg.expires_days, 1, 365, 14);
      await db.run('INSERT INTO crm_booking_links (workspace_id, project_id, calendar_id, contact_id, token, expires_at) VALUES (?,?,?,?,?,?)', [W, run.project_id, cal.id, c.id, token, new Date(Date.now() + days * 86400000)]);
      return { ...ok(`Single-use link to ${cal.name} made (${days} days)`), vars: { [out]: `${config.appUrl}/b/o/${token}` } };
    }
    // ----- W3.1 appointments: book a slot, add a note -----
    case 'book_appointment': {
      if (!c) return skip('No contact');
      const w = await import('./calendar-w31.js');
      const r = await w.workflowBook(db, { workspaceId: W, projectId: run.project_id, userId: null }, run, step, c, cfg, { dry });
      if (r.skip) return skip(r.skip);
      const out = String(cfg.out || '').trim();
      return { ...ok(r.ok), ctx: { appointment_id: r.appointment_id }, vars: out && T.VAR_NAME.test(out) && r.appointment_id ? { [out]: r.appointment_id } : undefined };
    }
    case 'create_appointment_note': {
      const w = await import('./calendar-w31.js');
      const r = await w.workflowNote(db, { workspaceId: W, projectId: run.project_id, userId: null }, { appointment_id: x.trigger?.appointment_id, contact_id: c?.id }, { body: await merge(String(cfg.body || '')) }, { dry });
      return r.skip ? skip(r.skip) : ok(r.ok);
    }
    // ----- send data / marketing -----
    case 'add_to_google_analytics': case 'add_to_google_adwords': case 'add_to_custom_audience_facebook': case 'remove_from_custom_audience_facebook': case 'facebook_conversion_api': {
      if (!c) return skip('No contact');
      const why = outbox.blockedWhy(type);
      if (why) return blocked(`${type.replace(/_/g, ' ')}: not sent, ${why}`);
      let payload;
      try {
        if (type === 'add_to_google_analytics') payload = { body: mk.ga4Body({ contactId: c.id, eventName: cfg.event_name, params: cfg.param_value ? { value: await merge(cfg.param_value) } : {} }) };
        else if (type === 'facebook_conversion_api') payload = { body: mk.capiBody({ eventName: cfg.event_name, contact: c, eventId: `wf${run.workflow_id}-${run.id}-${run.seq}`, customData: cfg.value ? { value: Number(await merge(cfg.value)) || 0, currency: /^[A-Z]{3}$/.test(cfg.currency || '') ? cfg.currency : 'USD' } : {} }) };
        else if (type === 'add_to_google_adwords') {
          const key = String(cfg.gclid_field || 'gclid').toLowerCase().replace(/^custom\./, '');
          const row = await db.get("SELECT v.value_text FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id WHERE f.project_id=? AND f.workspace_id=? AND f.object_type='contact' AND f.field_key=? AND v.record_id=?", [run.project_id, W, key, c.id]);
          payload = { body: mk.adsBody({ gclid: row?.value_text, valueCents: blank(cfg.value_cents) ? null : Number(cfg.value_cents) }) };
        } else payload = { audience_id: String(cfg.audience_id), op: type === 'add_to_custom_audience_facebook' ? 'add' : 'remove', body: mk.audienceBody(c).payload };
      } catch (e) { return skip(`${type.replace(/_/g, ' ')}: ${e.message}`); }
      if (dry) return ok(`Would queue this for ${outbox.DESTINATIONS[type].provider}`);
      await outbox.queue(db, { workspaceId: W, projectId: run.project_id }, run, outbox.DESTINATIONS[type].provider, type, payload);
      return ok(`Queued for ${outbox.DESTINATIONS[type].provider}; the send happens after this step commits`);
    }
    case 'verify_email': { // Batch R1 D-A3-052: the repo's own address checks; valid and invalid take their own paths
      if (!config.crm?.workflowVerifyEmail) return blocked('Verify Email: turned off (CRM_WORKFLOW_VERIFY_EMAIL)');
      if (!c) return skip('No contact');
      const { verifyEmailVerdict } = await import('./workflow-r1.js');
      const v = await verifyEmailVerdict(c.email || '');
      if (dry) return ok(`Would check the address: ${v.verdict}`);
      const f = await db.get("SELECT id FROM crm_custom_fields WHERE project_id=? AND workspace_id=? AND object_type='contact' AND field_key='email_verification'", [run.project_id, W]);
      if (f) await db.run('INSERT INTO crm_custom_field_values (field_id, record_id, workspace_id, project_id, value_text) VALUES (?,?,?,?,?) ON DUPLICATE KEY UPDATE value_text=VALUES(value_text)', [f.id, c.id, W, run.project_id, v.verdict]);
      return { outcome: 'branch', detail: `Email is ${v.verdict}${v.reason ? `: ${v.reason}` : ''}`, next: to(v.verdict === 'valid' ? cfg.then : cfg.else), vars: cfg.out && T.VAR_NAME.test(cfg.out) ? { [cfg.out]: v.verdict } : undefined };
    }
    case 'generate_audit_report': { // Batch R1 D-A3-055: queue the site audit; the newest finished report's link and score are written back
      if (!config.crm?.workflowAuditReport) return blocked('Generate Marketing Audit Report: turned off (CRM_WORKFLOW_AUDIT_REPORT)');
      if (dry) return ok('Would queue the site audit for this project');
      await enqueue('site_audit', { key: `audit:${run.project_id}`, projectId: run.project_id, pageLimit: 25 }, { workspaceId: W, dedupe: true });
      const crawl = await db.get("SELECT id, health_score FROM crawls WHERE workspace_id=? AND project_id=? AND state='done' AND health_score IS NOT NULL ORDER BY id DESC LIMIT 1", [W, run.project_id]);
      const link = `/seo/site-audit?project=${run.project_id}`;
      const score = crawl ? String(Number(crawl.health_score)) : ''; // the column is DECIMAL: 87 reads back as '87.0' without this
      if (crawl) {
        for (const [key, val] of [['audit_report_url', link], ['audit_score', score]]) await db.run('UPDATE crm_custom_values SET value_text=? WHERE project_id=? AND workspace_id=? AND value_key=?', [val, run.project_id, W, key]);
      }
      const vars = {};
      if (cfg.out_url && T.VAR_NAME.test(cfg.out_url)) vars[cfg.out_url] = link;
      if (cfg.out_score && T.VAR_NAME.test(cfg.out_score)) vars[cfg.out_score] = score;
      return { ...ok(crawl ? `Audit queued; the newest finished report scores ${score}` : 'Audit queued; no finished report yet, the link and score land when one completes'), vars: Object.keys(vars).length ? vars : undefined };
    }
    case 'google_sheets': {
      const why = outbox.blockedWhy('google_sheets');
      if (why) return blocked(`Google Sheets: not sent, ${why}`);
      // Batch R1 D-A3-065: append many / update many / look up many / delete row (CRM_WORKFLOW_SHEETS_OPS)
      if (['append_many', 'update_many', 'lookup_many', 'delete_row'].includes(cfg.op)) {
        if (!config.crm?.workflowSheetsOps) return blocked('Google Sheets: this operation is turned off (CRM_WORKFLOW_SHEETS_OPS)');
        const op = cfg.op;
        if (dry) return ok(`Would ${op.replace(/_/g, ' ')} in the sheet`);
        if (op === 'lookup_many') { // the same two-visit pattern as lookup: queue the read, wait, then read the answer back
          const row = await db.get("SELECT * FROM crm_marketing_outbox WHERE workspace_id=? AND run_id=? AND provider='sheets' AND action='google_sheets' AND payload LIKE ? AND status<>'consumed' ORDER BY id DESC LIMIT 1", [W, run.id, `%\"step_id\":\"${step.id}\"%`]);
          if (!row) {
            const matchValues = [];
            for (const l of String(cfg.match_values || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 50)) matchValues.push(await merge(l));
            await outbox.queue(db, { workspaceId: W, projectId: run.project_id }, run, 'sheets', 'google_sheets', { op, step_id: step.id, spreadsheet_id: cfg.spreadsheet_id, tab: cfg.tab, match_column: cfg.match_column, match_values: matchValues, limit: Math.min(Math.max(Number(cfg.limit) || 10, 1), 50) });
            return { outcome: 'wait', detail: 'Google Sheets: reading the sheet', next: step.id, waitUntil: new Date(Date.now() + 20000) };
          }
          if (row.status === 'queued') return { outcome: 'wait', detail: 'Google Sheets: still reading', next: step.id, waitUntil: new Date(Date.now() + 20000) };
          await db.run("UPDATE crm_marketing_outbox SET status='consumed' WHERE id=? AND workspace_id=?", [row.id, W]);
          if (row.status !== 'sent') return skip(`Google Sheets: ${row.error || row.status}`);
          let p; try { p = JSON.parse(row.payload); } catch { p = {}; }
          const r = p.result || { found_rows: [] };
          return { ...ok(`Found ${Array.isArray(r.found_rows) ? r.found_rows.length : 0} matching row(s)`), vars: cfg.out && T.VAR_NAME.test(cfg.out) ? { [cfg.out]: r } : undefined };
        }
        if (op === 'append_many') {
          const rows = [];
          for (const l of String(cfg.rows || '').split(/\r?\n/).filter((s) => s.trim()).slice(0, 100)) rows.push(T.toArrayPipe(await merge(l)));
          if (!rows.length) return skip('Google Sheets: no rows to append');
          await outbox.queue(db, { workspaceId: W, projectId: run.project_id }, run, 'sheets', 'google_sheets', { op, step_id: step.id, spreadsheet_id: cfg.spreadsheet_id, tab: cfg.tab, rows });
          return ok(`Queued ${rows.length} row(s) to append`);
        }
        if (op === 'update_many') {
          const updates = [];
          for (const l of String(cfg.updates || '').split(/\r?\n/).filter((s) => s.trim()).slice(0, 100)) { const i = l.indexOf('=>'); if (i < 0) continue; updates.push({ match_value: await merge(l.slice(0, i).trim()), values: T.toArrayPipe(await merge(l.slice(i + 2).trim())) }); }
          if (!updates.length) return skip('Google Sheets: no updates (each line is match => value1|value2)');
          await outbox.queue(db, { workspaceId: W, projectId: run.project_id }, run, 'sheets', 'google_sheets', { op, step_id: step.id, spreadsheet_id: cfg.spreadsheet_id, tab: cfg.tab, match_column: cfg.match_column, updates });
          return ok(`Queued ${updates.length} row update(s)`);
        }
        await outbox.queue(db, { workspaceId: W, projectId: run.project_id }, run, 'sheets', 'google_sheets', { op, step_id: step.id, spreadsheet_id: cfg.spreadsheet_id, tab: cfg.tab, match_column: cfg.match_column, match_value: await merge(cfg.match_value || ''), row_number: Number(cfg.row_number) || 0 });
        return ok('Queued the row delete');
      }
      const op = ['append', 'update', 'lookup'].includes(cfg.op) ? cfg.op : 'append';
      const values = (op === 'lookup') ? [] : T.toArrayPipe(await merge(cfg.values || ''));
      if (dry) return ok(`Would ${op} a row in the sheet`);
      if (op === 'lookup') {
        // Two visits: the first queues the read and waits; the second finds the answer on the outbox row.
        const row = await db.get("SELECT * FROM crm_marketing_outbox WHERE workspace_id=? AND run_id=? AND provider='sheets' AND action='google_sheets' AND payload LIKE ? AND status<>'consumed' ORDER BY id DESC LIMIT 1", [W, run.id, `%"step_id":"${step.id}"%`]);
        if (!row) {
          await outbox.queue(db, { workspaceId: W, projectId: run.project_id }, run, 'sheets', 'google_sheets', { op, step_id: step.id, spreadsheet_id: cfg.spreadsheet_id, tab: cfg.tab, match_column: cfg.match_column, match_value: await merge(cfg.match_value || '') });
          return { outcome: 'wait', detail: 'Google Sheets: reading the sheet', next: step.id, waitUntil: new Date(Date.now() + 20000) };
        }
        if (row.status === 'queued') return { outcome: 'wait', detail: 'Google Sheets: still reading', next: step.id, waitUntil: new Date(Date.now() + 20000) };
        await db.run("UPDATE crm_marketing_outbox SET status='consumed' WHERE id=? AND workspace_id=?", [row.id, W]);
        if (row.status !== 'sent') return skip(`Google Sheets: ${row.error || row.status}`);
        let p; try { p = JSON.parse(row.payload); } catch { p = {}; }
        const r = p.result || { found: 'no' };
        return { ...ok(r.found === 'yes' ? `Found row ${r.row_number}` : 'No matching row'), vars: cfg.out && T.VAR_NAME.test(cfg.out) ? { [cfg.out]: r } : undefined };
      }
      await outbox.queue(db, { workspaceId: W, projectId: run.project_id }, run, 'sheets', 'google_sheets', { op, step_id: step.id, spreadsheet_id: cfg.spreadsheet_id, tab: cfg.tab, match_column: cfg.match_column, match_value: await merge(cfg.match_value || ''), values });
      return ok(`Queued a row ${op} for the sheet`);
    }
    case 'marketplace_action': {
      const act = await db.get('SELECT a.*, e.id AS eid FROM crm_marketplace_actions a JOIN crm_webhook_endpoints e ON e.id=a.endpoint_id AND e.workspace_id=a.workspace_id AND e.project_id=a.project_id AND e.active=1 WHERE a.id=? AND a.workspace_id=? AND a.project_id=? AND a.active=1', [Number(cfg.action_id) || 0, W, run.project_id]);
      if (!act) return skip('Marketplace action: it is switched off or its endpoint is not active');
      const inputs = {};
      for (const [k, v] of Object.entries(parseInputs(cfg.inputs))) inputs[k] = await merge(v);
      if (dry) return ok(`Would send ${act.label} to the app`);
      const body = JSON.stringify({ ...webhookBody({ event: `marketplace.${act.app_key}.${act.action_key}`, contact: c, job: null, runId: run.id }), app: act.app_key, action: act.action_key, inputs });
      const deliveryKey = `run:${run.id}:${run.seq}`;
      db.after(() => enqueue(WEBHOOK_JOB, { key: deliveryKey, endpointId: act.eid, deliveryKey, body, attempt: 1, runId: run.id, event: `marketplace.${act.app_key}.${act.action_key}`, projectId: run.project_id }, { workspaceId: W, dedupe: true }));
      return ok(`${act.label} queued to the app (signed, up to 4 attempts)`);
    }
    default: return null;
  }
}

