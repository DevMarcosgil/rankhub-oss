/**
 * Facility Maintenance Card Editor — service & validation layer.
 * Ships dark behind FACILITY_CARD_EDITOR=1 (default OFF).
 *
 * Store contract alignment with main (c8e50021):
 * - Persistence delegates to src/field/maintenance.js (listRules / saveRule / deleteRule / FREQUENCIES)
 *   using `rule_id` end-to-end (never `id`) and keeping `job_template_id` strictly required.
 * - Backing job templates & instructions delegate to src/field/jobs-org.js
 *   (listJobTemplates / createJobTemplate / updateJobTemplate), reading/writing `instructions`
 *   against `field_job_templates.defaults.description` (max 5000 chars) without wiping other defaults.
 * - Assignees are strictly validated against project-scoped `crm_contacts` (no free-typed names).
 */

export const FACILITY_CARD_EDITOR_FLAG = 'FACILITY_CARD_EDITOR';

// Mirror of FREQUENCIES keys in src/field/maintenance.js (c8e50021)
export const CANONICAL_FREQUENCIES = Object.freeze({
  monthly: Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
  quarterly: Object.freeze([1, 4, 7, 10]),
  semiannual: Object.freeze([1, 7]),
  yearly: Object.freeze([1]),
});

export const FREQUENCY_LABELS = Object.freeze({
  monthly: 'Monthly',
  quarterly: 'Quarterly',
  semiannual: 'Semi-Annual',
  yearly: 'Yearly',
});

export const MAX_INSTRUCTIONS_LENGTH = 5000;

export function isFacilityCardEditorEnabled(env = process.env) {
  return String(env?.[FACILITY_CARD_EDITOR_FLAG] ?? '').trim() === '1';
}

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

export function getFrequencyOptions(frequenciesMap = CANONICAL_FREQUENCIES) {
  const keys = Object.keys(frequenciesMap || CANONICAL_FREQUENCIES);
  return keys.map((key) => ({
    value: key,
    label: FREQUENCY_LABELS[key] || key,
    defaultMonths: Array.isArray(frequenciesMap[key]) ? [...frequenciesMap[key]] : [],
  }));
}

export function validateFrequency(input, frequenciesMap = CANONICAL_FREQUENCIES) {
  const raw = String(input ?? '').trim();
  const validKeys = Object.keys(frequenciesMap || CANONICAL_FREQUENCIES);
  if (!raw || !Object.prototype.hasOwnProperty.call(frequenciesMap || CANONICAL_FREQUENCIES, raw)) {
    throw httpError(400, `Invalid frequency "${raw}". Allowed values: ${validKeys.join(', ')}`);
  }
  return raw;
}

export function parseDueMonths(input) {
  if (input === undefined || input === null || input === '') return [];
  const raw = Array.isArray(input)
    ? input
    : String(input)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  const out = [];
  for (const item of raw) {
    const n = Number(item);
    if (!Number.isInteger(n) || n < 1 || n > 12) {
      throw httpError(400, `Invalid due month: ${item} (expected 1-12)`);
    }
    if (!out.includes(n)) out.push(n);
  }
  return out.sort((a, b) => a - b);
}

export function resolveAssigneeFromContacts(contactIdInput, contacts = [], rawAssigneeName = undefined) {
  if (
    rawAssigneeName !== undefined &&
    String(rawAssigneeName).trim() !== '' &&
    (contactIdInput === undefined || contactIdInput === null || String(contactIdInput).trim() === '')
  ) {
    throw httpError(400, 'Assignee must be selected from project CRM contacts; free-typed names are not allowed');
  }
  if (contactIdInput === undefined || contactIdInput === null || String(contactIdInput).trim() === '') {
    return { contact_id: null, assignee_name: '' };
  }
  const id = Number(contactIdInput);
  if (!Number.isInteger(id) || id <= 0) {
    throw httpError(400, 'Invalid CRM contact ID for assignee');
  }
  const match = contacts.find((c) => Number(c.id) === id);
  if (!match) {
    throw httpError(400, `Assignee contact ${id} not found in this project's CRM contacts`);
  }
  return {
    contact_id: Number(match.id),
    assignee_name: String(match.name || '').trim(),
  };
}

export async function listProjectAssigneeContacts(scope, queryFn) {
  if (!scope?.workspaceId || !scope?.projectId) {
    throw httpError(400, 'workspaceId and projectId are required');
  }
  const rows = await queryFn(
    `SELECT id, name, email, phone
       FROM crm_contacts
      WHERE workspace_id = ?
        AND project_id = ?
        AND deleted_at IS NULL
        AND merged_into_id IS NULL
      ORDER BY name ASC, id ASC
      LIMIT 500`,
    [Number(scope.workspaceId), Number(scope.projectId)]
  );
  return (rows || []).map((r) => ({
    id: Number(r.id),
    name: String(r.name || '').trim(),
    email: String(r.email || '').trim(),
    phone: String(r.phone || '').trim(),
  }));
}

