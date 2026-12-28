// Starter Trade-Pack Workflow Templates for RankHub Flows (n8n 3.x + Wave 2)
// Guardrails:
//   - Zero invented prices (unit_price_cents: null)
//   - Ship Dark: every template lands as status='draft' with external_live_enabled=0 and human approval gates

export const STARTER_FLOW_TEMPLATES = Object.freeze([
  {
    template_key: 'roofing-lead-to-draft-estimate',
    name: 'New Lead → Draft Estimate & Owner Approval',
    trade_pack: 'roofing_restoration',
    description: 'When a new lead arrives, upsert contact on crm_contacts, create a blank-price estimate draft, and queue a 1-tap follow-up draft in Today.',
    trigger_kind: 'rankhub_event',
    trigger_event_key: 'lead.created',
    graph: {
      nodes: [
        {
          id: 'n_trigger',
          name: 'Lead Created',
          type: 'trigger.rankhub_event',
          position: [80, 140],
          parameters: { event_key: 'lead.created' },
        },
        {
          id: 'n_contact',
          name: 'Upsert Contact',
          type: 'rankhub.contact_upsert',
          position: [340, 140],
          parameters: {
            full_name: '{{ $json.customer_name | trim }}',
            phone: '{{ $json.phone | trim }}',
            email: '{{ $json.email | trim | lower }}',
            source: '{{ $json.source | default("inbound") }}',
          },
        },
        {
          id: 'n_estimate',
          name: 'Create Blank Estimate Draft',
          type: 'rankhub.estimate_draft',
          position: [600, 140],
          parameters: {
            title: 'Estimate for {{ $json.full_name | default("New Lead") }}',
            unit_price_cents: null,
          },
        },
        {
          id: 'n_approve',
          name: 'Approve Follow-Up SMS Draft',
          type: 'logic.human_approval',
          position: [860, 140],
          parameters: {
            action_kind: 'sms_draft',
            title: 'Approve intro text to {{ $json.full_name | default("Lead") }}',
            summary: 'Draft follow-up awaiting 1-tap owner approval in Today.',
            message: 'Hi {{ $json.full_name | default("there") }}, thanks for reaching out. When is a good time to look at your project?',
          },
        },
      ],
      connections: {
        'Lead Created': { main: [[{ node: 'Upsert Contact', type: 'main', index: 0 }]] },
        'Upsert Contact': { main: [[{ node: 'Create Blank Estimate Draft', type: 'main', index: 0 }]] },
        'Create Blank Estimate Draft': { main: [[{ node: 'Approve Follow-Up SMS Draft', type: 'main', index: 0 }]] },
      },
    },
  },
  {
    template_key: 'proposal-signed-to-job-kickoff',
    name: 'Proposal Signed → Job Board Kickoff',
    trade_pack: 'general_trades',
    description: 'When a proposal is signed, move the job to Approved/Scheduled on field_jobs and draft a kickoff checklist notification for owner approval.',
    trigger_kind: 'rankhub_event',
    trigger_event_key: 'proposal.signed',
    graph: {
      nodes: [
        {
          id: 'n_trigger',
          name: 'Proposal Signed',
          type: 'trigger.rankhub_event',
          position: [80, 140],
          parameters: { event_key: 'proposal.signed' },
        },
        {
          id: 'n_job',
          name: 'Move Job to Approved',
          type: 'rankhub.job_create_or_move',
          position: [340, 140],
          parameters: {
            job_id: '{{ $json.job_id }}',
            title: '{{ $json.job_title | default("Approved Job") }}',
            stage: 'approved',
          },
        },
        {
          id: 'n_email',
          name: 'Draft Kickoff Email',
          type: 'external.email_draft',
          position: [600, 140],
          parameters: {
            to: '{{ $json.customer_email }}',
            subject: 'Next steps for {{ $json.title }}',
            body: 'Thank you for approving your proposal. We will confirm your start window shortly.',
          },
        },
      ],
      connections: {
        'Proposal Signed': { main: [[{ node: 'Move Job to Approved', type: 'main', index: 0 }]] },
        'Move Job to Approved': { main: [[{ node: 'Draft Kickoff Email', type: 'main', index: 0 }]] },
      },
    },
  },
  {
    template_key: 'facility-issue-card-only-router',
    name: 'Facility Issue Report → Needs-Bid Job Router',
    trade_pack: 'facility_maintenance',
    description: 'Enforces the card-only rule: incoming facility issue reports route to a needs_bid job for the Maintenance Coordinator and never auto-dispatch outside scope.',
    trigger_kind: 'rankhub_event',
    trigger_event_key: 'facility.issue_reported',
    graph: {
      nodes: [
        {
          id: 'n_trigger',
          name: 'Facility Issue Reported',
          type: 'trigger.rankhub_event',
          position: [80, 140],
          parameters: { event_key: 'facility.issue_reported' },
        },
        {
          id: 'n_if_safety',
          name: 'Is Safety Urgent?',
          type: 'logic.if',
          position: [340, 140],
          parameters: {
            field: '{{ $json.severity | lower }}',
            operator: 'eq',
            value: 'safety',
          },
        },
        {
          id: 'n_urgent',
          name: 'Flag Coordinator Approval (Safety)',
          type: 'logic.human_approval',
          position: [620, 60],
          parameters: {
            action_kind: 'facility_safety_escalation',
            title: 'Safety issue reported: {{ $json.summary | default("Facility issue") }}',
            summary: 'Requires Maintenance Coordinator review before any on-site work.',
          },
        },
        {
          id: 'n_needs_bid',
          name: 'Create Needs-Bid Job',
          type: 'rankhub.facility_needs_bid_job',
          position: [620, 220],
          parameters: {
            title: '{{ $json.summary | default("Facility Finding") }}',
            location_note: '{{ $json.location_note | default("") }}',
          },
        },
      ],
      connections: {
        'Facility Issue Reported': { main: [[{ node: 'Is Safety Urgent?', type: 'main', index: 0 }]] },
        'Is Safety Urgent?': {
          main: [
            [{ node: 'Flag Coordinator Approval (Safety)', type: 'main', index: 0 }],
            [{ node: 'Create Needs-Bid Job', type: 'main', index: 0 }],
          ],
        },
      },
    },
  },
  {
    template_key: 'webhook-lead-intake-triage',
    name: 'Inbound Webhook → Filter & CRM Draft',
    trade_pack: 'all',
    description: 'Receives an inbound web form POST via signed webhook URL, filters out blank submissions, normalizes fields, and queues a contact + owner review.',
    trigger_kind: 'webhook',
    trigger_event_key: null,
    graph: {
      nodes: [
        {
          id: 'n_wh',
          name: 'Inbound Webhook',
          type: 'trigger.webhook',
          position: [80, 140],
          parameters: { http_method: 'POST' },
        },
        {
          id: 'n_filter',
          name: 'Has Contact Info',
          type: 'logic.filter',
          position: [340, 140],
          parameters: {
            field: '{{ $json.phone }}',
            operator: 'exists',
          },
        },
        {
          id: 'n_set',
          name: 'Normalize Lead',
          type: 'logic.set',
          position: [600, 140],
          parameters: {
            fields: {
              full_name: '{{ $json.name | trim | default("Web Lead") }}',
              phone: '{{ $json.phone | trim }}',
              received_at: '{{ $now }}',
            },
          },
        },
        {
          id: 'n_contact',
          name: 'Save Contact',
          type: 'rankhub.contact_upsert',
          position: [860, 140],
          parameters: {
            full_name: '{{ $json.full_name }}',
            phone: '{{ $json.phone }}',
            source: 'webhook',
          },
        },
      ],
      connections: {
        'Inbound Webhook': { main: [[{ node: 'Has Contact Info', type: 'main', index: 0 }]] },
        'Has Contact Info': { main: [[{ node: 'Normalize Lead', type: 'main', index: 0 }]] },
        'Normalize Lead': { main: [[{ node: 'Save Contact', type: 'main', index: 0 }]] },
      },
    },
  },
  {
    template_key: 'ai-lead-qualifier-agent-router',
    name: 'AI Lead Classifier → Confidence-Gated CRM Router',
    trade_pack: 'roofing_restoration',
    description: 'Classifies incoming leads with a dark deterministic AI classifier, pauses for 1-tap owner approval only when uncertain or high-risk, and triggers the CRM follow-up sequence.',
    trigger_kind: 'webhook',
    trigger_event_key: null,
    graph: {
      nodes: [
        {
          id: 'n_wh',
          name: 'Inbound Lead Webhook',
          type: 'trigger.webhook',
          position: [80, 140],
          parameters: {},
        },
        {
          id: 'n_classify',
          name: 'Classify Lead Intent',
          type: 'ai.structured_classifier',
          position: [320, 140],
          parameters: { categories: ['urgent', 'estimate', 'routine'] },
        },
        {
          id: 'n_gate',
          name: 'Confidence Gate',
          type: 'logic.confidence_gate',
          position: [560, 140],
          parameters: { min_confidence: 0.85, title: 'Review low-confidence or urgent lead' },
        },
        {
          id: 'n_crm',
          name: 'Trigger CRM Follow-Up',
          type: 'rankhub.crm_trigger_workflow',
          position: [800, 140],
          parameters: { crm_workflow_key: 'lead_nurture_v1' },
        },
      ],
      connections: {
        'Inbound Lead Webhook': { main: [[{ node: 'Classify Lead Intent', type: 'main', index: 0 }]] },
        'Classify Lead Intent': { main: [[{ node: 'Confidence Gate', type: 'main', index: 0 }]] },
        'Confidence Gate': { main: [[{ node: 'Trigger CRM Follow-Up', type: 'main', index: 0 }]] },
      },
    },
  },
  {
    template_key: 'daily-unpaid-invoice-nudge',
    name: 'Daily Schedule → Unpaid Invoice Follow-Up Draft',
    trade_pack: 'general_trades',
    description: 'Runs on a durable daily cron schedule (va_flow_schedules + src/jobs.js) and prepares a polite reminder email draft for 1-tap owner approval.',
    trigger_kind: 'schedule',
    trigger_event_key: null,
    graph: {
      nodes: [
        {
          id: 'n_cron',
          name: 'Daily 9AM Schedule',
          type: 'trigger.schedule',
          position: [80, 140],
          parameters: { cron_expr: '@daily' },
        },
        {
          id: 'n_email',
          name: 'Draft Reminder Email',
          type: 'external.email_draft',
          position: [340, 140],
          parameters: {
            to: '{{ $json.customer_email }}',
            subject: 'Friendly reminder: open invoice',
            body: 'Checking in on your open invoice. Let us know if you have any questions.',
          },
        },
      ],
      connections: {
        'Daily 9AM Schedule': { main: [[{ node: 'Draft Reminder Email', type: 'main', index: 0 }]] },
      },
    },
  },

  {
    template_key: 'public-intake-form-to-table',
    name: 'Hosted Intake Form -> AI Extract -> Data Table',
    description: 'Publishes a strict-CSP intake form, extracts urgency/contact fields, logs to a Data Table, and drafts an unpriced estimate.',
    trigger_kind: 'form',
    category: 'intake',
    graph: {
      nodes: [
        { id: 'f_1', name: 'Intake Form', type: 'trigger.form', position: [80, 140], parameters: {} },
        { id: 'f_2', name: 'Extract Details', type: 'ai.extract_json', position: [300, 140], parameters: { fields: ['email', 'phone', 'urgency'] } },
        { id: 'f_3', name: 'Save to Data Table', type: 'data.table_upsert', position: [520, 140], parameters: { table_key: 'intake_submissions', row_key: '{{ $json.email }}' } },
        { id: 'f_4', name: 'Draft Scope Estimate', type: 'rankhub.estimate_draft', position: [740, 140], parameters: { title: 'Site Inspection Scope', unit_price_cents: null } },
      ],
      connections: {
        'Intake Form': { main: [[{ node: 'Extract Details', type: 'main', index: 0 }]] },
        'Extract Details': { main: [[{ node: 'Save to Data Table', type: 'main', index: 0 }]] },
        'Save to Data Table': { main: [[{ node: 'Draft Scope Estimate', type: 'main', index: 0 }]] },
      },
    },
  },
  {
    // G-21 first real external workflow (2026-12-28): the rehearsal target for
    // FLOWS_EXTERNAL_LIVE_ENABLED. Ships dark like every template (draft +
    // external_live_enabled=0 on install). To enable for THIS workflow alone:
    // set the two $vars URLs to the real partner endpoints, publish, turn on
    // this workflow's external_live_enabled, and set
    // FLOWS_EXTERNAL_LIVE_ENABLED=1 (opt-in carry in deploy.py). Until the
    // $vars are set the URLs default to example.invalid, which fails honestly
    // — never a fake success. No customer send: this notifies a machine
    // endpoint the owner configures, not a person.
    template_key: 'job-event-to-external-webhook',
    name: 'Job Scheduled → External Partner Webhook + Status Check',
    trade_pack: 'general_trades',
    description: 'When a job is scheduled, POST the job event to an owner-configured external partner webhook, then GET the partner status endpoint. The first G-21 live-nodes workflow: external calls stay dark until FLOWS_EXTERNAL_LIVE_ENABLED=1 and this workflow alone is switched live.',
    trigger_kind: 'rankhub_event',
    trigger_event_key: 'job.scheduled',
    graph: {
      nodes: [
        {
          id: 'n_trigger',
          name: 'Job Scheduled',
          type: 'trigger.rankhub_event',
          position: [80, 140],
          parameters: { event_key: 'job.scheduled' },
        },
        {
          id: 'n_webhook',
          name: 'Notify Partner Webhook',
          type: 'external.webhook_out',
          position: [340, 140],
          parameters: {
            url: '{{ $vars.partner_webhook_url | default("https://example.invalid/partner-hook") }}',
            payload: { event: 'job.scheduled', job_id: '{{ $json.job_id | default("unknown") }}', status: '{{ $json.status | default("unknown") }}' },
          },
        },
        {
          id: 'n_status',
          name: 'Fetch Partner Status',
          type: 'external.http_request',
          position: [600, 140],
          parameters: {
            method: 'GET',
            url: '{{ $vars.partner_status_url | default("https://example.invalid/partner-status") }}',
          },
        },
      ],
      connections: {
        'Job Scheduled': { main: [[{ node: 'Notify Partner Webhook', type: 'main', index: 0 }]] },
        'Notify Partner Webhook': { main: [[{ node: 'Fetch Partner Status', type: 'main', index: 0 }]] },
      },
    },
  },
  {
    template_key: 'rag-knowledge-responder',
    name: 'Webhook -> AI RAG Search -> Custom JSON Reply',
    description: 'Searches a scoped Knowledge Data Table and responds directly to the webhook caller with ranked matches.',
    trigger_kind: 'webhook',
    category: 'ai',
    graph: {
      nodes: [
        { id: 'r_1', name: 'Incoming Question', type: 'trigger.webhook', position: [80, 140], parameters: {} },
        { id: 'r_2', name: 'Search Knowledge Table', type: 'ai.rag_search', position: [320, 140], parameters: { table_key: 'kb_articles', topK: 3 } },
        { id: 'r_3', name: 'Respond JSON', type: 'logic.respond_to_webhook', position: [560, 140], parameters: { statusCode: 200 } },
      ],
      connections: {
        'Incoming Question': { main: [[{ node: 'Search Knowledge Table', type: 'main', index: 0 }]] },
        'Search Knowledge Table': { main: [[{ node: 'Respond JSON', type: 'main', index: 0 }]] },
      },
    },
  },
]);

export function getStarterTemplateByKey(key) {
  return STARTER_FLOW_TEMPLATES.find((t) => t.template_key === key) || null;
}
