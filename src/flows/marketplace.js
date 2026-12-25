// RankHub Flows Wave 14: Blueprint Marketplace Catalog (12 Production Templates)
// Combines the 8 core starter templates with 4 additional enterprise/trades blueprints,
// supporting search, category filtering, and 1-click Ship-Dark draft installation.

import { STARTER_FLOW_TEMPLATES } from './templates.js';

const EXTRA_MARKETPLACE_BLUEPRINTS = Object.freeze([
  {
    template_key: 'invoice-followup-ship-dark',
    name: 'Invoice Follow-Up & Payment Reminder (Ship Dark)',
    trade_pack: 'general_trades',
    description: 'Query overdue invoice records from a Data Table, filter unpaid rows, and queue a 1-tap owner approval before drafting a polite reminder email.',
    trigger_kind: 'schedule',
    trigger_event_key: null,
    graph: {
      nodes: [
        { id: 'n_sched', name: 'Daily Invoice Check', type: 'trigger.schedule', position: [80, 140], parameters: { cron: '0 9 * * 1-5' } },
        { id: 'n_query', name: 'Query Open Invoices', type: 'data.table_query', position: [320, 140], parameters: { table_key: 'open_invoices', filter_field: 'status', filter_value: 'overdue' } },
        { id: 'n_approve', name: 'Approve Payment Reminder', type: 'logic.human_approval', position: [560, 140], parameters: { action_kind: 'email_draft', title: 'Send reminder for {{ $json.customer_name | default("Customer") }}', summary: 'Awaiting 1-tap owner approval before drafting reminder.' } },
        { id: 'n_email', name: 'Draft Reminder Email', type: 'external.email_draft', position: [800, 140], parameters: { to: '{{ $json.email }}', subject: 'Friendly payment reminder', body: 'Hi {{ $json.customer_name }}, checking in on your open invoice.' } },
      ],
      connections: {
        'Daily Invoice Check': { main: [[{ node: 'Query Open Invoices', type: 'main', index: 0 }]] },
        'Query Open Invoices': { main: [[{ node: 'Approve Payment Reminder', type: 'main', index: 0 }]] },
        'Approve Payment Reminder': { main: [[{ node: 'Draft Reminder Email', type: 'main', index: 0 }]] },
      },
    },
  },
  {
    template_key: 'reputation-review-escalation',
    name: 'Low-Rating Review Triage & Escalation Router',
    trade_pack: 'local_seo',
    description: 'Classify incoming customer reviews, route 1-3 star feedback to immediate owner approval, and log 4-5 star reviews to CRM.',
    trigger_kind: 'webhook',
    trigger_event_key: null,
    graph: {
      nodes: [
        { id: 'n_wh', name: 'Review Webhook', type: 'trigger.webhook', position: [80, 140], parameters: {} },
        { id: 'n_if', name: 'Is Low Rating', type: 'logic.if', position: [320, 140], parameters: { field: 'rating', operator: 'lte', value: 3 } },
        { id: 'n_esc', name: 'Approve Recovery Reply', type: 'logic.human_approval', position: [580, 80], parameters: { action_kind: 'review_reply', title: 'Respond to {{ $json.rating }}-star review', summary: 'Owner review required before publishing public response.' } },
        { id: 'n_crm', name: 'Log Happy Reviewer', type: 'rankhub.contact_upsert', position: [580, 220], parameters: { full_name: '{{ $json.reviewer_name | default("Customer") }}', source: 'positive_review' } },
      ],
      connections: {
        'Review Webhook': { main: [[{ node: 'Is Low Rating', type: 'main', index: 0 }]] },
        'Is Low Rating': {
          main: [
            [{ node: 'Approve Recovery Reply', type: 'main', index: 0 }],
            [{ node: 'Log Happy Reviewer', type: 'main', index: 0 }],
          ],
        },
      },
    },
  },
  {
    template_key: 'weekly-facility-inspection-digest',
    name: 'Weekly Facility Inspection Digest & CSV Export',
    trade_pack: 'facility_maintenance',
    description: 'Aggregate weekly facility inspection items, build a SHA-256 verified CSV attachment, and stage a Ship-Dark owner digest email.',
    trigger_kind: 'schedule',
    trigger_event_key: null,
    graph: {
      nodes: [
        { id: 'n_sched', name: 'Friday Digest Trigger', type: 'trigger.schedule', position: [80, 140], parameters: { cron: '0 16 * * 5' } },
        { id: 'n_csv', name: 'Build Inspection CSV', type: 'binary.create_file', position: [340, 140], parameters: { filename: 'weekly-inspections.csv', format: 'csv' } },
        { id: 'n_val', name: 'Verify CSV Integrity', type: 'binary.validate_attachment', position: [600, 140], parameters: { max_bytes: 5242880 } },
        { id: 'n_mail', name: 'Draft Owner Digest', type: 'external.email_draft', position: [860, 140], parameters: { to: '{{ $vars.owner_email | default("owner@example.com") }}', subject: 'Weekly Facility Inspection Digest', body: 'Attached is the verified weekly facility inspection CSV.' } },
      ],
      connections: {
        'Friday Digest Trigger': { main: [[{ node: 'Build Inspection CSV', type: 'main', index: 0 }]] },
        'Build Inspection CSV': { main: [[{ node: 'Verify CSV Integrity', type: 'main', index: 0 }]] },
        'Verify CSV Integrity': { main: [[{ node: 'Draft Owner Digest', type: 'main', index: 0 }]] },
      },
    },
  },
  {
    template_key: 'hmac-crm-webhook-sync',
    name: 'Verified Inbound Webhook → CRM Sync & JSON Response',
    trade_pack: 'crm_integrations',
    description: 'Normalize an inbound webhook payload, upsert the contact into RankHub CRM, and return a structured 200 JSON acknowledgement.',
    trigger_kind: 'webhook',
    trigger_event_key: null,
    graph: {
      nodes: [
        { id: 'n_wh', name: 'Inbound Lead Webhook', type: 'trigger.webhook', position: [80, 140], parameters: {} },
        { id: 'n_set', name: 'Normalize Fields', type: 'logic.set', position: [320, 140], parameters: { fields: { full_name: '{{ $json.name | trim }}', email: '{{ $json.email | trim | lower }}' } } },
        { id: 'n_crm', name: 'Upsert CRM Contact', type: 'rankhub.contact_upsert', position: [560, 140], parameters: { full_name: '{{ $json.full_name }}', email: '{{ $json.email }}', source: 'webhook_sync' } },
        { id: 'n_resp', name: 'Respond OK', type: 'logic.respond_to_webhook', position: [800, 140], parameters: { status_code: 200, body: { ok: true, synced: true } } },
      ],
      connections: {
        'Inbound Lead Webhook': { main: [[{ node: 'Normalize Fields', type: 'main', index: 0 }]] },
        'Normalize Fields': { main: [[{ node: 'Upsert CRM Contact', type: 'main', index: 0 }]] },
        'Upsert CRM Contact': { main: [[{ node: 'Respond OK', type: 'main', index: 0 }]] },
      },
    },
  },
]);