export function createFacilityCardEditorService({
  maintStore,
  templateStore,
  queryContacts,
  env = process.env,
} = {}) {
  const isEnabled = () => isFacilityCardEditorEnabled(env);
  const frequenciesMap = maintStore?.FREQUENCIES || CANONICAL_FREQUENCIES;

  function assertEnabled() {
    if (!isEnabled()) {
      throw httpError(404, 'Facility Card Editor is disabled');
    }
  }

  async function getEditorState(scope) {
    if (!isEnabled()) {
      return { enabled: false, rules: [], contacts: [], frequencies: [] };
    }
    const [rules, contacts, templates] = await Promise.all([
      maintStore.listRules(scope),
      queryContacts(scope),
      templateStore?.listJobTemplates ? templateStore.listJobTemplates(scope) : Promise.resolve([]),
    ]);
    const templateById = new Map(
      (Array.isArray(templates) ? templates : []).map((t) => [Number(t.id), t])
    );
    const enrichedRules = (Array.isArray(rules) ? rules : []).map((r) => {
      const tpl = templateById.get(Number(r.job_template_id));
      const instructions = String(tpl?.defaults?.description ?? '').trim();
      return {
        ...r,
        rule_id: Number(r.id),
        instructions,
      };
    });
    return {
      enabled: true,
      rules: enrichedRules,
      contacts: Array.isArray(contacts) ? contacts : [],
      frequencies: getFrequencyOptions(frequenciesMap),
    };
  }

  async function saveCard(scope, payload = {}) {
    assertEnabled();
    const title = String(payload.title ?? '').trim();
    if (!title) throw httpError(400, 'Card title is required');
    if (title.length > 160) throw httpError(400, 'Card title must be 160 characters or fewer');

    const instructions = String(payload.instructions ?? '').trim();
    if (instructions.length > MAX_INSTRUCTIONS_LENGTH) {
      throw httpError(400, `Instructions must be ${MAX_INSTRUCTIONS_LENGTH} characters or fewer`);
    }

    const frequency = validateFrequency(payload.frequency, frequenciesMap);
    const dueMonths = parseDueMonths(payload.due_months);
    const active = payload.active === false || payload.active === 0 || payload.active === '0' ? 0 : 1;

    let ruleId = null;
    if (payload.rule_id !== undefined && payload.rule_id !== null && String(payload.rule_id).trim() !== '') {
      ruleId = Number(payload.rule_id);
      if (!Number.isInteger(ruleId) || ruleId <= 0) {
        throw httpError(400, 'Valid rule_id is required when editing a card');
      }
    }

    const contacts = await queryContacts(scope);
    const assignee = resolveAssigneeFromContacts(payload.contact_id, contacts, payload.assignee_name);

    let jobTemplateId =
      payload.job_template_id !== undefined &&
      payload.job_template_id !== null &&
      String(payload.job_template_id).trim() !== ''
        ? Number(payload.job_template_id)
        : null;

    if (jobTemplateId !== null && (!Number.isInteger(jobTemplateId) || jobTemplateId <= 0)) {
      throw httpError(400, 'Invalid job_template_id');
    }

    if (!jobTemplateId) {
      // Follow seedFacilityProgramCards pattern: auto-create backing job template on create
      if (!templateStore?.createJobTemplate) {
        throw httpError(500, 'Template store is required to create backing job templates');
      }
      const createdTpl = await templateStore.createJobTemplate(scope, {
        name: title.slice(0, 120),
        description: instructions,
      });
      jobTemplateId = Number(createdTpl?.id);
      if (!Number.isInteger(jobTemplateId) || jobTemplateId <= 0) {
        throw httpError(500, 'Failed to create backing job template');
      }
    } else if (payload.instructions !== undefined && templateStore?.updateJobTemplate && templateStore?.listJobTemplates) {
      // Update backing template's defaults.description while preserving all other template defaults
      const templates = await templateStore.listJobTemplates(scope);
      const existingTpl = (Array.isArray(templates) ? templates : []).find(
        (t) => Number(t.id) === jobTemplateId
      );
      if (existingTpl) {
        const currentDefaults =
          existingTpl.defaults && typeof existingTpl.defaults === 'object' ? existingTpl.defaults : {};
        await templateStore.updateJobTemplate(scope, {
          template_id: jobTemplateId,
          name: existingTpl.name,
          defaults: {
            ...currentDefaults,
            description: instructions,
          },
        });
      }
    }

    // PM Facility Links (migration 895, additive): property scoping / real due dates pass through
    // to saveRule only when the caller supplies them; the field surface never does.
    const pmFields = {};
    if (payload.property_id !== undefined && payload.property_id !== null && String(payload.property_id).trim() !== '') {
      const pid = Number(payload.property_id);
      if (!Number.isInteger(pid) || pid < 0) throw httpError(400, 'Invalid property_id');
      pmFields.property_id = pid;
    }
    if (payload.next_due_on !== undefined) {
      const d = payload.next_due_on === null || payload.next_due_on === '' ? null : String(payload.next_due_on).trim();
      if (d !== null && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw httpError(400, 'Invalid next_due_on (expected YYYY-MM-DD)');
      pmFields.next_due_on = d;
    }
    if (payload.reminder_lead_days !== undefined) {
      const n = Number(payload.reminder_lead_days);
      if (!Number.isInteger(n) || n < 0 || n > 60) throw httpError(400, 'Invalid reminder_lead_days (0-60)');
      pmFields.reminder_lead_days = n;
    }

    const ruleInput = {
      ...pmFields,
      ...(ruleId ? { rule_id: ruleId } : {}),
      job_template_id: jobTemplateId,
      ...(payload.sf_code !== undefined ? { sf_code: String(payload.sf_code).trim().slice(0, 12) } : {}),
      title,
      frequency,
      due_months: dueMonths,
      contact_id: assignee.contact_id,
      assignee_name: assignee.assignee_name,
      active,
    };

    const saved = await maintStore.saveRule(scope, ruleInput);
    return {
      ...saved,
      rule_id: Number(saved.id),
      instructions,
    };
  }

  async function removeCard(scope, input = {}) {
    assertEnabled();
    const ruleId = Number(input.rule_id);
    if (!Number.isInteger(ruleId) || ruleId <= 0) {
      throw httpError(400, 'Valid rule_id is required');
    }
    return maintStore.deleteRule(scope, { rule_id: ruleId });
  }

  return {
    isEnabled,
    assertEnabled,
    getEditorState,
    saveCard,
    removeCard,
  };
}
