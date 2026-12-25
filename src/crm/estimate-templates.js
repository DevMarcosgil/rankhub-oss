// src/crm/estimate-templates.js — the estimate template library, structured scope, auto-scope and the spec library
// (2026-10-07, spec docs/superpowers/specs/2026-10-07-estimate-templates-design.md).
// A template is a reusable estimate: overview, scope bullets, line items, terms, exclusions, payment schedule and the
// spec sheets to cite. Applying one COPIES its content onto a crm_documents draft (payments.js); the document's lines
// are its own from then on, so adding or removing lines never touches the template. Saving a document as a template
// copies the other way. Scope is a JSON array of { heading, text, source } where source is template | line | manual;
// buildScope regenerates the template/line entries from the lines (product scope text, then the spec library, then the
// description) and keeps every manual one. Nothing here prices anything: a template line's price is the last price
// Marcos used; the document line is what the customer sees. Spec sheets with workspace_id NULL are the shared seed from
// data/spec-sheets.json (built from the manufacturer PDS in the Second Brain); loading is an idempotent upsert on sku_key.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { q, one } from '../db.js';
import { checkDocumentOffices } from './product-locations.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { centsOf, milliOf, UNITS, recompute, jobNumberFor } from './payments.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.resolve(here, '../../data');

export const CATEGORIES = [
  ['shingle-replacement', 'Shingle roof replacement'], ['shingle-repair', 'Shingle repair'], ['flat-tpo', 'Flat roof: TPO'],
  ['flat-pvc', 'Flat roof: PVC / Duro-Last'], ['flat-epdm', 'Flat roof: EPDM'], ['flat-coating', 'Flat roof coating'], ['metal', 'Metal roof'],
  ['leak-repair', 'Leak repair'], ['chimney-flashing', 'Chimney and flashing'], ['gutters', 'Gutters and drainage'],
  ['carpentry-rot', 'Carpentry and rot repair'], ['siding', 'Siding'], ['deck-framing', 'Decking and framing'],
  ['interior-buildout', 'Interior build-out'], ['commercial', 'Commercial'], ['other', 'Other'],
];
export const CATEGORY_KEYS = CATEGORIES.map(([k]) => k);
export const categoryLabel = (k) => (CATEGORIES.find(([c]) => c === k) || [k, k])[1];
export const KINDS = ['estimate', 'invoice', 'both'];
export const SCOPE_SOURCES = ['template', 'line', 'manual'];
export const MAX_LINES = 100;
export const MAX_SCOPE = 60;
export const MAX_SPECS = 30;
export const TITLE_TAGS = ['customer', 'address', 'job', 'today', 'title'];

// ---------- JSON helpers (TEXT columns; MariaDB has no real JSON type) ----------
export const parse = (v, fb) => { if (v == null || v === '') return fb; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return fb; } };
const dump = (v) => (v == null ? null : JSON.stringify(v));

// ---------- scope: "Heading: text" per line <-> [{ heading, text, source }] ----------
export function scopeFromText(text, source = 'manual') {
  const out = [];
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    const line = raw.replace(/^\s*[-•●*]\s*/, '').trim();
    if (!line) continue;
    const m = /^([^:]{2,60}):\s*(.+)$/.exec(line);
    out.push(m ? { heading: m[1].trim(), text: m[2].trim(), source } : { heading: '', text: line, source });
    if (out.length >= MAX_SCOPE) break;
  }
  return out;
}
export const scopeToText = (scope) => (Array.isArray(scope) ? scope : []).map((s) => (s.heading ? `${s.heading}: ${s.text}` : s.text)).join('\n');
function cleanScope(v) {
  const arr = Array.isArray(v) ? v : typeof v === 'string' ? (v.trim().startsWith('[') ? parse(v, []) : scopeFromText(v)) : [];
  return arr.filter((s) => s && typeof s === 'object').slice(0, MAX_SCOPE).map((s) => ({
    heading: str(s.heading, { max: 60, label: 'Scope heading' }), text: str(s.text, { max: 1000, label: 'Scope text' }),
    source: SCOPE_SOURCES.includes(s.source) ? s.source : 'manual',
  })).filter((s) => s.text);
}

