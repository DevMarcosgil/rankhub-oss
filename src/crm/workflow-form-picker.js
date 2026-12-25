// Classic native form, survey and quiz trigger configuration only. The workflow engine already interprets "|" as OR.
const NATIVE_FORM_TRIGGERS = new Set(['form_submitted', 'survey_submitted', 'quiz_submitted']);
export const isNativeFormTrigger = (type) => NATIVE_FORM_TRIGGERS.has(type);
export const MAX_FORM_FILTER_CHARS = 80; // workflows.js normalizes existing trigger values to 80 chars.
const MAX_FORM_CHOICES = 40; // one-digit IDs plus separators cannot exceed 40 within 80 characters.
const idText = (value) => (typeof value === 'number' || typeof value === 'string') &&
  /^[1-9]\d{0,15}$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? String(value) : null;
const crmError = (message, statusCode = 400) => Object.assign(new Error(message), { crm: true, statusCode });

export function pickerIds(raw) {
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  if (list.length > MAX_FORM_CHOICES) throw crmError('Too many forms selected. Choose fewer forms.');
  const result = new Set();
  for (const value of list) {
    const id = idText(value);
    if (!id) throw crmError('Select valid form IDs from this project.');
    result.add(id);
  }
  const ids = [...result];
  if (ids.join('|').length > MAX_FORM_FILTER_CHARS) throw crmError('Too many forms selected. Choose fewer forms to fit the saved filter.');
  return ids;
}

export async function scopedFormRows(query, scope, ids) {
  if (!ids.length) return [];
  return query(`SELECT id, title FROM crm_forms WHERE workspace_id=? AND project_id=? AND id IN (${ids.map(() => '?').join(',')})`,
    [scope.workspaceId, scope.projectId, ...ids.map(Number)]);
}

export async function pickerFor(trigger, latest, enabled, load) {
  if (!isNativeFormTrigger(trigger?.type)) return null;
  const saved = trigger.filters?.form_id || '';
  const existing = new Set(latest.map(row => String(row.id)));
  if (!enabled) {
    // A rollback must not silently turn a previously saved multi-picker into Any.
    return saved && !existing.has(String(saved)) ? { mode: 'preserve' } : null;
  }
  let selected;
  try {
    selected = saved ? pickerIds(String(saved).split('|').map(id => id.trim())) : [];
  } catch (error) {
    if (!error.crm) throw error;
    return { mode: 'preserve' };
  }
  const older = selected.filter(id => !existing.has(id));
  const recovered = await load(older);
  const combined = [...latest, ...recovered];
  const available = new Set(combined.map(row => String(row.id)));
  if (selected.some(id => !available.has(id))) return { mode: 'preserve' };
  return { mode: 'edit', options: combined, selected };
}

export async function selectedFormFilter(fields, enabled, load) {
  const { workflow_form_mode: mode, workflow_form_source: source, trigger_type: type } = fields;
  if (!isNativeFormTrigger(source)) throw crmError('Reload the workflow before editing its forms.');
  if (!enabled && mode !== 'preserve') throw crmError('The multiple-form picker is off. Reload the workflow.');
  if (!['preserve', 'any', 'selected'].includes(mode)) throw crmError('Choose Any form or Selected forms.');
  if (type !== source || mode !== 'selected') return { source, mode, value: '' }; // switch first, then view the new trigger’s own fields.
  const ids = pickerIds(fields.workflow_form_ids);
  if (!ids.length) throw crmError('Select at least one form, or choose Any form.');
  const allowed = new Set((await load(ids)).map(row => String(row.id)));
  if (ids.some(id => !allowed.has(id))) throw crmError('A selected form is no longer available in this project. Reload and choose again.');
  return { source, mode, value: ids.join('|') };
}

export function replaceClassicTrigger(previous, type, filters, picker) {
  if (!picker) return { type, filters };
  if (previous?.type !== picker.source) throw crmError('The saved trigger changed. Reload before saving.', 409);
  const clean = { ...filters };
  delete clean.form_id;
  if (type === picker.source) {
    const value = picker.mode === 'preserve' ? previous.filters?.form_id : picker.value;
    if (value) clean.form_id = value;
  }
  return { type, filters: clean };
}
