/**
 * Beattyville Facility Maintenance Pilot Pack (RankHub Project #21)
 * Facility: Community Facility, 100 Facility Way, Sampletown, KY 40001
 * Public Page: facility.example.com
 *
 * Rules (Marcos's final spec — never soften):
 *   1. Card-only rule: volunteers perform ONLY the task card as written.
 *      Anything else found -> reported with photos/notes -> auto-creates Needs Bid job.
 *   2. Coordinator seat receives reports, scopes/bids escalations, assigns work.
 *   3. Safety gates on every card: DC-82 hazards/PPE, DC-85 JHA when risk involved,
 *      never work alone, stop if not competent/safe.
 *   4. Two-key public page: Elder Key (full scope + bid costs + assignee) vs.
 *      Volunteer Key (own jobs only, ZERO costs, ZERO inventory, ZERO history).
 *   5. Clean mobile-first blue/white design, ZERO JW logo or trademark anywhere.
 *   6. Reference folder "0_JW Do Not Touch" is strictly read-only.
 */

export const BEATTYVILLE_FACILITY = Object.freeze({
  project_id: 21,
  name: 'Sample Community Facility',
  address: '100 Facility Way, Sampletown, KY 40001',
  public_domain: 'facility.example.com',
  coordinator_role: 'Maintenance Coordinator',
  source_folder_readonly_id: 'sample-drive-folder-id-1',
  theme: { primary: '#1D4ED8', surface: '#FFFFFF', canvas: '#F8FAFC', ink: '#0F172A' },
  open_decisions: [
    'Assign 4 unassigned cards (SF3 Natural Gas & LPG, SF4 Irrigation System, SF4 Sump Pump, SF6 Appliances)',
    'Set exact due months on the 2026 Yearly Schedule grid',
    'Populate the 5 blank support documents (Volunteer List, Operations Manual, Work History, Supply List, Care/Cleaning List)',
    'Rule on Volunteer Key access: shared key + name picker vs individual sign-in',
    'Complete 4 remaining material estimates (Jobs 380–383) and re-issue Coordinator Packet v2 with 100 Facility Way address',
  ],
});

export const CARD_SAFETY_GATES = Object.freeze([
  'DC-82 reviewed for this task\'s hazards and PPE',
  'If this task involves risk: DC-85 Job Hazard Analysis reviewed; qualified volunteers only',
  'Never work alone. If you do not feel competent or safe doing any step — stop and tell the Coordinator.',
]);

export const CARD_ONLY_RULE =
  'FOUND SOMETHING ELSE? Do not fix it. Photograph it, describe it below, and report it — it becomes a separate Needs Bid job for the Coordinator.';