// ---------- lines: form rows or JSON -> [{ description, unit, quantity, unit_price_cents, taxable, scope_heading, scope_text, spec_key }] ----------
const arr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const truthy = (v) => ['1', 'true', 'on', true, 1].includes(v);
export function linesFromInput(input = {}) {
  let rows;
  if (typeof input.lines === 'string' && input.lines.trim().startsWith('[')) rows = parse(input.lines, []);
  else if (Array.isArray(input.lines)) rows = input.lines;
  else {
    const d = arr(input.line_description); const u = arr(input.line_unit); const qy = arr(input.line_quantity); const p = arr(input.line_unit_price); const t = arr(input.line_taxable);
    const sh = arr(input.line_scope_heading); const st = arr(input.line_scope_text); const sk = arr(input.line_spec_key);
    rows = d.map((desc, i) => ({ description: desc, unit: u[i], quantity: qy[i], unit_price: p[i], taxable: t[i] === undefined ? 1 : t[i], scope_heading: sh[i], scope_text: st[i], spec_key: sk[i] }));
  }
  const out = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const description = str(r.description, { max: 500, label: 'Line description' });
    if (!description) continue; // a blank row in the form is skipped, not an error
    const price = r.unit_price_cents != null && r.unit_price_cents !== '' ? BigInt(Math.round(Number(r.unit_price_cents))) : centsOf(r.unit_price ?? 0, 'Unit price');
    const qtyMilli = r.quantity_milli != null && r.quantity_milli !== '' ? BigInt(Math.round(Number(r.quantity_milli))) : milliOf(r.quantity ?? '1');
    out.push({
      description, unit: UNITS.includes(r.unit) ? r.unit : 'each', quantity: Number(qtyMilli) / 1000, unit_price_cents: Number(price),
      taxable: truthy(r.taxable) || r.taxable === undefined ? 1 : 0,
      scope_heading: str(r.scope_heading, { max: 60, label: 'Scope heading' }), scope_text: str(r.scope_text, { max: 1000, label: 'Scope text' }),
      spec_key: str(r.spec_key, { max: 120, label: 'Spec key' }),
    });
    if (out.length >= MAX_LINES) break;
  }
  return out;
}
const specKeys = (v) => {
  const list = typeof v === 'string' && v.trim().startsWith('[') ? parse(v, []) : typeof v === 'string' ? v.split(/[\n,]/) : arr(v);
  return [...new Set(list.map((s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '-')).filter(Boolean))].slice(0, MAX_SPECS);
};

