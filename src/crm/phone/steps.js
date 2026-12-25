// Workflow "Communication" and "IVR" actions for lane 16, kept out of src/crm/workflows.js (lane 9 owns it). workflows.js imports
// this file and dispatches to runPhoneStep() before its own switch. Every action here is gated the way a message is: it acts only
// when telephony is on, the project has the connection, and the workspace switch is ON; otherwise the step reports "blocked" with
// the reason and nothing leaves the building. A step never runs a carrier call inside the workflow transaction: calls, WhatsApp
// and Slack go out after the step commits (db.after).
import { one } from '../../db.js';
import { config } from '../../config.js';
import { renderMergeFields } from '../depth.js';
import { touch } from '../messaging.js';
import { draftText } from './messages.js';
import { placeCall } from './calls.js';
import { ringTarget } from './from-number.js'; // Batch R1 D-A3-060: ring the assigned or a named user (their profile phone)
import { sendSlack, slackReady } from './slack.js';
import { switches } from './store.js';
import { IVR_STEP_TYPES } from './ivr.js';
import * as R from './rules.js';

export const PHONE_STEP_TYPES = new Set(['call', 'voicemail_ringless_drop', 'send_slack_message', 'whatsapp', 'send_live_chat_message', ...IVR_STEP_TYPES]);

export const PHONE_STEP_FIELDS = {
  call: [['bridge_to', 'Connect me to (full number; empty = the number\'s forward-to)', 'text'], ['number_id', 'Call from number (empty = best match for the contact)', 'text'], ['detect_voicemail', 'Detect voicemail (the carrier reports a machine answer; needs CRM_WORKFLOW_CALL_OPTIONS)', 'select:|yes'], ['route_to', 'Ring (needs CRM_WORKFLOW_CALL_OPTIONS)', 'select:number|assigned|user'], ['route_user_id', 'Ring this user (when Ring = a named user)', 'user']],
  voicemail_ringless_drop: [['message', 'Message to leave if a machine answers (merge fields allowed)', 'textarea']],
  send_slack_message: [['message', 'Message (merge fields allowed)', 'textarea']],
  whatsapp: [['body', 'Message (merge fields allowed)', 'textarea'], ['template', 'Approved template to send instead (name:language, like order_update:en_US)', 'text'], ['variables', 'Template variables, one per line (merge fields allowed)', 'textarea'], ['send_at', 'Send the template at (date and time like 2026-12-01T09:00, in the workspace time zone; empty = now)', 'text'], ['interactive_buttons', 'Reply buttons, one per line, up to 3 (the message above becomes the question; each button can start its own workflow)', 'textarea'], ['wait_for_button', 'Wait for a button tap before continuing (needs CRM_WA_BUTTON_WAIT)', 'select:|yes'], ['button_routes', 'Button routes, one per line like "Yes please=s4" (the button words, then the step id it goes to)', 'textarea'], ['wait_minutes', 'Minutes to wait for a tap before carrying on (empty = a day)', 'number'], ['timeout_to', 'Step to go to when no tap comes (empty = the next step)', 'text']],
  send_live_chat_message: [['body', 'Reply in the website chat (merge fields allowed)', 'textarea']],
  play_message: [['message', 'Message to read to the caller', 'textarea'], ['audio_url', 'Audio file link (https), optional', 'text']],
  gather_input_on_call: [['prompt', 'Prompt (what the caller hears)', 'textarea'], ['routes', 'Key routes (like 1=s2,2=s3, using step ids)', 'text'], ['timeout', 'Seconds to wait for a key', 'number'], ['retries', 'Times to repeat', 'number']],
  connect_to_call: [['number', 'Forward the caller to (full number)', 'text'], ['ring_seconds', 'Ring time (seconds)', 'number']],
  end_call: [['message', 'Goodbye message', 'text']],
  record_voicemail: [['greeting', 'Greeting before the tone', 'text']],
};
export const PHONE_REQUIRED = {
  voicemail_ringless_drop: ['message'], send_slack_message: ['message'], send_live_chat_message: ['body'], // whatsapp: a message, a template or reply buttons (W2.4), checked when it runs
 
  play_message: ['message'], gather_input_on_call: ['prompt', 'routes'], connect_to_call: ['number'],
};