const CARDS_RAW = [
  ['SF1-01', 'SF1', 'Fall Cleanup', 'Alex Merritt', 'Yearly'],
  ['SF1-02', 'SF1', 'Regulatory and Safety', 'Brian Foster', 'Yearly'],
  ['SF1-03', 'SF1', 'Spring Cleanup', 'Robert Hayes', 'Yearly, spring'],
  ['SF2-01', 'SF2', 'Carpets and Mats', 'Carol Benson', null],
  ['SF2-02', 'SF2', 'Doors, Bathroom Partitions, and Windows', 'Dana Ruiz', null],
  ['SF2-03', 'SF2', 'Exterior and Structural Inspection', 'Jason Reed', null],
  ['SF2-04', 'SF2', 'Fences and Gates', 'Marcus Webb', null],
  ['SF2-05', 'SF2', 'Fire Protection', 'Paula Nash', 'Yearly'],
  ['SF2-06', 'SF2', 'Interior Chairs and Furniture', 'Sara Quinn', null],
  ['SF2-07', 'SF2', 'Interior Inspection - General', 'Karen Doyle', null],
  ['SF2-08', 'SF2', 'Pest Control Inspection', 'Thomas Rhee', null],
  ['SF2-09', 'SF2', 'Roof, Gutters, and Downspouts', 'Evan Marsh', null],
  ['SF2-10', 'SF2', 'Storage and Shed Organization', 'Katie Nolan', null],
  ['SF3-01', 'SF3', 'Drinking Fountains', 'Vera Collins', null],
  ['SF3-02', 'SF3', 'HVAC System - Quarterly', 'Daniel Brooks', 'Quarterly'],
  ['SF3-03', 'SF3', 'HVAC System - Yearly', 'Daniel Brooks', 'Yearly'],
  ['SF3-04', 'SF3', 'Natural Gas and LPG', null, null],
  ['SF3-05', 'SF3', 'Plumbing System', 'Brent Carter', null],
  ['SF3-06', 'SF3', 'Potable Water Supply', 'Vera Collins', null],
  ['SF4-01', 'SF4', 'Grading and Drainage', 'Claire Novak', null],
  ['SF4-02', 'SF4', 'Irrigation System', null, null],
  ['SF4-03', 'SF4', 'Roads, Pavement, and Walkways', 'Jason Reed', null],
  ['SF4-04', 'SF4', 'Septic and Sanitary System', 'Maintenance Coordinator', null],
  ['SF4-05', 'SF4', 'Sump Pump', null, null],
  ['SF5-01', 'SF5', 'Electrical Distribution', 'Brandon Ellis', null],
  ['SF5-02', 'SF5', 'Interior and Exterior Lighting', 'Karen Doyle', null],
  ['SF6-01', 'SF6', 'Appliances', null, null],
  ['SF6-02', 'SF6', 'Cleaning Equipment', 'Travis Boyd', null],
  ['SF6-03', 'SF6', 'Gas-Powered Small Engine Service', 'Megan Frost', null],
  ['SF6-04', 'SF6', 'Ladders and Tools', 'Laura Finch', null],
  ['SF7-01', 'SF7', 'Audio Video System', 'Alex Merritt', null],
  ['SF7-02', 'SF7', 'Office Equipment', 'Alex Merritt', null],
  ['SF7-03', 'SF7', 'Security System', 'Bonnie Cole', null],
];

export const BEATTYVILLE_TASK_CARDS_33 = Object.freeze(
  CARDS_RAW.map(([card_code, sf_group, task_name, assigned_volunteer, frequency]) => ({
    card_code,
    sf_group,
    task_name,
    assigned_volunteer,
    unassigned: assigned_volunteer === null,
    frequency,
    due_months: null,
    safety_gates: CARD_SAFETY_GATES,
    card_only_rule: CARD_ONLY_RULE,
  }))
);

