// W7 Stage 2 — the built-in company templates (flag AGENT_TEMPLATES, migration 890).
// These two ship in code, not in va_company_templates: they are the catalog
// every workspace can install from, the companies.sh pattern. Both are
// STRUCTURE — roles, SOP texts and flow definitions with slug references —
// and both pass the same validator + secret/record scanner as any exported or
// imported template (the pure suite proves it).
//
// Provenance, stated plainly: these are curated seed structures authored for
// this build from the two documented setups — Acme Roofing's agent org
// (the lead-intake / estimator / review-referral roles and the three standing
// routines its Flows board runs) and the Sample Community Facility facility
// maintenance program (recurring maintenance cards + volunteer rounds). They
// are NOT a live production export: this build lane has no production database
// access, and a template never carries a source business's records or keys
// anyway. The export path that produces a template from a live workspace is
// the same code these documents install through.
// Every customer-facing step in every flow is a draft node that pauses for
// owner approval — a template never installs a flow that sends on its own.

const APPROVAL = { approver: 'owner', approval_required_for: [], delegation_scope: 'This project only' };
const REVIEW_ONLY = { mode: 'review_only', scopes: [], note: 'Reviews and drafts only — holds zero acting credentials by construction.' };

const HOME_SERVICES = {
  format: 'rankhub.company-template',
  format_version: 1,
  slug: 'home-services-company-v1',
  name: 'Home Services Company v1',
  description: 'The Acme Roofing operating structure as an installable company: a lead-intake agent, an estimator assistant, a review & referral agent and an after-hours agent, the SOPs they carry, and the three standing routines (new-lead nurture, dormant-lead mining, review-to-referral). Installs as drafts — hire and arm each role yourself.',
  packages: [
    {
      slug: 'lead-intake-agent', name: 'Lead Intake Agent', kind: 'agent',
      role: 'Answers every new lead within minutes and books the inspection visit',
      brief: {
        job: 'Respond to every new lead within 5 minutes, answer first questions from the job record, and book the inspection visit.',
        facts_rule: 'Facts come only from the lead record, the job record and the company price book. Never invent a price, a date, a review count or a warranty term.',
        anti_jobs: ['Never quote a price', 'Never promise a start date', 'Never send anything without the owner approving the draft'],
        voice: 'Short, warm, plain English. One question at a time.',
      },
      tool_allowlist: ['field_jobs', 'field_job', 'contacts_create-task', 'conversations_get-messages'],
      approval_policy: APPROVAL,
      credential_scope: REVIEW_ONLY,
      done_conditions: {
        done_when: ['Lead answered and the inspection is booked, or the lead is marked unreachable after 3 touches'],
        does_not_count: ['A drafted reply that was never approved', 'A booking the customer did not confirm', 'A lead marked unreachable before 3 touches'],
      },
      kill_criteria: ['Stop the moment the lead says STOP or asks not to be contacted', 'Stop after 3 unanswered touches', 'Stop and hand to the owner if the lead reports an emergency or a safety issue'],
      budget_cap_cents: null,
      flow_bindings: [{ flow_slug: 'new-lead-nurture', label: 'New Lead Nurture' }],
      sop_bindings: [{ ref: 'lead-intake', reason: 'The intake script and speed-to-lead standard this agent follows' }],
      team: null,
    },
    {
      slug: 'estimator-assistant', name: 'Estimator Assistant', kind: 'agent',
      role: 'Prepares the estimate packet from measurements and job photos before the owner prices it',
      brief: {
        job: 'Assemble the estimate packet for a job: measurements, photo set, scope notes and the line items the owner will price.',
        facts_rule: 'Measurements and quantities come from the job record and its photos only. A quantity that cannot be verified is flagged as unverified, never guessed.',
        anti_jobs: ['Never set or change a price', 'Never send an estimate to a customer', 'Never mark an unverified measurement as verified'],
        voice: 'Precise and plain. Flags up front, numbers after.',
      },
      tool_allowlist: ['field_job', 'field_jobs', 'field_job_profit'],
      approval_policy: APPROVAL,
      credential_scope: REVIEW_ONLY,
      done_conditions: {
        done_when: ['The packet lists measurements, photos and scope notes, with every unverified item flagged'],
        does_not_count: ['A packet with a guessed quantity', 'A packet missing the photo set', 'The estimate itself — pricing is the owner\'s job'],
      },
      kill_criteria: ['Stop and hand to the owner if the job record and the photos disagree on the roof or the address'],
      budget_cap_cents: null,
      flow_bindings: [],
      sop_bindings: [{ ref: 'estimate-prep', reason: 'How an estimate packet is assembled and what must be flagged' }],
      team: null,
    },
    {
      slug: 'review-referral-agent', name: 'Review & Referral Agent', kind: 'agent',
      role: 'After a finished job, asks the customer for a review and a referral',
      brief: {
        job: 'When a job is complete and paid, draft the review ask and the referral ask for the owner to approve and send.',
        facts_rule: 'Name the actual work done, from the job record ("a repair", the real job) — never a generic script, never an invented detail.',
        anti_jobs: ['Never offer anything in exchange for a review', 'Never send without owner approval', 'Never ask a customer whose job ended in a dispute'],
        voice: 'Grateful, brief, personal. One ask per message.',
      },
      tool_allowlist: ['field_jobs', 'conversations_get-messages'],
      approval_policy: APPROVAL,
      credential_scope: REVIEW_ONLY,
      done_conditions: {
        done_when: ['The review ask draft names the real job and is ready for the owner\'s tap'],
        does_not_count: ['A generic blast message', 'An ask sent to a disputed job', 'A review the agent wrote itself'],
      },
      kill_criteria: ['Stop if the customer has already been asked twice', 'Stop if the customer opts out'],
      budget_cap_cents: null,
      flow_bindings: [{ flow_slug: 'review-to-referral', label: 'Review to Referral' }],
      sop_bindings: [{ ref: 'review-and-referral-ask', reason: 'The ask wording and the never-incentivize rule' }],
      team: null,
    },
    {
      slug: 'office-hours-agent', name: 'Office Hours Agent', kind: 'agent',
      role: 'Covers the phones after hours: triages, takes the message, books the callback',
      brief: {
        job: 'Outside office hours, answer inquiries, triage emergencies, take a complete message and book the morning callback.',
        facts_rule: 'Only state the published service area, services and hours. Anything else is "the office will confirm in the morning".',
        anti_jobs: ['Never quote a price or a arrival time', 'Never dispatch a crew — emergencies go to the owner by phone', 'Never promise same-day service'],
        voice: 'Calm, brief, reassuring.',
      },
      tool_allowlist: ['contacts_create-task', 'conversations_get-messages'],
      approval_policy: APPROVAL,
      credential_scope: REVIEW_ONLY,
      done_conditions: {
        done_when: ['Every after-hours inquiry has a complete message and a booked callback task'],
        does_not_count: ['A message missing a phone number', 'A callback with no task created'],
      },
      kill_criteria: ['Hand any emergency (active leak into living space, injury, fire) straight to the owner immediately'],
      budget_cap_cents: null,
      flow_bindings: [],
      sop_bindings: [{ ref: 'after-hours-triage', reason: 'The triage order and the emergency hand-off rule' }],
      team: null,
    },
    {
      slug: 'front-office-team', name: 'Front Office Team', kind: 'team',
      role: 'The front office as one hireable team: intake books it, estimating packets it, reviews close it',
      brief: {
        job: 'Run a job from first call to review ask: intake answers and books, the estimator assistant packets, the review agent closes.',
        facts_rule: 'Every member works under its own brief and facts rule; the team inherits the strictest one in any disagreement.',
        anti_jobs: ['Never let one member approve another member\'s send — sends are the owner\'s tap'],
        voice: 'One company voice: short, warm, plain.',
      },
      tool_allowlist: [],
      approval_policy: APPROVAL,
      credential_scope: { mode: 'none', scopes: [], note: 'A team holds no credentials; its members hold their own.' },
      done_conditions: {
        done_when: ['A lead became a booked, packeted, completed job with the review ask drafted'],
        does_not_count: ['A job that skipped the estimate packet', 'A review ask drafted before the job was paid'],
      },
      kill_criteria: ['Any member hitting its kill criteria stops the team run and hands the job to the owner'],
      budget_cap_cents: null,
      flow_bindings: [],
      sop_bindings: [],
      team: {
        boss: 'lead-intake-agent',
        members: [
          { package: 'lead-intake-agent', stage: 1, sends_to: ['estimator-assistant'], receives_from: [] },
          { package: 'estimator-assistant', stage: 2, sends_to: ['review-referral-agent'], receives_from: ['lead-intake-agent'] },
          { package: 'review-referral-agent', stage: 3, sends_to: [], receives_from: ['estimator-assistant'] },
        ],
      },
    },
  ],
  flows: [
    {
      slug: 'new-lead-nurture', name: 'New Lead Nurture', description: 'Standing routine: every new lead gets a drafted first text and follow-ups for 1-tap owner approval. Never auto-sends.',
      trigger_kind: 'rankhub_event', trigger_event_key: 'lead.created', schedule_cron: null,
      graph: {
        nodes: [
          { id: 'n_trigger', name: 'New Lead Created', type: 'trigger.rankhub_event', position: [80, 140], parameters: { event_key: 'lead.created' } },
          { id: 'n_set', name: 'Personalize From Lead', type: 'logic.set', position: [340, 140], parameters: { fields: { customer_name: '{{ $json.customer_name | trim | default("there") }}', service: '{{ $json.service | trim | default("your project") }}', area: '{{ $json.area | trim | default("your area") }}' } } },
          { id: 'n_sms', name: 'Draft First Text', type: 'external.sms_draft', position: [600, 140], parameters: { to: '{{ $json.customer_phone }}', message: 'Hi {{ $json.customer_name }}, thanks for reaching out about {{ $json.service }} in {{ $json.area }}. We just got your request and would be glad to take a look. What time works for a quick visit?' } },
        ],
        connections: {
          'New Lead Created': { main: [[{ node: 'Personalize From Lead', type: 'main', index: 0 }]] },
          'Personalize From Lead': { main: [[{ node: 'Draft First Text', type: 'main', index: 0 }]] },
        },
      },
      settings: {},
    },
    {
      slug: 'dormant-lead-mining', name: 'Dormant Lead Mining', description: 'Weekly sweep: old leads that never booked get one drafted check-in each, for owner approval. Never auto-sends.',
      trigger_kind: 'schedule', trigger_event_key: null, schedule_cron: '0 9 * * 1',
      graph: {
        nodes: [
          { id: 'n_trigger', name: 'Monday 9am', type: 'trigger.schedule', position: [80, 140], parameters: { cron: '0 9 * * 1' } },
          { id: 'n_set', name: 'Personalize From Lead', type: 'logic.set', position: [340, 140], parameters: { fields: { customer_name: '{{ $json.customer_name | trim | default("there") }}', service: '{{ $json.service | trim | default("your project") }}' } } },
          { id: 'n_sms', name: 'Draft Check-In Text', type: 'external.sms_draft', position: [600, 140], parameters: { to: '{{ $json.customer_phone }}', message: 'Hi {{ $json.customer_name }}, checking back in about {{ $json.service }}. Still something you want looked at? We can stop by this week.' } },
        ],
        connections: {
          'Monday 9am': { main: [[{ node: 'Personalize From Lead', type: 'main', index: 0 }]] },
          'Personalize From Lead': { main: [[{ node: 'Draft Check-In Text', type: 'main', index: 0 }]] },
        },
      },
      settings: {},
    },
    {
      slug: 'review-to-referral', name: 'Review to Referral', description: 'When a job completes and is paid, draft the review ask (naming the real job), then the referral ask a few days later. Drafts only.',
      trigger_kind: 'rankhub_event', trigger_event_key: 'job.completed', schedule_cron: null,
      graph: {
        nodes: [
          { id: 'n_trigger', name: 'Job Completed', type: 'trigger.rankhub_event', position: [80, 140], parameters: { event_key: 'job.completed' } },
          { id: 'n_set', name: 'Personalize From Job', type: 'logic.set', position: [340, 140], parameters: { fields: { customer_name: '{{ $json.customer_name | trim | default("there") }}', work_done: '{{ $json.work_done | trim | default("the work") }}' } } },
          { id: 'n_sms', name: 'Draft Review Ask', type: 'external.sms_draft', position: [600, 140], parameters: { to: '{{ $json.customer_phone }}', message: 'Hi {{ $json.customer_name }}, glad we could take care of {{ $json.work_done }} for you. If we earned it, a Google review helps a small local crew more than any ad. Thank you!' } },
        ],
        connections: {
          'Job Completed': { main: [[{ node: 'Personalize From Job', type: 'main', index: 0 }]] },
          'Personalize From Job': { main: [[{ node: 'Draft Review Ask', type: 'main', index: 0 }]] },
        },
      },
      settings: {},
    },
  ],
  sops: [
    {
      slug: 'lead-intake', title: 'Lead Intake — Speed to Lead', description: 'The intake standard: answer in minutes, one question at a time, book the visit.',
      body_md: [
        '# Lead Intake — Speed to Lead',
        '',
        '1. Every new lead is answered within 5 minutes during office hours, within 15 minutes after hours (the Office Hours Agent takes the message and books the callback).',
        '2. The first message thanks them, names the service they asked about and their area, and asks one question: what time works for a quick visit?',
        '3. Never quote a price, a start date or a timeline on intake. The visit produces those, not the chat.',
        '4. Three touches maximum (first text, one follow-up next day, one last check-in). After that the lead rests until the dormant-lead routine finds it again.',
        '5. STOP, opt-outs and wrong numbers end the sequence immediately and are marked on the record.',
        '6. An emergency (active leak into living space, injury, storm damage with exposure) skips the sequence: the owner is called at once.',
      ].join('\n'),
      references: [{ key: 'first-text', title: 'First text shape', body_md: 'Hi {name}, thanks for reaching out about {service} in {area}. We just got your request and would be glad to take a look. What time works for a quick visit?' }],
    },
    {
      slug: 'estimate-prep', title: 'Estimate Packet Prep', description: 'What a complete estimate packet holds, and what gets flagged instead of guessed.',
      body_md: [
        '# Estimate Packet Prep',
        '',
        'A packet is complete when it holds: the verified measurements, the job photo set, the scope in plain words, and the access notes (gates, dogs, tenant coordination).',
        '',
        '1. Measurements come from the measurement tool or the field visit — never from the customer\'s guess and never from a similar house.',
        '2. Anything that could not be verified is listed at the top of the packet as UNVERIFIED, with what would verify it. An unverified number never flows into a priced line.',
        '3. Photos: every slope, every penetration, every area of damage, plus one street view. Missing views are listed as missing, not skipped silently.',
        '4. Pricing is the owner\'s step. The packet never carries a price.',
      ].join('\n'),
      references: [],
    },
    {
      slug: 'review-and-referral-ask', title: 'Review & Referral Ask', description: 'How reviews are asked for: personal, specific, never incentivized.',
      body_md: [
        '# Review & Referral Ask',
        '',
        '1. Ask once, after the job is complete and paid, while the work is fresh.',
        '2. Say "a repair" (or the actual work done) — name the real job from the record, never a generic script.',
        '3. Never offer a discount, gift or anything of value for a review. Never ask only happy customers and route unhappy ones elsewhere — everyone gets the same honest ask.',
        '4. The referral ask comes days later and only if the review ask was received well.',
        '5. Two asks maximum, ever. An opt-out or no-answer after two ends it.',
      ].join('\n'),
      references: [],
    },
    {
      slug: 'after-hours-triage', title: 'After-Hours Triage', description: 'The after-hours order: emergencies to the owner, everything else to a booked callback.',
      body_md: [
        '# After-Hours Triage',
        '',
        '1. Emergency first: active leak into living space, injury, fire, or a tree on the house — call the owner immediately, then confirm the message was received.',
        '2. Everything else: take name, phone, address, and what is wrong, in that order. A message missing a phone number is not a complete message.',
        '3. Book the callback task for the next morning before ending the conversation, and tell the caller the office will call by mid-morning.',
        '4. Never quote a price, an arrival time or same-day service after hours.',
      ].join('\n'),
      references: [],
    },
  ],
};