export const MARKETPLACE_BLUEPRINTS = Object.freeze([
  ...STARTER_FLOW_TEMPLATES,
  ...EXTRA_MARKETPLACE_BLUEPRINTS,
]);

export function searchMarketplace({ q = '', trade_pack = '', trigger_kind = '' } = {}) {
  const needle = String(q || '').trim().toLowerCase();
  const pack = String(trade_pack || '').trim().toLowerCase();
  const trig = String(trigger_kind || '').trim().toLowerCase();

  return MARKETPLACE_BLUEPRINTS.filter((bp) => {
    if (pack && String(bp.trade_pack || '').toLowerCase() !== pack) return false;
    if (trig && String(bp.trigger_kind || '').toLowerCase() !== trig) return false;
    if (needle) {
      const hay = `${bp.template_key} ${bp.name} ${bp.description} ${bp.trade_pack}`.toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  }).map((bp) => ({
    template_key: bp.template_key,
    name: bp.name,
    trade_pack: bp.trade_pack,
    description: bp.description,
    trigger_kind: bp.trigger_kind,
    node_count: bp.graph?.nodes?.length || 0,
  }));
}

export function getMarketplaceBlueprint(templateKey) {
  return MARKETPLACE_BLUEPRINTS.find((bp) => bp.template_key === templateKey) || null;
}