export const SAFETY_LIBRARY_21 = Object.freeze([
  { num: 42, title: 'Attic Safety', drive_id: '1cwheA1m0wssex2nQF_U1Hgfzh065NdB9' },
  { num: 43, title: 'Chainsaw Safety', drive_id: '1hcbacdkcwwkPe8wlZLNEPM9luS6Vzl3J' },
  { num: 44, title: 'Hand Hygiene', drive_id: '1FOjXsdDDws52ndV42OJlKuYgbho_CvhT' },
  { num: 45, title: 'Job Hazard Analysis — FAC-JHA-01', drive_id: 'sample-drive-folder-id-3' },
  { num: 46, title: 'Stepladders', drive_id: '1qSu7wSVa9f4cXHsNkdY_4UP4nxavvyxw' },
  { num: 47, title: 'Personal Fall Protection ABCs', drive_id: '1VSVj8T875SATbcmms1LPHH0eAZxQXPiB' },
  { num: 48, title: 'Fall Arrest System', drive_id: '11_I57lA-8klgEunNqbq2RS2Vr4b2Fzs9' },
  { num: 49, title: 'Roof Anchor Points', drive_id: '10L2atrALpjmjZw1wbHju-8AYjfvyI7AJ' },
  { num: 50, title: 'Roof Repair', drive_id: '1Zbaf4793BDmX-6wuV6-Cs9CMXNPvOedr' },
  { num: 51, title: 'Protecting Body & Senses — Hearing', drive_id: '1UudADH1cA0vBA9Xu_zSCyugzjLqG5Orl' },
  { num: 52, title: 'Protect Your Eyes and Face', drive_id: '1Ga2USGG31WsIYfoNHeE1MRUbAhBKzNNf' },
  { num: 53, title: 'Protecting Body & Senses — Lungs', drive_id: '1c8oHh98AcjfC14-UQerP6jKnKQufVMnF' },
  { num: 54, title: 'Protecting Body & Senses — Hands & Feet', drive_id: '18hUfYHraGJu2oAplZnxyJ7febLBZX-O2' },
  { num: 55, title: 'Working in Attics', drive_id: '1cex_vwWBAH04l0y-9tGvFEpe9CirRU9G5j' },
  { num: 56, title: 'Lockout Energy Sources and Procedures', drive_id: '1Q8I2UhYf3hr_46FPIQoUj98nN021igRm' },
  { num: 57, title: 'Lawn Maintenance', drive_id: '1sak1zdAGeXQcG9fu-IFZkFfgie4mgrXM' },
  { num: 58, title: 'Safety While Cleaning', drive_id: '1ww6AE5X_L-4o41Sw4RJ-pGyV2wReZlM2' },
  { num: 59, title: 'Cleaning & Disinfecting', drive_id: '1xoowQkeUWvjl1x1_cUmP5E-uD8RQHywy' },
  { num: 60, title: 'Your Attitude Makes a Difference', drive_id: '1gJ9sb3yNqTsBWHDJDUSL22FQK21ahRYV' },
  { num: 61, title: 'Safety Talk', drive_id: '16ogkv07xEuTsfWl2MKmsWQ8PBtVa8PJO' },
  { num: 62, title: 'Congregation Job Hazard Analysis form, DC-85_E', drive_id: '1DYgcLEdN8XtPQufUdCzDDdt5qvAJwSMQ' },
]);

export const SUPPORT_DOCS_REFERENCE = Object.freeze({
  s111_drive_id: '1Nm6bC5rm-Ub10oFoZuEVCKJOOalCqlDY',
  excluded_files: ['S-279'],
  blank_templates: [
    'Local Volunteer List',
    'Facility Operations Manual',
    'Work History Card',
    'Supply List',
    'Recommended Care/Cleaning List',
  ],
});

export function processVolunteerReport({
  cardCode,
  volunteerName,
  completedAsWritten = true,
  stopReason = null,
  dateIso = new Date().toISOString().slice(0, 10),
  dc82Confirmed = false,
  dc85Confirmed = false,
  photoIds = [],
  extraFindings = [],
} = {}) {
  if (!cardCode || !volunteerName) throw new Error('cardCode and volunteerName are required');
  if (!dc82Confirmed) throw new Error('DC-82 safety gate confirmation is required before logging work');
  const card = BEATTYVILLE_TASK_CARDS_33.find((c) => c.card_code === cardCode);
  if (!card) throw new Error(`Unknown task card: ${cardCode}`);

  const findings = Array.isArray(extraFindings) ? extraFindings.filter((f) => f && f.description) : [];
  const needsBidJobs = findings.map((f, idx) => ({
    project_id: BEATTYVILLE_FACILITY.project_id,
    status: 'needs_bid',
    source_card_code: card.card_code,
    reported_by: volunteerName,
    reported_date: dateIso,
    title: `Needs Bid — ${card.sf_group} ${card.task_name} finding #${idx + 1}`,
    description: String(f.description).trim(),
    location_note: String(f.location || '').trim(),
    photo_ids: Array.isArray(f.photo_ids) ? f.photo_ids : photoIds,
    cost_cents: null,
    assigned_role: BEATTYVILLE_FACILITY.coordinator_role,
  }));

  const logStatus = findings.length > 0 ? 'reported-issue' : completedAsWritten ? 'completed' : 'stopped';
  const note = completedAsWritten
    ? findings.length > 0
      ? `Completed card; escalated ${findings.length} extra finding(s) as Needs Bid`
      : 'Completed card as written'
    : `Stopped: ${stopReason || 'Safety or competency check'}`;

  return {
    maintenance_log_entry: {
      date: dateIso,
      card_code: card.card_code,
      task: `${card.sf_group} · ${card.task_name}`,
      volunteer: volunteerName,
      status: logStatus,
      note,
      dc82_confirmed: true,
      dc85_confirmed: Boolean(dc85Confirmed),
      view_only: true,
    },
    needs_bid_jobs: needsBidJobs,
  };
}