const OFF = { call: 'a call', voicemail_ringless_drop: 'a voicemail drop', whatsapp: 'a WhatsApp message', send_slack_message: 'a Slack message' };
// The static reason the canvas shows next to these steps (like Send SMS: they only act when the gates are open).
export function phoneBlockedReason(type, label) {
  if (['send_live_chat_message'].includes(type)) return '';
  if (IVR_STEP_TYPES.includes(type)) return `${label}: runs on a live call. Compile the workflow into a menu (Phone > Menus) and point a number at it`;
  if (type === 'send_slack_message') return `${label}: posts only when Slack is connected for this workspace`;
  return `${label}: ${OFF[type] || 'a message'} goes out only when the project's Twilio connection and the workspace switch are both on`;
}

async function channelGate(scope, channel) {
  const sw = await switches(scope.workspaceId);
  const creds = await one("SELECT 1 AS x FROM project_connections WHERE workspace_id=? AND project_id=? AND kind='twilio'", [scope.workspaceId, scope.projectId]);
  const num = await one("SELECT capabilities FROM crm_phone_numbers WHERE workspace_id=? AND project_id=? AND status='active' AND FIND_IN_SET(?, capabilities)>0 LIMIT 1", [scope.workspaceId, scope.projectId, channel === 'call' ? 'voice' : channel]);
  return R.gate(channel, { twilioEnabled: !!config.crm?.twilioEnabled, sendEnabled: !!config.crm?.sendEnabled, switches: sw, hasCreds: !!creds, hasNumber: !!num });
}

