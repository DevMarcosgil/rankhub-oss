// W5.1: pure rules for forms, surveys and quizzes (no database, no imports beyond our own pure files). Settings validation, availability
// windows, one-question-per-slide steps, richer conditions, calculations, category scoring and personality results, time zone checks.
// src/crm/store.js and src/crm/forms-w51.js call these; the public page ships the same formula parser (public/crm-form-expr.js).
import { parse, evaluate, refsOf, ExprError, MAX_LEN } from './form-expr.js';
import { sanitizeCss } from './form-css.js';
import { parseNotifyList } from './form-rules-w52.js'; // W5.2

export const THEMES = {
  default: { label: 'Default (brand board)' },
  light: { label: 'Light', bg: '#ffffff', text: '#1b2430', primary: '#1f6feb' },
  dark: { label: 'Dark', bg: '#161b22', text: '#e6edf3', primary: '#58a6ff' },
  warm: { label: 'Warm', bg: '#fff8ef', text: '#3a2a1a', primary: '#c25a12' },
  contrast: { label: 'High contrast', bg: '#ffffff', text: '#000000', primary: '#0033cc' },
};
export const BUTTON_STYLES = ['solid', 'outline', 'pill'];
export const IMAGE_LAYOUTS = ['none', 'top', 'left', 'right'];
export const RESULT_MODES = ['total', 'highest', 'lowest'];
export const COND_OPS = ['is', 'is_not', 'contains', 'gt', 'lt', 'filled', 'empty'];
export const NEW_TYPES = ['radio', 'multiselect', 'rating', 'time', 'datetime', 'timezone', 'calculation', 'consent', 'address', 'signature'];
export const CHOICE_TYPES = ['select', 'radio', 'multiselect'];
export const OTHER_PREFIX = 'Other: ';
export const MAX_CATEGORIES = 8;
const HEX = /^#[0-9a-fA-F]{3,8}$/;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const TIME_RX = /^([01]\d|2[0-3]):[0-5]\d$/;
const DT_RX = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RX = /^\d{4}-\d{2}-\d{2}$/;
export const validDate = (v) => DATE_RX.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString().slice(0, 10) === v;
export const validDateTime = (v) => DT_RX.test(v) && validDate(v.slice(0, 10));
export const validTime = (v) => TIME_RX.test(v);
export function validTimeZone(v) {
  if (typeof v !== 'string' || !/^[A-Za-z_]+(\/[A-Za-z0-9_+\-]+){0,2}$|^UTC$/.test(v) || v.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: v }); return true; } catch { return false; }
}

// ---------- settings ----------
const asBool = (v) => v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
export const SETTING_KEYS = ['theme', 'primary', 'button_style', 'progress_bar', 'one_per_slide', 'image_url', 'image_layout', 'css', 'css_mobile', 'sticky_contact', 'capture_timezone', 'save_progress', 'message_before', 'message_after', 'result_mode', 'categories', 'result_map', 'notify_emails', 'autoreply_on', 'autoreply_subject', 'autoreply_body'];
// Keys a bulk update may touch (a result map or category list is per form, never bulk).
export const BULK_KEYS = ['theme', 'primary', 'button_style', 'progress_bar', 'one_per_slide', 'image_layout', 'css', 'css_mobile', 'sticky_contact', 'capture_timezone', 'save_progress', 'message_before', 'message_after', 'opens_at', 'closes_at', 'locale', 'thank_you', 'redirect_url', 'stage_id', 'create_opportunity'];

// Parse a date the owner typed (YYYY-MM-DD or YYYY-MM-DDTHH:MM, read as UTC) -> Date | null | throws via fail.
export function whenOf(v, fail, label) {
  if (v == null || String(v).trim() === '') return null;
  const s = String(v).trim().replace(' ', 'T');
  if (!(validDateTime(s) || validDate(s))) fail(400, `${label} must be a date and time like 2026-12-01T09:00`);
  const d = new Date(s.length === 10 ? `${s}T00:00:00Z` : `${s}:00Z`);
  if (Number.isNaN(d.getTime())) fail(400, `${label} is not a valid date`);
  return d;
}

