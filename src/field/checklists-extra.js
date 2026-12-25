// src/field/checklists-extra.js
// Checklist extras (migration 097): conditional items, text / number / photo item kinds, CSV export of checklists,
// templates shared across the projects of a workspace, and a "Draft with AI" template draft that is never saved by
// itself. Same rules as src/field/store.js: a scope { workspaceId, projectId, userId } on every call, every write
// in field_log, nothing invented.
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import * as store from './store.js';
import { q } from '../db.js'; // r12-jobs BQ-25: options writes
import { isConfigured as claudeReady, needsClaude, complete as claudeComplete, parseJsonLoose } from '../integrations/claude.js';

export const ITEM_KINDS = ['check', 'text', 'number', 'photo', 'dropdown', 'date', 'paragraph']; // r12-jobs BQ-25: dropdown, date, paragraph (migration 129)
// r12-jobs BQ-25: the kinds that take a typed value (filling one in checks it off).
export const VALUE_KINDS = ['text', 'number', 'dropdown', 'date', 'paragraph'];
export const CONDITION_WHENS = ['done', 'not_done', 'equals'];
export const TEMPLATE_SOURCES = ['manual', 'starter', 'ai', 'community'];
export const TEMPLATE_SCOPES = ['all', 'mine', 'shared'];
const KIND = 'checklist';

// Test hook: the AI draft calls deps.complete (the shared Claude client) and asks deps.configured first.
export const deps = { complete: (args) => claudeComplete(args), configured: () => claudeReady() };