export async function runPhoneStep(db, scope, run, step, c, { dry = false, next, parseDef }) {
  const cfg = step.config || {};
  const ok = (detail) => ({ outcome: 'ok', detail, next });
  const blocked = (detail) => ({ outcome: 'blocked', detail, next });
  const W = run.workspace_id;
  const sc = { workspaceId: W, projectId: run.project_id, userId: null };
  const merged = async (t) => (await renderMergeFields(sc, String(t || ''), c.id)).slice(0, 2000);
  switch (step.type) {
    case 'call': case 'voicemail_ringless_drop': {
      const kind = step.type === 'call' ? 'bridge' : 'drop';
      const msg = kind === 'drop' ? await merged(cfg.message) : '';
      const g = await channelGate(sc, 'call');
      if (!g.on) return blocked(`Not placed: ${g.reason}`);
      if (dry) return ok(`Would ${kind === 'bridge' ? 'call' : 'leave a voicemail for'} ${c.name}`);
      // Batch R1 D-A3-060: voicemail detection on the bridge call, and routing the ring to the contact's assigned
      // user or a named user (their profile phone, the GHL-753 resolver). Off: the call is placed exactly as before.
      let bridgeTo = cfg.bridge_to; let detect = false;
      if (kind === 'bridge' && config.crm?.workflowCallOptions) {
        detect = cfg.detect_voicemail === 'yes';
        const route = ['assigned', 'user'].includes(cfg.route_to) ? cfg.route_to : 'number';
        if (route !== 'number') {
          const uid = route === 'assigned' ? (c.owner_id ?? null) : (Number(cfg.route_user_id) || null);
          const target = uid ? await ringTarget(db, sc, uid).catch(() => null) : null;
          if (target) bridgeTo = target;
        }
      }
      db.after(() => placeCall(sc, { contact_id: c.id, bridge_to: bridgeTo, number_id: cfg.number_id, message: msg }, { kind, detect }).catch(() => {}));
      return ok(`${kind === 'bridge' ? 'Call' : 'Voicemail drop'} requested for ${c.name}; it is placed after this step commits`);
    }
    case 'whatsapp': {
      const body = await merged(cfg.body);
      if (cfg.template || cfg.interactive_buttons) { // W2.4 GHL-031, D-A2-124
        if (dry) return blocked('Would draft a WhatsApp template or reply buttons; sent only when WhatsApp is live');
        const W24 = await import('../wa-w24.js');
        const vars = []; for (const l of String(cfg.variables || '').split(/\r?\n/).slice(0, 20)) vars.push(await merged(l));
        const r = await W24.workflowSend(db, sc, c, cfg, { variables: vars, body });
        if (r) {
          // Batch R2 D-A2-124: park until the customer taps one of the reply buttons (CRM_WA_BUTTON_WAIT). The tap re-enters as
          // customer_replied with channel 'whatsapp'; events.js routes it to runs waiting on 'whatsapp_button', and advance()
          // takes the tapped button's step from button_targets. A route names a button by its words or its slug.
          if (cfg.interactive_buttons && cfg.wait_for_button && config.crm?.waButtonWait) {
            const slug = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60) || 'choice'; // the same slug wa-w24.js gives a button
            const routes = {};
            for (const line of String(cfg.button_routes || '').split(/\r?\n/)) { const m = /^(.+?)\s*=\s*(\S+)$/.exec(line.trim()); if (m) routes[slug(m[1])] = m[2].slice(0, 40); }
            const targets = {};
            for (const t of String(cfg.interactive_buttons).split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 3)) { const id = slug(t); if (routes[id]) targets[id] = routes[id]; }
            const minutes = Number(cfg.wait_minutes) > 0 ? Math.min(Number(cfg.wait_minutes), 43200) : 1440;
            return { outcome: 'wait', detail: `${r.detail}; waiting for a WhatsApp button tap`, next, waitUntil: new Date(Date.now() + minutes * 60000),
              waitFor: { event: 'whatsapp_button', stepId: step.id, timeoutStep: cfg.timeout_to || '' }, ctx: { button_targets: targets } };
          }
          return { ...r, next };
        }
      }
      if (!body) return { outcome: 'skipped', detail: 'Empty message', next };
      if (dry) return blocked('Would draft a WhatsApp message; sent only when WhatsApp is live');
      await draftText(db, sc, c, 'whatsapp', body);
      return blocked('WhatsApp message drafted in the conversation; it goes out only when the send gate is open');
    }
    case 'send_live_chat_message': {
      const body = await merged(cfg.body);
      if (!body) return { outcome: 'skipped', detail: 'Empty message', next };
      const conv = await db.get("SELECT * FROM crm_conversations WHERE workspace_id=? AND project_id=? AND contact_id=? AND channel='chat'", [W, run.project_id, c.id]);
      if (!conv) return { outcome: 'skipped', detail: 'The contact has no website chat conversation', next };
      if (dry) return ok('Would reply in the website chat');
      const r = await db.run("INSERT INTO crm_messages (workspace_id, project_id, conversation_id, channel, direction, body, status, sent_at) VALUES (?,?,?,'chat','outbound',?,'sent',CURRENT_TIMESTAMP(3))", [W, run.project_id, conv.id, body]);
      await touch(db, conv, r.insertId, body);
      return ok('Replied in the website chat');
    }
    case 'send_slack_message': {
      const text = await merged(cfg.message);
      if (!await slackReady(W, run.project_id)) return blocked('Not posted: Slack is off or no Slack webhook is connected');
      if (dry) return ok('Would post a Slack message');
      db.after(() => sendSlack(W, run.project_id, text).catch(() => {}));
      return ok('Slack message posted after this step commits');
    }
    case 'play_message': case 'gather_input_on_call': case 'connect_to_call': case 'end_call': case 'record_voicemail':
    default: { // IVR steps run on a live call (compiled menu); inside a workflow run they only record that
      const ctx = parseDef(run.context);
      return ctx.call_session_id ? ok('Handled on the call') : { outcome: 'skipped', detail: 'IVR steps run on a live call; compile this workflow into a menu (Phone > Menus)', next };
    }
  }
}

// Catalog status for the rows lane 16 built. workflows.js applies these over data/workflow-catalog.json when it builds its maps, so
// the shared catalog file (lane 9 also edits it) is not touched. flag = the switch that must be on before the step does anything.
export const PHONE_CATALOG = {
  call: { flag: 'CRM_TWILIO_ENABLED' }, voicemail_ringless_drop: { flag: 'CRM_TWILIO_ENABLED' }, whatsapp: { flag: 'CRM_TWILIO_ENABLED' },
  send_slack_message: { flag: 'CRM_SLACK_ENABLED' }, send_live_chat_message: { flag: null },
  gather_input_on_call: { flag: 'CRM_TWILIO_ENABLED' }, play_message: { flag: 'CRM_TWILIO_ENABLED' }, connect_to_call: { flag: 'CRM_TWILIO_ENABLED' },
  end_call: { flag: 'CRM_TWILIO_ENABLED' }, record_voicemail: { flag: 'CRM_TWILIO_ENABLED' },
};
export const PHONE_TRIGGERS = { start_ivr_trigger: { flag: null } };