// --- Public page presentation helpers (Dec 9 redesign) -----------------------
// Status buckets follow project 21's own workflow (Default, id 18) column kinds:
// kind 'open' -> Open Projects; kind 'won' in-flight -> Current Projects;
// done/lost -> History. An unknown status defaults to 'open' so a job is never hidden.
const JOB_STATUS_GROUPS = Object.freeze({
  open: ['Needs Bid', 'Bid Submitted', 'Incoming', 'Appt scheduled', 'Follow-up'],
  current: ['Sold', 'Scheduled', 'In Progress', 'Invoiced', 'Pre-production', 'Post-production'],
  history: ['Completed', 'Paid', 'Canceled', 'Unqualified'],
});

export function classifyJobStatus(status) {
  const s = String(status || '').trim();
  for (const [group, labels] of Object.entries(JOB_STATUS_GROUPS)) {
    if (labels.includes(s)) return group;
  }
  return 'open';
}

// Pill colors follow the reference layout's language (open = green, in review = blue,
// pending approval = amber); the label is always the job's real board status.
export function statusPill(status) {
  const s = String(status || '').trim();
  let tone = 'gray';
  if (s === 'Needs Bid') tone = 'green';
  else if (s === 'Bid Submitted') tone = 'amber';
  else if (['Sold', 'Scheduled', 'In Progress', 'Invoiced', 'Incoming', 'Appt scheduled', 'Follow-up', 'Pre-production', 'Post-production'].includes(s)) tone = 'blue';
  return { label: s || 'Status unknown', tone };
}

const FACILITY_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// '2026-12-06' (or a Date / ISO datetime) -> 'Dec 6, 2026'. Null when no real date.
export function formatFacilityDate(value) {
  if (!value) return null;
  const iso = value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const month = FACILITY_MONTHS[Number(m[2]) - 1];
  if (!month) return null;
  return `${month} ${Number(m[3])}, ${m[1]}`;
}

// Integer cents -> '$287.36'; whole dollars drop the cents ('$370'), like the reference cards.
export function formatFacilityMoney(cents) {
  if (!Number.isInteger(cents)) return null;
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const rem = abs % 100;
  return rem === 0 ? `${sign}$${dollars}` : `${sign}$${dollars}.${String(rem).padStart(2, '0')}`;
}