// ---------- templates ----------
export function shapeTemplate(r) {
  if (!r) return null;
  return { ...r, scope: parse(r.scope, []), lines: parse(r.lines, []), spec_refs: parse(r.spec_refs, []), pinned: !!r.pinned, category_label: categoryLabel(r.category) };
}
async function ownedTemplate(db, scope, id, lock = false) {
  const t = await db.get(`SELECT * FROM crm_estimate_templates WHERE id=? AND workspace_id=? AND project_id=?${lock ? ' FOR UPDATE' : ''}`, [idOf(id, 'Template'), scope.workspaceId, scope.projectId]);
  if (!t) fail(404, 'Template not found');
  return t;
}
export async function listTemplates(scope, { category = '', archived = false, search = '', kind = '' } = {}) {
  const where = ['workspace_id=?', 'project_id=?', archived ? 'archived_at IS NOT NULL' : 'archived_at IS NULL'];
  const args = [scope.workspaceId, scope.projectId];
  if (category && CATEGORY_KEYS.includes(category)) { where.push('category=?'); args.push(category); }
  if (kind && kind !== 'both') { where.push("(kind=? OR kind='both')"); args.push(kind); }
  if (search) { where.push('(name LIKE ? OR tags LIKE ? OR title_pattern LIKE ?)'); const s = `%${String(search).slice(0, 60)}%`; args.push(s, s, s); }
  const rows = await q(`SELECT * FROM crm_estimate_templates WHERE ${where.join(' AND ')} ORDER BY pinned DESC, position, use_count DESC, last_used_at DESC, name LIMIT 500`, args);
  return rows.map(shapeTemplate);
}
export async function readTemplate(scope, id) { return shapeTemplate(await ownedTemplate({ get: one }, scope, id)); }
function templateFields(input, base = null) {
  const has = (k) => input[k] !== undefined;
  const text = (k, max) => (has(k) ? str(input[k], { max, label: k }) : base?.[k] ?? '');
  const f = {
    name: has('name') ? str(input.name, { max: 120, min: 1, label: 'Template name' }) : base?.name ?? fail(400, 'Template name is required'),
    category: has('category') ? (CATEGORY_KEYS.includes(input.category) ? input.category : 'other') : base?.category ?? 'other',
    kind: has('kind') ? (KINDS.includes(input.kind) ? input.kind : 'both') : base?.kind ?? 'both',
    title_pattern: text('title_pattern', 160), overview: text('overview', 4000), terms: text('terms', 4000), exclusions: text('exclusions', 4000), payment_schedule: text('payment_schedule', 2000),
    tags: text('tags', 255),
    pinned: has('pinned') ? (truthy(input.pinned) ? 1 : 0) : base?.pinned ?? 0,
    position: has('position') ? Math.max(0, Math.min(9999, Number(input.position) || 0)) : base?.position ?? 0,
    scope: has('scope') || has('scope_text') ? cleanScope(input.scope ?? input.scope_text).map((s) => ({ ...s, source: 'template' })) : parse(base?.scope, []),
    lines: has('lines') || has('line_description') ? linesFromInput(input) : parse(base?.lines, []),
    // The editor's multi-select posts spec_keys only when something is selected; spec_form=1 marks that the form had the
    // control, so clearing every selection clears the refs. API callers may post spec_refs (JSON or comma list).
    spec_refs: has('spec_keys') || has('spec_refs') || input.spec_form === '1' ? specKeys(input.spec_keys ?? input.spec_refs ?? []) : parse(base?.spec_refs, []),
  };
  return f;
}
const COLS = ['name', 'category', 'kind', 'title_pattern', 'overview', 'terms', 'exclusions', 'payment_schedule', 'tags', 'pinned', 'position'];
export async function upsertTemplate(scope, input = {}) {
  return tx(async (db) => {
    const base = input.template_id ? await ownedTemplate(db, scope, input.template_id, true) : null;
    if (base && input.revision != null && input.revision !== '' && Number(input.revision) !== base.revision) fail(409, 'This template changed. Refresh before saving.');
    const f = templateFields(input, base);
    const dup = await db.get('SELECT id FROM crm_estimate_templates WHERE project_id=? AND name=? AND id<>?', [scope.projectId, f.name, base?.id ?? 0]);
    if (dup) fail(409, `A template named "${f.name}" already exists`);
    const vals = [...COLS.map((c) => f[c]), dump(f.scope), dump(f.lines), dump(f.spec_refs)];
    if (base) {
      await db.run(`UPDATE crm_estimate_templates SET ${COLS.map((c) => `${c}=?`).join(', ')}, scope=?, \`lines\`=?, spec_refs=?, revision=revision+1 WHERE id=?`, [...vals, base.id]);
      await activity(db, scope, 'estimate_template.updated', base.id, f.name);
      return { id: base.id, revision: base.revision + 1 };
    }
    const r = await db.run(`INSERT INTO crm_estimate_templates (workspace_id, project_id, ${COLS.join(', ')}, scope, \`lines\`, spec_refs, source_document_id, starter_key, created_by) VALUES (?,?,${COLS.map(() => '?').join(',')},?,?,?,?,?,?)`,
      [scope.workspaceId, scope.projectId, ...vals, input.source_document_id ? idOf(input.source_document_id, 'Document') : null, input.starter_key ? String(input.starter_key).slice(0, 60) : null, scope.userId ?? null]);
    await activity(db, scope, 'estimate_template.created', r.insertId, f.name);
    return { id: r.insertId, revision: 1 };
  });
}
export async function archiveTemplate(scope, input = {}) {
  return tx(async (db) => {
    const t = await ownedTemplate(db, scope, input.template_id, true);
    await db.run('UPDATE crm_estimate_templates SET archived_at=? WHERE id=?', [truthy(input.restore) ? null : new Date(), t.id]);
    await activity(db, scope, truthy(input.restore) ? 'estimate_template.restored' : 'estimate_template.archived', t.id, t.name);
    return { id: t.id };
  });
}
export async function duplicateTemplate(scope, input = {}) {
  const t = await readTemplate(scope, input.template_id);
  let name = str(input.name || `${t.name} (copy)`, { max: 120, min: 1, label: 'Template name' });
  if (input.name) { if (await one('SELECT id FROM crm_estimate_templates WHERE project_id=? AND name=?', [scope.projectId, name])) fail(409, `A template named "${name}" already exists`); }
  else for (let n = 2; await one('SELECT id FROM crm_estimate_templates WHERE project_id=? AND name=?', [scope.projectId, name]); n++) name = `${t.name} (copy ${n})`;
  return upsertTemplate(scope, { ...t, template_id: undefined, id: undefined, name, pinned: '0', starter_key: null, source_document_id: t.source_document_id || undefined, lines: t.lines, scope: t.scope, spec_refs: t.spec_refs });
}
// Prev / Next cycling: the template after (or before) the current one, inside the chosen category when one is given,
// wrapping at the ends; with no current one, the first. The order is STABLE (pinned, position, name), not the Templates
// tab's most-used-first order, because applying a template bumps its use count and would reshuffle the ring mid-cycle.
export async function nextTemplate(scope, { category = '', current_id = null, dir = 'next', kind = '' } = {}) {
  const list = (await listTemplates(scope, { category, kind })).sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (a.position - b.position) || a.name.localeCompare(b.name));
  if (!list.length) return null;
  const i = list.findIndex((t) => Number(t.id) === Number(current_id));
  if (i < 0) return list[0];
  const step = dir === 'prev' ? -1 : 1;
  return list[(i + step + list.length) % list.length];
}

// ---------- title tags ----------
export function renderTitle(pattern, ctx = {}) {
  return String(pattern || '').replace(/\{(\w+)\}/g, (m, k) => (TITLE_TAGS.includes(k) ? String(ctx[k] ?? '') : m)).replace(/\s{2,}/g, ' ').replace(/^[\s,·-]+|[\s,·-]+$/g, '').trim().slice(0, 160);
}
async function titleCtx(db, doc) {
  const c = await db.get('SELECT name FROM crm_contacts WHERE id=?', [doc.contact_id]);
  const j = doc.field_job_id ? await db.get('SELECT job_code, address FROM field_jobs WHERE id=?', [doc.field_job_id]) : null;
  return { customer: c?.name || '', address: j?.address || '', job: j?.job_code || '', today: new Date().toISOString().slice(0, 10), title: doc.title || '' };
}