export function parseSettings(raw) {
  if (raw == null || raw === '') return {};
  try { const v = typeof raw === 'string' ? JSON.parse(raw) : raw; return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { return {}; }
}

// patch: only the keys present are changed; the rest of `prior` stays. Returns the whole new settings object. Throws through `fail`.
export function validateSettings(patch, prior, fail) {
  const out = { ...parseSettings(prior) };
  const p = patch || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(p, k) && p[k] !== undefined;
  if (has('theme')) { if (!Object.prototype.hasOwnProperty.call(THEMES, p.theme)) fail(400, `Theme must be one of ${Object.keys(THEMES).join(', ')}`); out.theme = p.theme; }
  if (has('primary')) { const v = String(p.primary || '').trim(); if (v && !HEX.test(v)) fail(400, 'Button colour must be a hex colour like #1f6feb'); out.primary = v; }
  if (has('button_style')) { if (!BUTTON_STYLES.includes(p.button_style)) fail(400, 'Button style must be solid, outline or pill'); out.button_style = p.button_style; }
  for (const k of ['progress_bar', 'one_per_slide', 'sticky_contact', 'capture_timezone', 'save_progress']) if (has(k)) out[k] = asBool(p[k]);
  if (has('image_url')) {
    const v = String(p.image_url || '').trim();
    if (v) { try { const u = new URL(v); if (u.protocol !== 'https:' || v.length > 500) throw new Error(); out.image_url = u.toString(); } catch { fail(400, 'The image must be a full https:// address'); } }
    else out.image_url = '';
  }
  if (has('image_layout')) { if (!IMAGE_LAYOUTS.includes(p.image_layout)) fail(400, 'Image layout must be none, top, left or right'); out.image_layout = p.image_layout; }
  for (const k of ['css', 'css_mobile']) {
    if (!has(k)) continue;
    const r = sanitizeCss(p[k]);
    if (r.error) fail(400, r.error);
    out[k] = r.css; // the rebuilt, scoped CSS (the media query for mobile is added when it is rendered)
  }
  for (const k of ['message_before', 'message_after']) if (has(k)) out[k] = String(p[k] ?? '').trim().slice(0, 500);
  if (has('result_mode')) { if (!RESULT_MODES.includes(p.result_mode)) fail(400, 'Result mode must be total, highest or lowest'); out.result_mode = p.result_mode; }
  if (has('categories')) out.categories = validateCategories(p.categories, fail);
  if (has('result_map')) out.result_map = validateResultMap(p.result_map, fail);
  // W5.2 GHLD-17: who is told about a submission, and the visitor auto-reply. Both only make drafts until outbound sending is switched on.
  if (has('notify_emails')) out.notify_emails = parseNotifyList(p.notify_emails, fail);
  if (has('autoreply_on')) out.autoreply_on = asBool(p.autoreply_on);
  if (has('autoreply_subject')) out.autoreply_subject = String(p.autoreply_subject ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (has('autoreply_body')) out.autoreply_body = String(p.autoreply_body ?? '').trim().slice(0, 4000);
  return Object.fromEntries(Object.entries(out).filter(([k]) => SETTING_KEYS.includes(k)));
}

export function validateCategories(input, fail) {
  let list = input;
  if (typeof list === 'string') { try { list = JSON.parse(list || '[]'); } catch { fail(400, 'Categories must be valid JSON'); } }
  if (list == null) return [];
  if (!Array.isArray(list) || list.length > MAX_CATEGORIES) fail(400, `Use up to ${MAX_CATEGORIES} categories`);
  const seen = new Set();
  return list.map((c) => {
    if (!c || typeof c !== 'object') fail(400, 'Each category needs a key and a result title');
    const key = String(c.key || '').trim();
    if (!KEY.test(key) || seen.has(key)) fail(400, 'Each category needs its own key of lowercase letters, digits and underscores');
    seen.add(key);
    const title = String(c.title ?? '').trim();
    if (!title || title.length > 120) fail(400, 'A category needs a result title of 1 to 120 characters');
    return { key, title, message: String(c.message ?? '').trim().slice(0, 500) };
  });
}

// result_map: which contact custom field keys receive the quiz score, result title and winning category.
export function validateResultMap(input, fail) {
  let m = input;
  if (typeof m === 'string') { try { m = JSON.parse(m || '{}'); } catch { fail(400, 'The result mapping must be valid JSON'); } }
  if (m == null) return {};
  if (typeof m !== 'object' || Array.isArray(m)) fail(400, 'The result mapping is invalid');
  const out = {};
  for (const k of ['score', 'result', 'category']) {
    const v = String(m[k] ?? '').trim().replace(/^cf:/, '');
    if (!v) continue;
    if (!KEY.test(v)) fail(400, 'A result mapping names a contact custom field key');
    out[k] = v;
  }
  return out;
}

// ---------- availability (D-A4-075) ----------
// -> { open: true } | { open: false, phase: 'before'|'after', message }
export function availability(form, now = new Date()) {
  const st = parseSettings(form.settings);
  const t = now.getTime();
  const opens = form.opens_at ? new Date(form.opens_at).getTime() : null;
  const closes = form.closes_at ? new Date(form.closes_at).getTime() : null;
  if (opens != null && t < opens) return { open: false, phase: 'before', message: st.message_before || 'This form is not open yet.' };
  if (closes != null && t >= closes) return { open: false, phase: 'after', message: st.message_after || 'This form is closed.' };
  return { open: true };
}

// ---------- one question per slide (GHL-708) ----------
// With the switch on, every visible question gets its own step (1..10 are the limits of manual steps; slides run to 30 = the question cap).
export function effectiveFields(fields, settings) {
  const st = parseSettings(settings);
  if (!st.one_per_slide) return fields;
  let n = 0;
  const laid = fields.map((f) => (f.type === 'hidden' || f.type === 'calculation' ? { ...f, step: 1 } : { ...f, step: ++n }));
  return laid.map((f) => (f.type === 'calculation' ? { ...f, step: Math.max(1, n) } : f)); // a calculation shows on the last slide, after the questions it adds up
}

// ---------- values and conditions (GHL-700, GHL-701) ----------
const num = (x) => { const v = Number(x); return Number.isFinite(v) ? v : 0; };
// A question's number for formulas: a rating or number is itself; a choice is its points when it has any, else its position (1-based); a checkbox is 1 or 0;
// a multi-choice is the sum of its points (or the number picked).
export function numericOf(f, v) {
  if (v === undefined || v === null || v === '') return 0;
  if (f.type === 'checkbox' || f.type === 'consent') return v === true ? 1 : 0;
  if (f.type === 'number' || f.type === 'rating' || f.type === 'calculation') return num(v);
  if (f.type === 'multiselect') { const a = Array.isArray(v) ? v : []; return f.points ? a.reduce((s, x) => s + num(f.points[x]), 0) : a.length; }
  if (CHOICE_TYPES.includes(f.type)) return f.points && f.points[v] !== undefined ? num(f.points[v]) : num(v);
  return num(v);
}
export function varsOf(fields, answers) {
  const vars = {};
  for (const f of fields) vars[f.key] = numericOf(f, answers?.[f.key]);
  return vars;
}
export function validateFormula(src, keys, fail) {
  const s = String(src ?? '').trim();
  if (!s) fail(400, 'A calculation needs a formula');
  if (s.length > MAX_LEN) fail(400, `A formula can be up to ${MAX_LEN} characters`);
  let ast;
  try { ast = parse(s); } catch (e) { if (e instanceof ExprError) fail(400, e.message); throw e; }
  for (const r of refsOf(ast)) if (!keys.has(r)) fail(400, `The formula uses "${r}", which is not an earlier question`);
  return s;
}
// Compute every calculation question in order; a later one may use an earlier one. Never throws: a broken formula reads as 0.
export function computeCalcs(fields, answers) {
  const out = { ...answers };
  for (const f of fields) {
    if (f.type !== 'calculation') continue;
    let v = 0;
    try { v = evaluate(parse(f.formula), varsOf(fields, out)); } catch { v = 0; }
    out[f.key] = v;
  }
  return out;
}
const textOf = (v) => (Array.isArray(v) ? v.join('\n') : typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v ?? ''));
// Does a stored answer satisfy a condition { key, op, value } or { expr }? Used for show_if and (via the same shape) result logic.
export function conditionHolds(cond, fields, answers) {
  if (!cond) return true;
  if (cond.expr) { try { return evaluate(parse(cond.expr), varsOf(fields, answers)) !== 0; } catch { return false; } }
  const v = answers?.[cond.key]; const want = String(cond.value ?? ''); const op = cond.op || 'is';
  const t = textOf(v);
  switch (op) {
    case 'is': return Array.isArray(v) ? v.includes(want) : (typeof v === 'boolean' ? (v ? 'yes' : 'no') === want.toLowerCase() || String(v) === want : t === want);
    case 'is_not': return !conditionHolds({ ...cond, op: 'is' }, fields, answers);
    case 'contains': return t.toLowerCase().includes(want.toLowerCase()) && want !== '';
    case 'gt': return v !== undefined && v !== '' && num(v) > num(want);
    case 'lt': return v !== undefined && v !== '' && num(v) < num(want);
    case 'filled': return v !== undefined && v !== '' && !(Array.isArray(v) && !v.length);
    case 'empty': return v === undefined || v === '' || (Array.isArray(v) && !v.length);
    default: return false;
  }
}
// Validate a show_if definition against earlier question keys. Returns the clean object or undefined.
export function cleanShowIf(s, keys, self, fail) {
  if (!s || typeof s !== 'object') return undefined;
  if (s.expr !== undefined && String(s.expr).trim() !== '') {
    const expr = validateFormula(s.expr, keys, fail);
    return { expr };
  }
  if (!s.key) return undefined;
  const key = String(s.key);
  if (!keys.has(key) || key === self) fail(400, 'A condition must point to an earlier question');
  const op = s.op === undefined || s.op === '' ? 'is' : String(s.op);
  if (!COND_OPS.includes(op)) fail(400, `A condition operator is one of ${COND_OPS.join(', ')}`);
  return { key, ...(op !== 'is' ? { op } : {}), value: String(s.value ?? '').slice(0, 120) };
}

// ---------- category scoring and personality results (D-A4-082) ----------
// field.cats = { "Choice label": { category_key: points } }. Sum per category across the answers given.
export function categoryScores(fields, answers, categories) {
  const keys = new Set((categories || []).map((c) => c.key));
  const out = Object.fromEntries([...keys].map((k) => [k, 0]));
  for (const f of fields) {
    if (!f.cats || answers[f.key] === undefined) continue;
    const picked = Array.isArray(answers[f.key]) ? answers[f.key] : [answers[f.key]];
    for (const a of picked) for (const [ck, pts] of Object.entries(f.cats[a] || {})) if (keys.has(ck)) out[ck] += num(pts);
  }
  return out;
}
// mode highest|lowest: the winning category (ties go to the category listed first). Returns { key, title, message, score } or null.
export function winningCategory(categories, scores, mode) {
  if (!categories?.length) return null;
  let best = null;
  for (const c of categories) {
    const s = scores[c.key] ?? 0;
    if (!best || (mode === 'lowest' ? s < best.score : s > best.score)) best = { key: c.key, title: c.title, message: c.message, score: s };
  }
  return best;
}

// ---------- builder helpers (pure) ----------
const uniqueKey = (base, taken) => {
  const stem = String(base).replace(/_copy\d*$/, '').slice(0, 33);
  let k = `${stem}_copy`; let n = 2;
  while (taken.has(k)) k = `${stem}_copy${n++}`;
  return k;
};
// D-A4-077: a copy of one question, placed straight after the original so every "earlier question" rule still holds.
export function cloneQuestionIn(fields, key, fail) {
  const i = fields.findIndex((f) => f.key === key);
  if (i < 0) fail(404, 'Question not found');
  if (fields.length >= 30) fail(400, 'Use up to 30 questions');
  const taken = new Set(fields.map((f) => f.key));
  const copy = { ...structuredClone(fields[i]), key: uniqueKey(key, taken), label: `${fields[i].label} (copy)`.slice(0, 120) };
  if (copy.maps_to) delete copy.maps_to; // two questions must not both write the same contact field
  return [...fields.slice(0, i + 1), copy, ...fields.slice(i + 1)];
}
// D-A4-077: a whole step (slide) copied just after itself. Later steps move up by one and so do the skip rules that name them.
export function cloneStepIn(fields, rules, step, fail) {
  const inStep = fields.filter((f) => (f.step || 1) === step);
  if (!inStep.length) fail(404, 'Step not found');
  const steps = new Set(fields.map((f) => f.step || 1));
  if (steps.size >= 30 || fields.length + inStep.length > 30) fail(400, 'Use up to 30 questions');
  const taken = new Set(fields.map((f) => f.key));
  const rename = new Map();
  for (const f of inStep) { const k = uniqueKey(f.key, taken); taken.add(k); rename.set(f.key, k); }
  const shifted = fields.map((f) => ((f.step || 1) > step ? { ...f, step: (f.step || 1) + 1 } : f));
  const copies = inStep.map((f) => {
    const c = { ...structuredClone(f), key: rename.get(f.key), step: step + 1 };
    delete c.maps_to;
    if (c.show_if?.key && rename.has(c.show_if.key)) c.show_if = { ...c.show_if, key: rename.get(c.show_if.key) };
    return c;
  });
  const last = fields.map((f, i) => ((f.step || 1) === step ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
  const out = [...shifted.slice(0, last + 1), ...copies, ...shifted.slice(last + 1)];
  const moved = (rules || []).map((r) => ({ ...r, from: r.from > step ? r.from + 1 : r.from, goto: typeof r.goto === 'number' && r.goto > step ? r.goto + 1 : r.goto }));
  return { fields: out, rules: moved };
}
// GHL-698: drag and drop sends the new order of keys. It must name every question exactly once.
export function reorderIn(fields, order, fail) {
  const keys = (Array.isArray(order) ? order : String(order || '').split(',')).map((k) => String(k).trim()).filter(Boolean);
  if (keys.length !== fields.length || new Set(keys).size !== keys.length || keys.some((k) => !fields.some((f) => f.key === k))) fail(400, 'The new order must list every question once');
  return keys.map((k) => fields.find((f) => f.key === k));
}
// GHL-699: a question made from a contact custom field. Its type comes from the field and it fills that field on submit.
const CF_TYPE = { text: 'text', textarea: 'textarea', number: 'number', currency: 'number', date: 'date', datetime: 'datetime', select: 'select', checkbox: 'checkbox', email: 'email', url: 'text' };
export function questionFromCustomField(cf, taken) {
  const type = CF_TYPE[cf.field_type];
  if (!type) return null;
  let key = cf.field_key; while (taken.has(key) || ['name', 'email', 'phone', 'website', 'request_key', 'answers'].includes(key)) key = `q_${key}`.slice(0, 40);
  const options = type === 'select' ? (Array.isArray(cf.options) ? cf.options : []) : undefined;
  return { key, label: cf.label, type, required: false, ...(options ? { options } : {}), maps_to: `cf:${cf.field_key}` };
}