// The program's per-job safety text is one semicolon/comma-joined string; split it
// into JHA bullets on ';' and on commas that sit outside parentheses (so refs like
// "(DC-82 / #53)" stay attached to the control they belong to).
export function splitSafetyControls(text) {
  if (!text) return [];
  const parts = [];
  let depth = 0;
  let cur = '';
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if ((ch === ';' || (ch === ',' && depth === 0)) && cur.trim()) {
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    if (ch === ';' || (ch === ',' && depth === 0)) continue;
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts.map((p) => p.replace(/\.$/, '')).filter(Boolean);
}

function toIsoDate(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const s = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function pricedProgramLines(program) {
  const lines = Array.isArray(program?.lines) ? program.lines : [];
  if (!lines.length) return null;
  if (lines.some((l) => !Number.isInteger(l.unit_price_cents) || l.unit_price_cents < 0 || !Number.isFinite(l.qty))) return null;
  const mapped = lines.map((l) => ({
    description: l.description,
    quantity: l.qty,
    unit: l.unit || '',
    unit_price_cents: l.unit_price_cents,
    line_total_cents: Math.round(l.qty * l.unit_price_cents),
  }));
  const total = mapped.reduce((s, l) => s + l.line_total_cents, 0);
  return total > 0 ? { lines: mapped, total_cents: total } : null;
}

/**
 * Merge live board rows with estimate data and the facility program's own records
 * (titles, scope notes, safety controls, fallback material lines) into the enriched
 * job shape the public page renders. Pure: the route supplies the rows it read.
 * - boardJobs: field_jobs rows ({id, job_code, status, description, date_received, updated_at, customer_name})
 * - estimatesByJob: Map jobId -> { name, rcv_cents, items: [{description, quantity, unit, unit_price_cents, line_total_cents}] }
 * - programByJobId: Map jobId -> BEATTYVILLE_BACKLOG_JOBS entry
 * Materials are shown only when a priced source exists (estimate rcv > 0 with priced
 * items, else fully-priced program lines); anything else is estimate_pending — never invented.
 */
export function buildPublicJobsFromBoard({ boardJobs = [], estimatesByJob = new Map(), programByJobId = new Map() } = {}) {
  return boardJobs.map((row) => {
    const program = programByJobId.get(row.id) || null;
    const est = estimatesByJob.get(row.id) || null;
    let materials = null;
    if (est && Number.isInteger(est.rcv_cents) && est.rcv_cents > 0 && Array.isArray(est.items) && est.items.length) {
      materials = { lines: est.items, total_cents: est.rcv_cents };
    } else {
      materials = pricedProgramLines(program);
    }
    const estimateTitle = est?.name ? String(est.name).replace(/\s*-\s*Materials Estimate\s*$/i, '').trim() : '';
    return {
      id: row.id,
      job_code: row.job_code || null,
      title: program?.title || estimateTitle || row.customer_name || row.job_code || `Job ${row.id}`,
      status: row.status || '',
      requested_on: toIsoDate(row.date_received),
      updated_at: row.updated_at ? String(row.updated_at) : null,
      description: row.description ? String(row.description).trim() : null,
      assigned_volunteer: row.assigned_volunteer || null,
      estimate_cents: materials ? materials.total_cents : null,
      estimate_pending: !materials,
      scope_notes: program?.notes || null,
      safety_controls: program?.safetyControls || null,
      materials: materials ? materials.lines : null,
      materials_total_cents: materials ? materials.total_cents : null,
      photos: Array.isArray(row.photos) ? row.photos : [],
    };
  });
}

export function buildTwoKeyPublicView({
  keyRole,
  volunteerName = null,
  jobs = [],
  cards = BEATTYVILLE_TASK_CARDS_33,
  inventory = [],
  history = [],
} = {}) {
  const role = String(keyRole || '').trim().toLowerCase();
  if (role !== 'elder' && role !== 'volunteer') {
    throw new Error('Valid keyRole ("elder" or "volunteer") is required');
  }

  if (role === 'elder') {
    return {
      facility: BEATTYVILLE_FACILITY,
      access_role: 'elder',
      show_costs: true,
      show_inventory: true,
      show_history: true,
      jobs: jobs.map((j) => ({
        id: j.id,
        job_code: j.job_code || null,
        title: j.title,
        status: j.status,
        pill: statusPill(j.status),
        requested_on: j.requested_on || null,
        requested_label: formatFacilityDate(j.requested_on),
        description: j.description || null,
        assigned_volunteer: j.assigned_volunteer || null,
        estimate_cents: Number.isInteger(j.estimate_cents) ? j.estimate_cents : null,
        estimate_label: Number.isInteger(j.estimate_cents) ? formatFacilityMoney(j.estimate_cents) : null,
        estimate_pending: Boolean(j.estimate_pending),
        scope_notes: j.scope_notes || null,
        safety_controls: j.safety_controls || null,
        materials: Array.isArray(j.materials) ? j.materials : null,
        materials_total_cents: Number.isInteger(j.materials_total_cents) ? j.materials_total_cents : null,
        photos: Array.isArray(j.photos) ? j.photos : [],
      })),
      cards,
      inventory,
      history,
    };
  }

  const target = String(volunteerName || '').trim().toLowerCase();
  const ownJobs = target
    ? jobs
        .filter((j) => String(j.assigned_volunteer || '').trim().toLowerCase() === target)
        .map((j) => ({
          id: j.id,
          job_code: j.job_code || null,
          title: j.title,
          status: j.status,
          pill: statusPill(j.status),
          requested_on: j.requested_on || null,
          requested_label: formatFacilityDate(j.requested_on),
          description: j.description || null,
          assigned_volunteer: j.assigned_volunteer,
          scope_notes: j.scope_notes || null,
          safety_controls: j.safety_controls || null,
          photos: Array.isArray(j.photos) ? j.photos : [],
        }))
    : [];
  const ownCards = target
    ? cards.filter((c) => String(c.assigned_volunteer || '').trim().toLowerCase() === target)
    : [];

  return {
    facility: {
      name: BEATTYVILLE_FACILITY.name,
      address: BEATTYVILLE_FACILITY.address,
      public_domain: BEATTYVILLE_FACILITY.public_domain,
      theme: BEATTYVILLE_FACILITY.theme,
    },
    access_role: 'volunteer',
    individual_signin_decision_pending: true,
    show_costs: false,
    show_inventory: false,
    show_history: false,
    jobs: ownJobs,
    cards: ownCards,
    inventory: [],
    history: [],
  };
}

/**
 * Detail view for one job, built from an already-filtered two-key view model:
 * a job that is not in vm.jobs is not visible to this viewer, so the detail is
 * null (the route falls back to the list — no existence leak, no wider access).
 * Materials ride along only when the view shows costs (Elder Key); the Volunteer
 * detail carries scope, JHA and gallery with materials null.
 */
export function buildJobDetailView({ vm, jobId } = {}) {
  if (!vm || !Array.isArray(vm.jobs)) return null;
  const job = vm.jobs.find((j) => Number(j.id) === Number(jobId));
  if (!job) return null;
  return {
    job,
    pill: statusPill(job.status),
    group: classifyJobStatus(job.status),
    requested_label: formatFacilityDate(job.requested_on),
    scope: {
      description: job.description || null,
      notes: job.scope_notes || null,
    },
    jha: {
      controls: splitSafetyControls(job.safety_controls),
      gates: CARD_SAFETY_GATES,
      card_only_rule: CARD_ONLY_RULE,
    },
    materials: vm.show_costs && Array.isArray(job.materials) && job.materials.length
      ? { lines: job.materials, total_cents: job.materials_total_cents, total_label: formatFacilityMoney(job.materials_total_cents) }
      : null,
    estimate_pending: Boolean(job.estimate_pending),
    photos: Array.isArray(job.photos) ? job.photos : [],
  };
}

export function buildYearlyScheduleGrid({ year = 2026, cards = BEATTYVILLE_TASK_CARDS_33, completions = [] } = {}) {
  const compMap = new Map();
  for (const c of completions || []) compMap.set(`${c.card_code}:${c.month}`, true);
  return {
    year,
    archived: false,
    total_cards: cards.length,
    unassigned_count: cards.filter((c) => c.unassigned).length,
    rows: cards.map((card) => ({
      card_code: card.card_code,
      sf_group: card.sf_group,
      task_name: card.task_name,
      assigned_volunteer: card.assigned_volunteer || '(unassigned)',
      frequency: card.frequency || '—',
      months: Array.from({ length: 12 }, (_, idx) => {
        const m = idx + 1;
        return {
          month: m,
          due: Array.isArray(card.due_months) ? card.due_months.includes(m) : false,
          mark: compMap.has(`${card.card_code}:${m}`) ? 'X' : '',
        };
      }),
    })),
  };
}