// ---------- apply a template (or a previous document) to a draft ----------
// mode 'replace': texts, scope, spec refs and lines are replaced by the template's. mode 'lines': only the template's
// lines are appended (texts untouched). Lines are inserted as the document's own rows (product_id NULL).
export async function applyTemplateIn(db, scope, doc, tpl, { mode = 'replace' } = {}) {
  if (doc.status !== 'draft') fail(409, 'Only drafts can take a template');
  const lines = parse(tpl.lines, []);
  if (mode === 'replace') {
    const ctx = await titleCtx(db, doc);
    const title = tpl.title_pattern ? renderTitle(tpl.title_pattern, ctx) : doc.title;
    await db.run('UPDATE crm_documents SET title=?, notes=?, terms=?, scope=?, exclusions=?, payment_schedule=?, spec_refs=?, template_id=? WHERE id=?', [
      (title || doc.title || '').slice(0, 160), String(tpl.overview || '').slice(0, 2000), String(tpl.terms || '').slice(0, 2000),
      dump(parse(tpl.scope, []).map((s) => ({ ...s, source: 'template' }))), tpl.exclusions || null, tpl.payment_schedule || null, dump(parse(tpl.spec_refs, [])), tpl.id ?? null, doc.id]);
    await db.run('DELETE FROM crm_document_lines WHERE document_id=? AND workspace_id=?', [doc.id, scope.workspaceId]);
  }
  const n0 = mode === 'replace' ? 0 : Number((await db.get('SELECT COUNT(*) AS n FROM crm_document_lines WHERE document_id=?', [doc.id])).n);
  if (n0 + lines.length > MAX_LINES) fail(400, `Use up to ${MAX_LINES} lines`);
  let pos = n0;
  for (const l of lines) {
    await db.run('INSERT INTO crm_document_lines (workspace_id, project_id, document_id, position, product_id, catalog_item_id, catalog_source, description, unit, quantity_milli, unit_price_cents, taxable, line_total_cents) VALUES (?,?,?,?,NULL,?,?,?,?,?,?,?,0)',
      [scope.workspaceId, scope.projectId, doc.id, pos++, l.catalog_item_id ?? null, l.catalog_source ?? null, String(l.description).slice(0, 500), UNITS.includes(l.unit) ? l.unit : 'each', String(Math.round(Number(l.quantity || 1) * 1000)), String(Math.round(Number(l.unit_price_cents || 0))), l.taxable ? 1 : 0]);
  }
  const fresh = await db.get('SELECT * FROM crm_documents WHERE id=?', [doc.id]);
  if (lines.some(line => line.catalog_item_id)) await checkDocumentOffices(db, scope, fresh);
  await recompute(db, fresh);
  if (tpl.id) await db.run('UPDATE crm_estimate_templates SET use_count=use_count+1, last_used_at=CURRENT_TIMESTAMP(3) WHERE id=?', [tpl.id]);
  return { id: doc.id, lines: lines.length, mode };
}
// A previous estimate or invoice as a template-shaped object (its lines carry the scope text they had, if any).
export async function templateFromDocumentIn(db, scope, documentId) {
  const d = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=?', [idOf(documentId, 'Document'), scope.workspaceId, scope.projectId]);
  if (!d) fail(404, 'Document not found');
  const rows = await db.all('SELECT * FROM crm_document_lines WHERE document_id=? AND workspace_id=? ORDER BY position, id', [d.id, scope.workspaceId]);
  const scopeArr = parse(d.scope, []);
  return {
    id: null, name: `${d.number || `draft #${d.id}`} ${d.title}`.trim(), category: 'other', kind: d.kind === 'credit' ? 'both' : d.kind, title_pattern: '', overview: d.notes || '', terms: d.terms || '',
    exclusions: d.exclusions || '', payment_schedule: d.payment_schedule || '', scope: scopeArr, spec_refs: parse(d.spec_refs, []), source_document_id: d.id,
    lines: rows.filter((l) => !Number(l.is_fee) && !(Number(l.is_optional) === 1 && Number(l.optional_selected) !== 1)).map((l) => ({
      ...(l.catalog_item_id ? { catalog_item_id: l.catalog_item_id, catalog_source: l.catalog_source } : l.product_id ? { catalog_item_id: l.product_id, catalog_source: 'crm' } : {}),
      description: l.description, unit: l.unit, quantity: Number(l.quantity_milli) / 1000, unit_price_cents: Number(l.unit_price_cents), taxable: Number(l.taxable) ? 1 : 0, scope_heading: '', scope_text: '', spec_key: '' })),
  };
}
export async function applyTemplate(scope, input = {}) {
  return tx(async (db) => {
    const doc = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.document_id, 'Document'), scope.workspaceId, scope.projectId]);
    if (!doc) fail(404, 'Document not found');
    const tpl = input.from_document_id ? await templateFromDocumentIn(db, scope, input.from_document_id) : shapeTemplate(await ownedTemplate(db, scope, input.template_id));
    const out = await applyTemplateIn(db, scope, doc, tpl, { mode: input.mode === 'lines' ? 'lines' : 'replace' });
    await activity(db, scope, 'estimate.template_applied', doc.id, tpl.name);
    return { ...out, template_id: tpl.id ?? null, name: tpl.name };
  });
}
// Called by payments.createDocument right after the INSERT when the form named a template or a previous document.
export async function applyOnCreate(db, scope, docId, input) {
  if (!input.template_id && !input.from_document_id) return null;
  const doc = await db.get('SELECT * FROM crm_documents WHERE id=?', [docId]);
  const tpl = input.from_document_id ? await templateFromDocumentIn(db, scope, input.from_document_id) : shapeTemplate(await ownedTemplate(db, scope, input.template_id));
  const out = await applyTemplateIn(db, scope, doc, tpl, { mode: 'replace' });
  if (input.title && String(input.title).trim()) await db.run('UPDATE crm_documents SET title=? WHERE id=?', [str(input.title, { max: 160, label: 'Title' }), docId]); // a typed title wins over the pattern
  return out;
}