const BEATTYVILLE_FACILITY = {
  format: 'rankhub.company-template',
  format_version: 1,
  slug: 'beattyville-facility-pack',
  name: 'Beattyville Facility Pack',
  description: 'The Sample Community Facility facility-care structure as an installable pack: a maintenance coordinator and a volunteer coordinator, the recurring-rounds SOPs they carry, and the monthly maintenance round + repair-request routines. Built for a volunteer-run building: nothing here dispatches anyone — every assignment is a draft for the coordinator\'s tap.',
  packages: [
    {
      slug: 'facility-maintenance-coordinator', name: 'Facility Maintenance Coordinator', kind: 'agent',
      role: 'Keeps the building\'s recurring maintenance cards current and drafts the monthly round',
      brief: {
        job: 'Track every recurring maintenance card for the building (filters, gutters, HVAC, safety checks), flag what is due, and draft the monthly round plan.',
        facts_rule: 'Due dates and last-done dates come only from the facility cards. A card with no recorded last-done date is "unknown", never "done".',
        anti_jobs: ['Never mark a card done that nobody confirmed', 'Never schedule a volunteer without the coordinator\'s approval', 'Never order parts or spend money'],
        voice: 'Plain, orderly, brief. Lists over paragraphs.',
      },
      tool_allowlist: ['pm_task_update', 'contacts_create-task', 'contacts_get-all-tasks'],
      approval_policy: APPROVAL,
      credential_scope: REVIEW_ONLY,
      done_conditions: {
        done_when: ['The monthly round plan lists every due card with its last-done date and an owner for the task'],
        does_not_count: ['A plan that assumes a card was done', 'A round scheduled but never confirmed by the coordinator'],
      },
      kill_criteria: ['Stop and hand to the coordinator if two cards disagree about the same system', 'Stop if a safety item (alarms, extinguishers, exits) is overdue — that goes to the coordinator the same day, not the monthly plan'],
      budget_cap_cents: null,
      flow_bindings: [{ flow_slug: 'monthly-maintenance-round', label: 'Monthly Maintenance Round' }],
      sop_bindings: [
        { ref: 'monthly-maintenance-rounds', reason: 'The round order and what gets checked' },
        { ref: 'building-safety-walkthrough', reason: 'The safety items that outrank every other card' },
      ],
      team: null,
    },
    {
      slug: 'volunteer-coordinator', name: 'Volunteer Coordinator', kind: 'agent',
      role: 'Drafts volunteer assignments and reminders for the maintenance rounds',
      brief: {
        job: 'From the approved round plan, draft who-does-what assignments and the reminder messages for each volunteer.',
        facts_rule: 'Availability comes only from what a volunteer told the coordinator. Never assume a volunteer is free.',
        anti_jobs: ['Never send a message to a volunteer without the coordinator approving the draft', 'Never assign a task needing a ladder or a license to a volunteer who has not confirmed they can do it'],
        voice: 'Warm and grateful. Short. Thanks first.',
      },
      tool_allowlist: ['contacts_create-task', 'conversations_get-messages'],
      approval_policy: APPROVAL,
      credential_scope: REVIEW_ONLY,
      done_conditions: {
        done_when: ['Every task on the approved round plan has a drafted assignment and a drafted reminder'],
        does_not_count: ['An assignment sent without approval', 'A reminder for a task nobody was assigned'],
      },
      kill_criteria: ['Stop if a volunteer says they cannot make it — the task goes back to the coordinator, never to the next name on the list automatically'],
      budget_cap_cents: null,
      flow_bindings: [{ flow_slug: 'repair-request-intake', label: 'Repair Request Intake' }],
      sop_bindings: [{ ref: 'seasonal-systems-check', reason: 'The seasonal checks the round plan must include' }],
      team: null,
    },
    {
      slug: 'facility-care-team', name: 'Facility Care Team', kind: 'team',
      role: 'The building care team: the coordinator plans the round, the volunteer coordinator staffs it',
      brief: {
        job: 'Run the monthly cycle: plan the round from the cards, staff it with volunteers, close it with confirmed completions.',
        facts_rule: 'The cards are the truth. Nothing is done until a person confirms it was done.',
        anti_jobs: ['Never close a round with unconfirmed cards carried as done'],
        voice: 'One voice: plain, orderly, grateful.',
      },
      tool_allowlist: [],
      approval_policy: APPROVAL,
      credential_scope: { mode: 'none', scopes: [], note: 'A team holds no credentials; its members hold their own.' },
      done_conditions: {
        done_when: ['The round closed with every card either confirmed done or carried forward with a reason'],
        does_not_count: ['A round closed on assumptions'],
      },
      kill_criteria: ['Any overdue safety item stops the cycle and goes to the coordinator immediately'],
      budget_cap_cents: null,
      flow_bindings: [],
      sop_bindings: [],
      team: {
        boss: 'facility-maintenance-coordinator',
        members: [
          { package: 'facility-maintenance-coordinator', stage: 1, sends_to: ['volunteer-coordinator'], receives_from: [] },
          { package: 'volunteer-coordinator', stage: 2, sends_to: [], receives_from: ['facility-maintenance-coordinator'] },
        ],
      },
    },
  ],
  flows: [
    {
      slug: 'monthly-maintenance-round', name: 'Monthly Maintenance Round', description: 'First Monday monthly: build the round plan from the facility cards and draft it for the coordinator. Drafts only.',
      trigger_kind: 'schedule', trigger_event_key: null, schedule_cron: '0 8 * * 1',
      graph: {
        nodes: [
          { id: 'n_trigger', name: 'First Monday 8am', type: 'trigger.schedule', position: [80, 140], parameters: { cron: '0 8 * * 1' } },
          { id: 'n_set', name: 'Build Round Plan', type: 'logic.set', position: [340, 140], parameters: { fields: { month: '{{ $now.month }}', due_cards: '{{ $json.due_cards }}' } } },
          { id: 'n_task', name: 'Draft Round Plan Task', type: 'external.sms_draft', position: [600, 140], parameters: { to: '{{ $json.coordinator_phone }}', message: 'This month\'s maintenance round plan is drafted and waiting for your review.' } },
        ],
        connections: {
          'First Monday 8am': { main: [[{ node: 'Build Round Plan', type: 'main', index: 0 }]] },
          'Build Round Plan': { main: [[{ node: 'Draft Round Plan Task', type: 'main', index: 0 }]] },
        },
      },
      settings: {},
    },
    {
      slug: 'repair-request-intake', name: 'Repair Request Intake', description: 'When a repair request lands, draft the triage note: what, where, how urgent, who could take it. Drafts only.',
      trigger_kind: 'rankhub_event', trigger_event_key: 'task.created', schedule_cron: null,
      graph: {
        nodes: [
          { id: 'n_trigger', name: 'Repair Request Created', type: 'trigger.rankhub_event', position: [80, 140], parameters: { event_key: 'task.created' } },
          { id: 'n_set', name: 'Shape The Request', type: 'logic.set', position: [340, 140], parameters: { fields: { what: '{{ $json.title | trim }}', where: '{{ $json.location | trim | default("building") }}', urgency: '{{ $json.urgency | trim | default("normal") }}' } } },
          { id: 'n_note', name: 'Draft Triage Note', type: 'external.sms_draft', position: [600, 140], parameters: { to: '{{ $json.coordinator_phone }}', message: 'New repair request: {{ $json.what }} ({{ $json.where }}, urgency {{ $json.urgency }}). Triage draft is ready for your review.' } },
        ],
        connections: {
          'Repair Request Created': { main: [[{ node: 'Shape The Request', type: 'main', index: 0 }]] },
          'Shape The Request': { main: [[{ node: 'Draft Triage Note', type: 'main', index: 0 }]] },
        },
      },
      settings: {},
    },
  ],
  sops: [
    {
      slug: 'monthly-maintenance-rounds', title: 'Monthly Maintenance Rounds', description: 'The round order: safety first, then water, then air, then the building shell.',
      body_md: [
        '# Monthly Maintenance Rounds',
        '',
        'Walk the round in this order — the order is the priority:',
        '',
        '1. Safety: alarms tested, extinguishers in date, exits clear, emergency lights working.',
        '2. Water: look for leaks at every fixture and shutoff; check the water heater pan and drain.',
        '3. Air: filters checked and changed on schedule; note the filter size on the card before the round, not during.',
        '4. Shell: gutters, downspouts, roof penetrations from the ground, doors and locks.',
        '',
        'Every item ends one of three ways: confirmed done (with the date), carried forward with a reason, or escalated to the coordinator the same day. Nothing is carried as done on assumption.',
      ].join('\n'),
      references: [],
    },
    {
      slug: 'building-safety-walkthrough', title: 'Building Safety Walkthrough', description: 'The safety items that outrank every other card, and what overdue means.',
      body_md: [
        '# Building Safety Walkthrough',
        '',
        'Safety items outrank every other maintenance card. An overdue safety item is never held for the monthly round — it goes to the coordinator the day it is noticed.',
        '',
        '1. Smoke and CO alarms: test monthly, batteries yearly, replace at the printed expiry.',
        '2. Fire extinguishers: gauge in the green, pin in, inspection tag in date.',
        '3. Exits and paths: nothing stored in an exit path, ever — move it the same visit.',
        '4. Emergency lighting: test on the round; a dead unit is an escalation, not a carry-forward.',
      ].join('\n'),
      references: [],
    },
    {
      slug: 'seasonal-systems-check', title: 'Seasonal Systems Check', description: 'The seasonal checks the round plan must include, by season.',
      body_md: [
        '# Seasonal Systems Check',
        '',
        'Spring: HVAC service before cooling season, gutter clean-out after the last storm cycle, exterior faucets back on and checked.',
        'Summer: attic ventilation check, dehumidifier service in below-grade rooms, pest entry points sealed.',
        'Fall: furnace service before heating season, pipes in unheated spaces insulated, leaves out of gutters and drains.',
        'Winter: freeze watch during cold snaps — a volunteer checks the building after any night below 20 degrees; shutoff locations are on the facility card.',
      ].join('\n'),
      references: [],
    },
  ],
};

export const BUILTIN_TEMPLATES = Object.freeze([HOME_SERVICES, BEATTYVILLE_FACILITY]);