export function kindOf(v) {
  if (v == null || String(v).trim() === '') return 'check';
  const s = String(v).trim().toLowerCase();
  if (!ITEM_KINDS.includes(s)) fail(400, `Item kind must be one of: ${ITEM_KINDS.join(', ')}`);
  return s;
}
// A JSON column comes back parsed on MySQL and as a string on MariaDB.
export function parseCondition(c) {
  if (c == null || c === '') return null;
  if (typeof c === 'string') { try { c = JSON.parse(c); } catch { return null; } }
  return c && typeof c === 'object' && Number.isInteger(Number(c.item_position)) ? { item_position: Number(c.item_position), when: c.when, value: c.value ?? '' } : null;
}
// Validated condition from a form ({ item, when, value } where item is a 1-based row number) or null when the row
// has no condition. The row number is resolved to the item's final position by the caller.
export function conditionOf(raw, label = 'Condition') {
  if (raw == null) return null;
  const item = raw.item ?? raw.item_position;
  if (item == null || String(item).trim() === '') return null;
  const n = Number(String(item).trim());
  if (!Number.isInteger(n) || n < 1) fail(400, `${label}: the item number must be a whole number like 2`);
  const when = String(raw.when ?? 'done').trim().toLowerCase() || 'done';
  if (!CONDITION_WHENS.includes(when)) fail(400, `${label}: "when" must be one of ${CONDITION_WHENS.join(', ')}`);
  const value = when === 'equals' ? str(raw.value, { max: 255, min: 1, label: `${label} value` }) : '';
  return { item_position: n, when, value };
}
// Per raw row of a template editor or an items array: kind and (raw) condition. Aligned with the text rows.
export function parseItemExtras(input, rawLen) {
  const kinds = []; const conditions = [];
  if (input.item_text !== undefined) {
    const k = [].concat(input.item_kind ?? []); const ci = [].concat(input.item_condition_item ?? []);
    const cw = [].concat(input.item_condition_when ?? []); const cv = [].concat(input.item_condition_value ?? []);
    for (let i = 0; i < rawLen; i++) { kinds.push(kindOf(k[i])); conditions.push(conditionOf({ item: ci[i], when: cw[i], value: cv[i] }, `Item ${i + 1} condition`)); }
  } else if (Array.isArray(input.items)) {
    input.items.forEach((it, i) => {
      const obj = it && typeof it === 'object' ? it : {};
      kinds.push(kindOf(obj.kind));
      const c = obj.condition && typeof obj.condition === 'object' ? obj.condition : null;
      conditions.push(conditionOf(c, `Item ${i + 1} condition`));
    });
  } else for (let i = 0; i < rawLen; i++) { kinds.push('check'); conditions.push(null); }
  return { kinds, conditions };
}
// After blank rows are dropped: `kept` is the raw row index of each kept item. A condition's row number becomes the
// kept item's position; a reference to a blank or missing row, or to the item itself, is refused.
export function resolveConditions(items, kept) {
  const finalPos = new Map(kept.map((raw, i) => [raw + 1, i + 1]));
  items.forEach((it, i) => {
    if (!it.condition) return;
    const pos = finalPos.get(it.condition.item_position);
    if (!pos) fail(400, `Item ${i + 1}: the condition points at item #${it.condition.item_position}, which is blank or missing`);
    if (pos === i + 1) fail(400, `Item ${i + 1}: an item cannot depend on itself`);
    it.condition = { ...it.condition, item_position: pos };
  });
  return items;
}
export function valueOf(kind, v, { options = null } = {}) {
  if (v == null || String(v).trim() === '') return null;
  const s = String(v).trim();
  if (kind === 'number') {
    if (!/^-?(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/.test(s)) fail(400, 'Enter a number like 12 or 3.5');
    return s.replace(/,/g, '');
  }
  if (kind === 'text') return s.slice(0, 2000);
  // r12-jobs BQ-25
  if (kind === 'paragraph') { if (s.length > PARAGRAPH_MAX) fail(400, `Keep it to ${PARAGRAPH_MAX} characters`); return s.replace(/\r\n/g, '\n'); }
  if (kind === 'date') return dateOf(s);
  if (kind === 'dropdown') {
    const list = parseOptions(options) || [];
    const hit = list.find(o => o === s) ?? list.find(o => o.toLowerCase() === s.toLowerCase());
    if (hit == null) fail(400, list.length ? `Pick one of: ${list.join(', ')}` : 'This dropdown has no options yet');
    return hit;
  }
  fail(400, 'Only text, number, dropdown, date and paragraph items take a value');
}

// Visibility: an item with a condition shows only while the referenced item (same checklist, by position) is done,
// not done, or holds the value. A condition that points nowhere never hides work: the item stays visible.
function holds(ref, c) {
  if (!ref) return true;
  if (c.when === 'done') return Number(ref.done) === 1;
  if (c.when === 'not_done') return Number(ref.done) !== 1;
  return String(ref.value ?? '').trim().toLowerCase() === String(c.value ?? '').trim().toLowerCase();
}
export function applyConditions(items) {
  const byPos = new Map(items.map(i => [Number(i.position), i]));
  for (const it of items) {
    it.kind = it.kind || 'check';
    it.options = parseOptions(it.options); // r12-jobs BQ-25: a dropdown's choices
    it.condition = parseCondition(it.condition);
    it.visible = it.condition ? holds(byPos.get(it.condition.item_position), it.condition) : true;
    if (it.condition) { const ref = byPos.get(it.condition.item_position); it.condition_label = `shown when #${it.condition.item_position}${ref ? ` (${ref.text})` : ''} is ${it.condition.when === 'equals' ? `"${it.condition.value}"` : it.condition.when.replace('_', ' ')}`; }
  }
  return items;
}
export const visibleItems = items => items.filter(i => i.visible !== false);

// Sets the value of a text / number item. A non-empty value counts the item as done (who and when stamped); a
// cleared value undoes it. Logged like a check.
export async function setChecklistItemValue(scope, input) {
  const source = store.sourceOf(input);
  return tx(async db => {
    const item = await store.lockItem(db, scope, input.item_id);
    if (!VALUE_KINDS.includes(item.kind)) fail(400, `"${item.text}": only text, number, dropdown, date and paragraph items take a value`);
    let value;
    try { value = valueOf(item.kind, input.value, { options: item.options }); } // r12-jobs BQ-25: the 400 names the item
    catch (e) { if (e.crm) fail(e.statusCode || 400, `"${item.text}": ${e.message}`); throw e; }
    if ((item.value ?? null) === value) return { item_id: item.id, job_id: item.job_id, value, changed: false };
    if (value != null && !Number(item.done)) await store.requireStagePhoto(db, item); // BUG-023: filling in is checking off
    if (value != null) await db.run('UPDATE field_checklist_items SET value=?, done=1, done_by=?, done_at=NOW(3) WHERE id=?', [value, scope.userId ?? null, item.id]);
    else await db.run('UPDATE field_checklist_items SET value=NULL, done=0, done_by=NULL, done_at=NULL WHERE id=?', [item.id]);
    await store.writeLog(db, scope, item.job_id, KIND, `Value on ${item.checklist_name} > ${item.text}: ${value ?? '(cleared)'}`, { source });
    return { item_id: item.id, job_id: item.job_id, value, changed: true };
  });
}

// CSV: one row per item of every checklist given. Job ID only (it carries the customer's last name by design);
// no customer name, phone or address.
export const CHECKLIST_CSV_COLUMNS = [
  { key: 'job_code', label: 'Job ID' }, { key: 'checklist', label: 'Checklist' }, { key: 'position', label: '#' }, { key: 'text', label: 'Item' },
  { key: 'kind', label: 'Kind' }, { key: 'done', label: 'Done' }, { key: 'done_by_name', label: 'Done by' }, { key: 'done_at_et', label: 'Done at (ET)' },
  { key: 'value', label: 'Value' }, { key: 'note', label: 'Note' }, { key: 'required_photo_stage', label: 'Photo needed' }, { key: 'shown', label: 'Shown' },
];
export function checklistCsvRows(lists) {
  return lists.flatMap(l => (l.items || []).map(i => ({
    job_code: l.job_code || '', checklist: l.name, position: i.position, text: i.text, kind: i.kind || 'check', done: Number(i.done) ? 'yes' : 'no',
    done_by_name: i.done_by_name || '', done_at_et: i.done_at_et || '', value: i.value ?? '', note: i.note || '', required_photo_stage: i.required_photo_stage || '',
    shown: i.visible === false ? 'hidden' : 'yes',
  })));
}

// Shared templates: shared=1 makes a template visible to every project in the workspace. Only the owning project
// changes it (rename, items, archive, share); others may only add it to a job.
export function scopeOf(v) {
  const s = String(v ?? 'all').trim().toLowerCase() || 'all';
  if (!TEMPLATE_SCOPES.includes(s)) fail(400, `Scope must be one of: ${TEMPLATE_SCOPES.join(', ')}`);
  return s;
}
export function sourceOfTemplate(v) {
  const s = String(v ?? 'manual').trim().toLowerCase() || 'manual';
  if (!TEMPLATE_SOURCES.includes(s)) fail(400, `Source must be one of: ${TEMPLATE_SOURCES.join(', ')}`);
  return s;
}
export async function setTemplateShared(scope, input) {
  const shared = store.boolOf(input.shared, 'Shared');
  return tx(async db => {
    const tpl = await store.lockTemplate(db, scope, input.template_id);
    if (Number(tpl.shared) !== shared) {
      await db.run('UPDATE field_checklist_templates SET shared=? WHERE id=?', [shared, tpl.id]);
      await activity(db, scope, shared ? 'field.checklist_template.shared' : 'field.checklist_template.unshared', tpl.id, tpl.name);
      await store.writeLog(db, scope, null, KIND, `Template "${tpl.name}" ${shared ? 'shared with every project in the workspace' : 'no longer shared'}`, {});
    }
    return { id: tpl.id, shared };
  });
}
// Community templates (CompanyCam completion, 2026-11-29; migration 522): publishing is a
// per-template opt-in by the owning project. Any other workspace can browse the public list and
// copy a template into its own project; the copy is a normal template of theirs (source
// 'community') and the original is never touched by the copy.
export async function setTemplatePublic(scope, input) {
  const isPublic = store.boolOf(input.is_public, 'Public');
  return tx(async db => {
    const tpl = await store.lockTemplate(db, scope, input.template_id);
    if (tpl.archived_at && isPublic) fail(409, 'Restore the template before publishing it.');
    if (Number(tpl.is_public || 0) !== isPublic) {
      await db.run('UPDATE field_checklist_templates SET is_public=? WHERE id=?', [isPublic, tpl.id]);
      await activity(db, scope, isPublic ? 'field.checklist_template.published' : 'field.checklist_template.unpublished', tpl.id, tpl.name);
      await store.writeLog(db, scope, null, KIND, `Template "${tpl.name}" ${isPublic ? 'published to the community library' : 'removed from the community library'}`, {});
    }
    return { id: tpl.id, is_public: isPublic };
  });
}
export async function listPublicTemplates(scope, { limit = 100 } = {}) {
  const rows = await q(`SELECT t.id, t.name, t.source, t.workspace_id, w.name AS workspace_name,
      (SELECT COUNT(*) FROM field_checklist_template_items i WHERE i.template_id=t.id) AS items
    FROM field_checklist_templates t LEFT JOIN workspaces w ON w.id=t.workspace_id
    WHERE t.is_public=1 AND t.archived_at IS NULL AND t.workspace_id<>? ORDER BY t.name LIMIT ?`,
    [scope.workspaceId, Math.max(1, Math.min(200, Number(limit) || 100))]);
  return rows.map(r => ({ id: Number(r.id), name: r.name, source: r.source, workspace_name: r.workspace_name || 'Another business', items: Number(r.items) }));
}
export async function copyPublicTemplate(scope, input) {
  const tpl = await q('SELECT id, name FROM field_checklist_templates WHERE id=? AND is_public=1 AND archived_at IS NULL', [idOf(input.template_id, 'Template')]).then(r => r[0]);
  if (!tpl) fail(404, 'That template is not in the community library (it may have been unpublished).');
  const items = await q('SELECT text, required_photo_stage FROM field_checklist_template_items WHERE template_id=? ORDER BY position', [tpl.id]);
  if (!items.length) fail(400, 'That template has no items to copy.');
  return store.createTemplate(scope, { name: tpl.name, items: items.map(i => ({ text: i.text, required_photo_stage: i.required_photo_stage })), source: 'community' });
}
// A template this project may add to a job: its own, or a shared one from another project of the same workspace.
export async function usableTemplate(db, scope, id) {  const row = await db.get('SELECT * FROM field_checklist_templates WHERE id=? AND workspace_id=? AND (project_id=? OR shared=1)', [idOf(id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'Template not found');
  return row;
}

// "Draft with AI": a short job description in, 6-12 items out, as a draft the user edits before saving. Uses the
// shared Claude client (model from config, spend reserved against the workspace budget like every other AI run).
// Nothing is saved here; the Checklists page shows the draft in the New template form. Without a key the page says
// so and the button is disabled; a post without a key is refused.
export const AI_MIN_ITEMS = 6;
export const AI_MAX_ITEMS = 12;
const AI_SYSTEM = [
  'You write job checklists for a small roofing and property repair company. Reply with JSON only: an object',
  '{"name": "<short template name, at most 60 characters>", "items": [{"text": "<one step, imperative, at most 120 characters>", "kind": "check" | "text" | "number" | "photo", "photo_stage": null | "before" | "during" | "after" | "damage" | "materials"}]}.',
  `Give between ${AI_MIN_ITEMS} and ${AI_MAX_ITEMS} items in the order the crew does them. Use kind "photo" with a photo_stage for steps that are`,
  'a photograph; "number" for a measurement or count; "text" for something to write down; "check" otherwise.',
  'Plain words, no prices, no brand names, no numbers you were not given.',
].join(' ');
export function aiState() {
  const configured = !!deps.configured();
  return { configured, needs: configured ? null : needsClaude(), min_items: AI_MIN_ITEMS, max_items: AI_MAX_ITEMS };
}
function cleanDraftItems(raw) {
  const items = [];
  for (const it of Array.isArray(raw) ? raw : []) {
    const text = str(typeof it === 'string' ? it : it?.text, { max: 255, label: 'Item' });
    if (!text) continue;
    const kind = ITEM_KINDS.includes(String(it?.kind || '').toLowerCase()) ? String(it.kind).toLowerCase() : 'check';
    const stageRaw = String(it?.photo_stage ?? it?.required_photo_stage ?? '').toLowerCase();
    const required_photo_stage = store.PHOTO_STAGES.includes(stageRaw) ? stageRaw : null;
    items.push({ text, kind, required_photo_stage: kind === 'photo' ? (required_photo_stage || 'other') : required_photo_stage });
    if (items.length >= AI_MAX_ITEMS) break;
  }
  return items;
}
export async function draftTemplateWithAI(scope, input) {
  const description = str(input.description, { max: 1000, min: 1, label: 'Job description' });
  if (description.length < 8) fail(400, 'Describe the job in a few more words');
  if (!deps.configured()) fail(409, 'AI is not configured: add ANTHROPIC_API_KEY and restart. No draft was made.');
  let out;
  try { out = await deps.complete({ system: AI_SYSTEM, user: `Job: ${description}`, maxTokens: 1500 }); }
  catch (e) { fail(502, `AI draft failed: ${e.message}`); }
  const json = parseJsonLoose(out?.text || '');
  const items = cleanDraftItems(json?.items ?? json);
  if (items.length < AI_MIN_ITEMS) fail(502, `AI returned ${items.length} usable item${items.length === 1 ? '' : 's'}; it needs at least ${AI_MIN_ITEMS}. Try a fuller description.`);
  const name = str(json?.name, { max: 60, label: 'Name' }) || description.slice(0, 60);
  await tx(db => activity(db, scope, 'field.checklist_template.ai_drafted', null, `${items.length} items for: ${description.slice(0, 200)}`));
  return { draft: true, saved: false, name, description, items, model: out?.model || null, usage: out?.usage || null, source: 'ai' };
}

// ---- r12-jobs (round 12, track 2, migration 129): BQ-25 inspection forms ----
// Dropdown items carry their choices (options: a JSON array of strings in a TEXT column); date items hold YYYY-MM-DD;
// paragraph items hold long text. A checklist prints as a PDF (checklistPdf): every shown item, its answer, who and when,
// the note, and up to three thumbnails for each photo item (photos filed to that item, EXIF already stripped by
// photos.readThumb). Money is never printed: a checklist holds none, and the job's price, costs and totals are not read.
export const PARAGRAPH_MAX = 5000;
export const MAX_OPTIONS = 30;
export const OPTION_MAX = 80;
export function dateOf(v) {
  const s = String(v ?? '').trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  if (!d || d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3] || +m[1] < 1900 || +m[1] > 2200) fail(400, 'Enter a date like 2026-10-06');
  return s;
}
// Stored options (TEXT holding JSON) -> array of strings, or null.
export function parseOptions(v) {
  if (v == null || v === '') return null;
  if (Array.isArray(v)) return v.map(String);
  try { const a = JSON.parse(v); return Array.isArray(a) ? a.map(String) : null; } catch { return null; }
}
// Typed options (one per line, or comma-separated, or an array) -> a clean list without duplicates.
export function optionsOf(raw, label = 'Options') {
  let list = raw;
  if (typeof raw === 'string') list = raw.includes('\n') ? raw.split(/\r?\n/) : raw.split(',');
  list = [].concat(list ?? []).map(o => String(o ?? '').trim()).filter(Boolean);
  const out = [];
  for (const o of list) {
    if (o.length > OPTION_MAX) fail(400, `${label}: each option is at most ${OPTION_MAX} characters`);
    if (!out.some(x => x.toLowerCase() === o.toLowerCase())) out.push(o);
  }
  if (out.length > MAX_OPTIONS) fail(400, `${label}: at most ${MAX_OPTIONS} options`);
  return out;
}
const needTwo = (pos, text) => fail(400, `Item ${pos} ("${String(text).slice(0, 60)}"): a dropdown needs at least two options, one per line or separated by commas`);
// The options of each kept row of a template editor or a blank checklist, aligned with store.itemsOf (blank rows are
// dropped there, so position N is the Nth non-blank row). A dropdown with fewer than two options is a 400 naming the
// item. Returns [{ position, options }] for the dropdown rows only.
export function rowOptions(input) {
  let texts; let kinds; let opts;
  if (input.item_text !== undefined) {
    texts = [].concat(input.item_text); kinds = [].concat(input.item_kind ?? []); opts = [].concat(input.item_options ?? []);
  } else if (Array.isArray(input.items)) {
    texts = input.items.map(i => (i && typeof i === 'object' ? i.text : i));
    kinds = input.items.map(i => (i && typeof i === 'object' ? i.kind : null));
    opts = input.items.map(i => (i && typeof i === 'object' ? i.options : null));
  } else return [];
  const out = []; let pos = 0;
  texts.forEach((t, i) => {
    const text = String(t ?? '').trim();
    if (!text) return;
    pos++;
    if (String(kinds[i] ?? '').trim().toLowerCase() !== 'dropdown') return;
    const list = optionsOf(opts[i], `Item ${pos} ("${text.slice(0, 60)}") options`);
    if (list.length < 2) needTwo(pos, text);
    out.push({ position: pos, options: list });
  });
  return out;
}
// One new item on a job ('add-item'): its options, or null when it is not a dropdown.
export function itemOptions(input) {
  if (String(input.kind ?? '').trim().toLowerCase() !== 'dropdown') return null;
  const text = String(input.text ?? '').trim();
  const list = optionsOf(input.options, `"${text.slice(0, 60)}" options`);
  if (list.length < 2) fail(400, `"${text.slice(0, 60)}": a dropdown needs at least two options, one per line or separated by commas`);
  return list;
}
export async function saveTemplateOptions(scope, templateId, rows) {
  if (!rows?.length) return;
  const own = await q('SELECT id FROM field_checklist_templates WHERE id=? AND workspace_id=? AND project_id=?', [templateId, scope.workspaceId, scope.projectId]);
  if (!own.length) return;
  for (const r of rows) await q('UPDATE field_checklist_template_items SET options=? WHERE template_id=? AND position=?', [JSON.stringify(r.options), templateId, r.position]);
}
// Copies a template's dropdown options onto the checklist just made from it (same positions; store copies the rest).
export async function copyTemplateOptions(scope, checklistId) {
  await q(`UPDATE field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id
    JOIN field_checklist_template_items t ON t.template_id=c.template_id AND t.position=i.position
    SET i.options=t.options WHERE c.id=? AND c.workspace_id=? AND c.project_id=? AND t.options IS NOT NULL AND i.kind='dropdown'`, [checklistId, scope.workspaceId, scope.projectId]);
}
export async function saveChecklistOptions(scope, checklistId, rows) {
  for (const r of rows || []) {
    await q(`UPDATE field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id SET i.options=?
      WHERE c.id=? AND c.workspace_id=? AND c.project_id=? AND i.position=?`, [JSON.stringify(r.options), checklistId, scope.workspaceId, scope.projectId, r.position]);
  }
}
export async function saveItemOptions(scope, itemId, options) {
  if (!options) return;
  await q(`UPDATE field_checklist_items i JOIN field_checklists c ON c.id=i.checklist_id SET i.options=?
    WHERE i.id=? AND c.workspace_id=? AND c.project_id=?`, [JSON.stringify(options), itemId, scope.workspaceId, scope.projectId]);
}

// ---------- PDF of one checklist ----------
const PW = 612, PH = 792, PM = 40;
// Helvetica is WinAnsi: fold accents, anything else becomes '?' (same rule as src/field/pdf.js winAnsi).
const ansi = s => [...String(s ?? '').normalize('NFD').replace(/\p{M}+/gu, '')].map(ch => { const c = ch.codePointAt(0); return (c >= 0x20 && c <= 0x7e) || (c >= 0xa0 && c <= 0xff) ? ch : '?'; }).join('');
function wrap(font, text, size, width) {
  const lines = [];
  for (const para of String(text ?? '').split(/\n/)) {
    let line = '';
    for (const word of ansi(para).split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width) { line = next; continue; }
      if (line) lines.push(line);
      line = word;
      while (font.widthOfTextAtSize(line, size) > width && line.length > 1) { let cut = line.length - 1; while (cut > 1 && font.widthOfTextAtSize(line.slice(0, cut), size) > width) cut--; lines.push(line.slice(0, cut)); line = line.slice(cut); }
    }
    lines.push(line);
  }
  return lines;
}
// list: one checklist as store.readJob returns it ({ name, items[{ position, text, kind, done, value, note,
// done_by_name, done_at_et, visible, required_photo_stage }], progress }); job: { job_code, status }; thumbs: item id ->
// [JPEG buffers]. Deterministic bytes for the same input (fixed creation dates, no "printed at" time).
export async function checklistPdf({ list, job, business = '', thumbs = {} }) {
  const { PDFDocument, StandardFonts, rgb } = await import('@cantoo/pdf-lib');
  const doc = await PDFDocument.create();
  doc.setCreationDate(new Date(0)); doc.setModificationDate(new Date(0));
  doc.setProducer('RankHub'); doc.setCreator('RankHub Field'); doc.setTitle(ansi(`Checklist ${list.name} ${job.job_code}`));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const GREY = rgb(0.4, 0.4, 0.4), BLACK = rgb(0, 0, 0);
  let page; let y; let pageNo = 0;
  const newPage = () => {
    page = doc.addPage([PW, PH]); pageNo++; y = PH - PM;
    page.drawText(ansi(`${business ? `${business} - ` : ''}${job.job_code}`), { x: PM, y: 24, size: 8, font, color: GREY });
    page.drawText(`Page ${pageNo}`, { x: PW - PM - 40, y: 24, size: 8, font, color: GREY });
  };
  const need = h => { if (y - h < PM + 10) newPage(); };
  const text = (s, { size = 10, f = font, color = BLACK, x = PM, width = PW - 2 * PM } = {}) => {
    for (const line of wrap(f, s, size, width)) { need(size + 4); page.drawText(line, { x, y: y - size, size, font: f, color }); y -= size + 4; }
  };
  newPage();
  text(`Checklist: ${list.name}`, { size: 16, f: bold });
  const p = list.progress || {};
  text(`Job ${job.job_code}${job.status ? ` - ${job.status}` : ''}${p.total != null ? ` - ${p.done}/${p.total} done` : ''}`, { size: 10, color: GREY });
  y -= 8;
  for (const it of (list.items || []).filter(i => i.visible !== false)) {
    need(40);
    const box = Number(it.done) ? '[x]' : '[ ]';
    text(`${box} ${it.position}. ${it.text}`, { size: 11, f: bold });
    const meta = [it.kind && it.kind !== 'check' ? it.kind : '', it.required_photo_stage ? `photo: ${it.required_photo_stage}` : '', Number(it.done) ? `done${it.done_by_name ? ` by ${it.done_by_name}` : ''}${it.done_at_et ? ` ${it.done_at_et} ET` : ''}` : 'not done'].filter(Boolean).join(' - ');
    text(meta, { size: 9, color: GREY, x: PM + 18, width: PW - 2 * PM - 18 });
    if (it.value != null && String(it.value) !== '') text(`Answer: ${it.value}`, { size: 10, x: PM + 18, width: PW - 2 * PM - 18 });
    if (it.note) text(`Note: ${it.note}`, { size: 10, x: PM + 18, width: PW - 2 * PM - 18 });
    const pics = thumbs[it.id] || [];
    if (pics.length) {
      const H = 90; need(H + 8);
      let x = PM + 18;
      for (const buf of pics.slice(0, 3)) {
        try {
          const img = await doc.embedJpg(buf);
          const k = Math.min(H / img.height, 140 / img.width);
          const w = img.width * k; const h = img.height * k;
          page.drawImage(img, { x, y: y - h, width: w, height: h });
          x += w + 8;
        } catch { /* a thumb that is not a JPEG is skipped */ }
      }
      y -= H + 8;
    }
    y -= 6;
  }
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}
// ---- end r12-jobs ----