// ---------- save a document as a template ----------
// Copies the document's texts, scope and lines into a new template (or, with replace_template=1 and a template_id on the
// document, over the template it came from). The customer's name is turned back into {customer} in the title.
export async function saveDocumentAsTemplate(scope, input = {}) {
  const src = await templateFromDocumentIn({ get: one, all: q }, scope, input.document_id);
  const d = await one('SELECT * FROM crm_documents WHERE id=?', [src.source_document_id]);
  const ctx = await titleCtx({ get: one }, d);
  let pattern = d.title || '';
  for (const k of ['customer', 'address', 'job']) if (ctx[k] && pattern.includes(ctx[k])) pattern = pattern.split(ctx[k]).join(`{${k}}`);
  const existing = truthy(input.replace_template) && d.template_id ? await one('SELECT * FROM crm_estimate_templates WHERE id=? AND workspace_id=? AND project_id=?', [d.template_id, scope.workspaceId, scope.projectId]) : null;
  const name = str(input.name || (existing ? existing.name : `${d.title || 'Estimate'} (from ${d.number || `draft #${d.id}`})`), { max: 120, min: 1, label: 'Template name' });
  // One write path: upsertTemplate does the duplicate-name check, the COLS mapping, the activity row and the revision bump.
  const r = await upsertTemplate(scope, {
    template_id: existing ? existing.id : undefined, name, category: CATEGORY_KEYS.includes(input.category) ? input.category : existing?.category || 'other', kind: existing?.kind || src.kind,
    title_pattern: pattern, overview: src.overview, terms: src.terms, exclusions: src.exclusions, payment_schedule: src.payment_schedule, tags: existing?.tags || str(input.tags, { max: 255, label: 'Tags' }),
    scope: src.scope, lines: src.lines, spec_refs: src.spec_refs, source_document_id: d.id,
  });
  if (existing) await q('UPDATE crm_estimate_templates SET source_document_id=? WHERE id=?', [d.id, existing.id]);
  await q('UPDATE crm_documents SET template_id=? WHERE id=?', [r.id, d.id]);
  return { template_id: Number(r.id), name, lines: src.lines.length, replaced: !!existing };
}

// ---------- duplicate a document into a new draft ----------
export async function duplicateDocument(scope, input = {}) {
  return tx(async (db) => {
    const tpl = await templateFromDocumentIn(db, scope, input.document_id);
    const src = await db.get('SELECT * FROM crm_documents WHERE id=?', [tpl.source_document_id]);
    const contactId = input.contact_id ? idOf(input.contact_id, 'Contact') : src.contact_id;
    const c = await db.get('SELECT id FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND merged_into_id IS NULL AND deleted_at IS NULL', [contactId, scope.workspaceId, scope.projectId]);
    if (!c) fail(404, 'Contact not found');
    const kind = src.kind === 'credit' ? 'estimate' : src.kind;
    const jobId = Number(c.id) === Number(src.contact_id) ? src.field_job_id : null;
    const number = await jobNumberFor(db, scope, kind, jobId); // the job ID numbers the copy too (26-90-Rosemary-2)
    const r = await db.run(`INSERT INTO crm_documents (workspace_id, project_id, kind, number, contact_id, field_job_id, title, currency, discount_cents, tax_rate_bp, tax_rate_id, notes, terms, scope, exclusions, payment_schedule, spec_refs, template_id, public_token, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [scope.workspaceId, scope.projectId, kind, number, c.id, jobId, src.title, src.currency, src.discount_cents, src.tax_rate_bp, src.tax_rate_id ?? null,
      src.notes, src.terms, src.scope, src.exclusions, src.payment_schedule, src.spec_refs, src.template_id, null, scope.userId ?? null]);
    if (Number(src.tax_inclusive) === 1) await db.run('UPDATE crm_documents SET tax_inclusive=1 WHERE id=? AND workspace_id=? AND project_id=?', [r.insertId, scope.workspaceId, scope.projectId]); // W6.3: a copy is priced the way its source was
    const doc = await db.get('SELECT * FROM crm_documents WHERE id=?', [r.insertId]);
    await applyTemplateIn(db, scope, doc, { ...tpl, id: null, title_pattern: '', overview: src.notes, terms: src.terms, scope: parse(src.scope, []), exclusions: src.exclusions, payment_schedule: src.payment_schedule, spec_refs: parse(src.spec_refs, []) }, { mode: 'lines' });
    await activity(db, scope, `${kind}.created`, r.insertId, `Copy of ${src.number || `draft #${src.id}`}`);
    return { id: r.insertId, kind };
  });
}

// ---------- scope sections on a document ----------
export async function updateSections(db, scope, doc, input) {
  const sets = []; const args = [];
  if (input.scope_text !== undefined || input.scope !== undefined) {
    const cur = parse(doc.scope, []); const next = cleanScope(input.scope ?? input.scope_text);
    // A bullet typed by hand is manual; one that still equals a template/line bullet keeps its source so Build scope can refresh it.
    const keyed = new Map(cur.map((s) => [`${s.heading}|${s.text}`, s.source]));
    sets.push('scope=?'); args.push(dump(next.map((s) => ({ ...s, source: keyed.get(`${s.heading}|${s.text}`) || 'manual' }))));
  }
  if (input.exclusions !== undefined) { sets.push('exclusions=?'); args.push(str(input.exclusions, { max: 4000, label: 'Exclusions' }) || null); }
  if (input.payment_schedule !== undefined) { sets.push('payment_schedule=?'); args.push(str(input.payment_schedule, { max: 2000, label: 'Payment schedule' }) || null); }
  if (input.spec_keys !== undefined || input.spec_refs !== undefined || input.spec_form === '1') { sets.push('spec_refs=?'); args.push(dump(specKeys(input.spec_keys ?? input.spec_refs ?? []))); }
  if (!sets.length) return false;
  await db.run(`UPDATE crm_documents SET ${sets.join(', ')} WHERE id=?`, [...args, doc.id]);
  return true;
}

// Notepad (Marcos 10/07): a free text box on every document, internal, never printed; saved on any status.
export async function saveNotepad(scope, input = {}) {
  const text = str(input.notepad, { max: 20000, label: 'Notepad' });
  const r = await q('UPDATE crm_documents SET notepad=? WHERE id=? AND workspace_id=? AND project_id=?', [text || null, idOf(input.document_id, 'Document'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Document not found');
  return { id: Number(input.document_id), chars: text.length };
}

// ---------- auto-scope (deterministic, no credential) ----------
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const STOP = new Set(['and', 'the', 'with', 'for', 'of', 'to', 'in', 'on', 'at', 'a', 'an', 'new', 'install', 'installed', 'replace', 'remove', 'existing', 'all', 'per', 'each', 'roof', 'roofing']);
const tokens = (s) => norm(s).split(' ').filter((w) => w.length > 2 && !STOP.has(w));
// Best spec sheet for a line description: the sheet whose name shares the most tokens (at least two, or one when the
// description has a single token), ties broken by the shorter name.
export function matchSpec(description, sheets) {
  const t = new Set(tokens(description)); if (!t.size) return null;
  let best = null; let bestScore = 0;
  for (const s of sheets) {
    const nt = tokens(s.name); if (!nt.length) continue;
    let score = 0; for (const w of nt) if (t.has(w)) score++;
    const need = t.size === 1 ? 1 : 2;
    if (score >= need && (score > bestScore || (score === bestScore && best && s.name.length < best.name.length))) { best = s; bestScore = score; }
  }
  return best;
}
const headingOf = (description) => {
  const d = String(description).trim();
  const m = /^([^:–—-]{3,40})[:–—-]\s/.exec(d);
  if (m) return m[1].trim();
  const words = d.split(/\s+/).slice(0, 4).join(' ');
  return words.length > 40 ? words.slice(0, 40) : words;
};
const sentence = (s) => { const t = String(s || '').trim(); return t ? (/[.!?]$/.test(t) ? t : `${t}.`) : ''; };
// Rebuilds the template/line entries of a draft's scope from its lines; manual entries stay where they are (at the end
// in their own order). Returns the new scope. Pure given the lookups, so the test can call buildScopeFrom directly.
export function buildScopeFrom(lines, { products = new Map(), templateLines = [], sheets = [], current = [] } = {}) {
  const manual = current.filter((s) => s.source === 'manual');
  const seen = new Set(manual.map((s) => norm(`${s.heading}|${s.text}`)));
  const out = [];
  const tplByDesc = new Map(templateLines.filter((l) => l.scope_text).map((l) => [norm(l.description), l]));
  for (const l of lines) {
    const tl = tplByDesc.get(norm(l.description));
    const p = l.product_id ? products.get(Number(l.product_id)) : null;
    let entry;
    if (tl) entry = { heading: tl.scope_heading || headingOf(l.description), text: sentence(tl.scope_text), source: 'template' };
    else if (p?.scope_text) entry = { heading: headingOf(p.name), text: sentence(p.scope_text), source: 'line' };
    else {
      const sheet = matchSpec(l.description, sheets);
      entry = sheet && sheet.spec_line ? { heading: headingOf(l.description), text: `${sentence(l.description)} ${sentence(sheet.spec_line)}`.trim(), source: 'line', spec_key: sheet.sku_key }
        : { heading: headingOf(l.description), text: sentence(l.description), source: 'line' };
    }
    const k = norm(`${entry.heading}|${entry.text}`);
    if (seen.has(k)) continue; seen.add(k);
    out.push(entry);
    if (out.length + manual.length >= MAX_SCOPE) break;
  }
  return [...out, ...manual];
}
export async function buildScope(scope, input = {}) {
  return tx(async (db) => {
    const doc = await db.get('SELECT * FROM crm_documents WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [idOf(input.document_id, 'Document'), scope.workspaceId, scope.projectId]);
    if (!doc) fail(404, 'Document not found');
    if (doc.status !== 'draft') fail(409, 'Only drafts can be rebuilt');
    const lines = await db.all('SELECT * FROM crm_document_lines WHERE document_id=? AND workspace_id=? ORDER BY position, id', [doc.id, scope.workspaceId]);
    const ids = [...new Set(lines.map((l) => l.product_id).filter(Boolean))];
    const prodRows = ids.length ? await db.all(`SELECT id, name, scope_text FROM crm_products WHERE id IN (${ids.map(() => '?').join(',')}) AND workspace_id=?`, [...ids, scope.workspaceId]) : [];
    const tpl = doc.template_id ? await db.get('SELECT `lines` FROM crm_estimate_templates WHERE id=? AND workspace_id=?', [doc.template_id, scope.workspaceId]) : null;
    const sheets = await db.all('SELECT sku_key, name, spec_line FROM crm_spec_sheets WHERE active=1 AND (workspace_id IS NULL OR workspace_id=?)', [scope.workspaceId]);
    const next = buildScopeFrom(lines, { products: new Map(prodRows.map((p) => [Number(p.id), p])), templateLines: parse(tpl?.lines, []), sheets, current: parse(doc.scope, []) });
    const refs = new Set(parse(doc.spec_refs, []));
    for (const s of next) if (s.spec_key) refs.add(s.spec_key);
    await db.run('UPDATE crm_documents SET scope=?, spec_refs=?, revision=revision+1, updated_at=CURRENT_TIMESTAMP(3) WHERE id=?', [dump(next.map(({ spec_key, ...s }) => s)), dump([...refs].slice(0, MAX_SPECS)), doc.id]);
    await activity(db, scope, 'estimate.scope_built', doc.id, `${next.length} bullets`);
    return { id: doc.id, bullets: next.length, manual: next.filter((s) => s.source === 'manual').length, specs: refs.size };
  });
}

// ---------- spec library ----------
export const SPEC_CATEGORIES = ['membrane', 'adhesive', 'fastener', 'plate', 'flashing', 'edge-metal', 'coping', 'drain', 'insulation', 'cover-board', 'walkway', 'sealant', 'tool', 'metal-panel', 'shingle', 'underlayment', 'accessory', 'warranty', 'chart'];
export async function listSpecSheets(scope, { search = '', manufacturer = '', category = '', limit = 200, keys = null, plus = null } = {}) {
  // plus: keys that must be in the result whatever the search or cap (the editor's multi-select never drops a chosen ref)
  if (Array.isArray(plus) && plus.length && !Array.isArray(keys)) {
    const base = await listSpecSheets(scope, { search, manufacturer, category, limit });
    const have = new Set(base.map((r) => r.sku_key));
    const extra = await listSpecSheets(scope, { keys: plus.filter((k) => !have.has(k)) });
    return [...extra, ...base];
  }
  const where = ['active=1', '(workspace_id IS NULL OR workspace_id=?)']; const args = [scope?.workspaceId ?? 0];
  if (Array.isArray(keys)) { if (!keys.length) return []; where.push(`sku_key IN (${keys.map(() => '?').join(',')})`); args.push(...keys); }
  if (search) { const s = `%${String(search).slice(0, 60)}%`; where.push('(name LIKE ? OR manufacturer LIKE ? OR spec_line LIKE ? OR sku_key LIKE ?)'); args.push(s, s, s, s); }
  if (manufacturer) { where.push('manufacturer=?'); args.push(String(manufacturer).slice(0, 80)); }
  if (category && SPEC_CATEGORIES.includes(category)) { where.push('category=?'); args.push(category); }
  return q(`SELECT * FROM crm_spec_sheets WHERE ${where.join(' AND ')} ORDER BY manufacturer, category, name LIMIT ${Math.max(1, Math.min(1000, Number(limit) || 200))}`, args);
}
// RC-I: the document and template editors list the chosen sheets plus at most SPEC_PICK_LIMIT search matches, never the whole library.
export const SPEC_PICK_LIMIT = 30;
export async function specPickFor(scope, { search = '', chosen = [] } = {}) {
  const word = String(search || '').trim().slice(0, 60);
  const keys = (Array.isArray(chosen) ? chosen : []).slice(0, 100);
  if (!word) return keys.length ? listSpecSheets(scope, { keys }) : [];
  return listSpecSheets(scope, { search: word, limit: SPEC_PICK_LIMIT, plus: keys });
}
export async function specManufacturers() {
  return (await q('SELECT manufacturer, COUNT(*) AS n FROM crm_spec_sheets WHERE active=1 GROUP BY manufacturer ORDER BY n DESC, manufacturer')).map((r) => ({ manufacturer: r.manufacturer, n: Number(r.n) }));
}
export async function specCount() { return Number((await one('SELECT COUNT(*) AS n FROM crm_spec_sheets WHERE active=1')).n); }
const seedCache = new Map(); // file name -> parsed array; the seed files ship with the build and never change at runtime
export function readSeed(name) {
  if (seedCache.has(name)) return seedCache.get(name);
  const p = path.join(DATA, name);
  const v = fs.existsSync(p) ? parse(fs.readFileSync(p, 'utf8'), []) : [];
  const list = Array.isArray(v) ? v : [];
  seedCache.set(name, list);
  return list;
}
// Shared seed (workspace_id NULL): INSERT ... ON DUPLICATE KEY UPDATE on sku_key refreshes the SHARED rows and adds new
// sheets; a row a workspace added itself under the same key keeps its own text (the IF keeps every column as it is).
export async function loadSpecLibrary({ rows = null } = {}) {
  const list = rows || readSeed('spec-sheets.json');
  let n = 0;
  for (const r of list) {
    const key = String(r.sku_key || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 120);
    const name = String(r.name || '').trim().slice(0, 160);
    if (!key || !name) continue;
    await q(`INSERT INTO crm_spec_sheets (workspace_id, project_id, sku_key, name, manufacturer, category, unit, size, spec_line, install_notes, warranty_hint, url, source_file)
      VALUES (NULL, NULL, ?,?,?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE name=IF(workspace_id IS NULL, VALUES(name), name), manufacturer=IF(workspace_id IS NULL, VALUES(manufacturer), manufacturer), category=IF(workspace_id IS NULL, VALUES(category), category), unit=IF(workspace_id IS NULL, VALUES(unit), unit), size=IF(workspace_id IS NULL, VALUES(size), size), spec_line=IF(workspace_id IS NULL, VALUES(spec_line), spec_line), install_notes=IF(workspace_id IS NULL, VALUES(install_notes), install_notes), warranty_hint=IF(workspace_id IS NULL, VALUES(warranty_hint), warranty_hint), url=IF(workspace_id IS NULL, VALUES(url), url), source_file=IF(workspace_id IS NULL, VALUES(source_file), source_file)`,
      [key, name, String(r.manufacturer || '').slice(0, 80), SPEC_CATEGORIES.includes(r.category) ? r.category : 'accessory', String(r.unit || 'ea').slice(0, 12), String(r.thickness_or_size || r.size || '').slice(0, 80),
        String(r.spec_line || '').slice(0, 500), String(r.install_notes || '').slice(0, 1000), String(r.warranty_hint || '').slice(0, 300), String(r.url || '').slice(0, 500), String(r.source_file || '').slice(0, 200)]);
    n++;
  }
  return { loaded: n, total: await specCount() };
}
export async function upsertSpecSheet(scope, input = {}) {
  const key = String(input.sku_key || input.name || '').trim().toLowerCase().replace(/[^a-z0-9._-]/g, '-').slice(0, 120);
  const name = str(input.name, { max: 160, min: 1, label: 'Name' });
  if (!key) fail(400, 'Key is required');
  const existing = await one('SELECT id, workspace_id FROM crm_spec_sheets WHERE sku_key=?', [key]);
  if (existing && existing.workspace_id == null) fail(409, `"${key}" is a shared library sheet and cannot be edited; add your own under another key`);
  if (existing && Number(existing.workspace_id) !== Number(scope.workspaceId)) fail(409, 'That key belongs to another workspace');
  const vals = [name, str(input.manufacturer, { max: 80, label: 'Manufacturer' }), SPEC_CATEGORIES.includes(input.category) ? input.category : 'accessory', str(input.unit || 'ea', { max: 12, label: 'Unit' }), str(input.size, { max: 80, label: 'Size' }),
    str(input.spec_line, { max: 500, label: 'Spec line' }), str(input.install_notes, { max: 1000, label: 'Install notes' }), str(input.warranty_hint, { max: 300, label: 'Warranty' }), str(input.url, { max: 500, label: 'URL' })];
  if (input.url && !/^https?:\/\//i.test(input.url)) fail(400, 'URL must start with http:// or https://');
  if (existing) await q('UPDATE crm_spec_sheets SET name=?, manufacturer=?, category=?, unit=?, size=?, spec_line=?, install_notes=?, warranty_hint=?, url=?, active=1 WHERE id=?', [...vals, existing.id]);
  else await q('INSERT INTO crm_spec_sheets (workspace_id, project_id, sku_key, name, manufacturer, category, unit, size, spec_line, install_notes, warranty_hint, url, source_file) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, key, ...vals, 'typed']);
  return { sku_key: key };
}

// ---------- starter templates (data/estimate-templates.json, built from the Drive bids) ----------
// Idempotent on starter_key: a template Marcos already has (same key) is left alone, edited or not.
export async function loadStarterTemplates(scope, { rows = null } = {}) {
  const list = rows || readSeed('estimate-templates.json');
  const have = new Set((await q('SELECT starter_key FROM crm_estimate_templates WHERE project_id=? AND starter_key IS NOT NULL', [scope.projectId])).map((r) => r.starter_key));
  const names = new Set((await q('SELECT name FROM crm_estimate_templates WHERE project_id=?', [scope.projectId])).map((r) => r.name));
  let added = 0; let skipped = 0;
  for (const t of list) {
    const key = String(t.starter_key || t.name || '').slice(0, 60);
    if (!key || have.has(key) || names.has(t.name)) { skipped++; continue; }
    await upsertTemplate(scope, { ...t, template_id: undefined, starter_key: key, lines: t.lines || [], scope: t.scope || [], spec_refs: t.spec_refs || [] });
    added++;
  }
  return { added, skipped, total: list.length };
}
