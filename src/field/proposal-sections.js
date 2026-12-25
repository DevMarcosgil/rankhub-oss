// src/field/proposal-sections.js — the proposal as an ordered list of sections (Roofr lane H, GAP rows RX-w8-05/06/04,
// RX-w3-22/23/28). Pure: no database, no imports from proposals.js (it is imported by it). A section is
// { id, type, name, visible, content? }. Cover and Estimate are fixed (never hidden or removed; Cover stays first). Intro, Terms,
// Warranty, Photos and Report are the proposal's existing fields: hiding or removing one keeps the text but leaves it out of
// the page and the PDF. Text sections are free writing with the same {{merge tags}} the templates use.
// Position rule used by the page and the PDF: the fixed layout is Cover, Intro, Estimate, Terms, Warranty, Photos, Report.
// What the order controls is where a text section sits: before the Estimate or after it. Hide and delete apply to every section.
// Roofr L5 (RX-w3-27): an attached PDF is a section of type 'pdf' ({ attachment_id }); proposals only (a template has no attachments), made when the
// file is attached and dropped when it is removed. Its place in the list picks one of PDF_SLOTS in the PDF (pdfSlots). A proposal whose attachments
// have no section (everything attached before this) keeps the old behaviour: appended after the report.
import { fail } from '../crm/store.js';
import { mdEscape } from './rich-text.js'; // L3 (RX-w3-24): what a pill puts into a rich text section is escaped

export const SECTION_TYPES = ['cover', 'intro', 'estimate', 'text', 'photos', 'report', 'terms', 'warranty', 'pdf'];
export const SINGLETONS = ['cover', 'intro', 'estimate', 'photos', 'report', 'terms', 'warranty'];
export const FIXED = ['cover', 'estimate'];
export const TYPE_LABELS = { cover: 'Cover', intro: 'Introduction', estimate: 'Estimate', text: 'Text', photos: 'Photos', report: 'Measurement report', terms: 'Terms', warranty: 'Warranty', pdf: 'PDF attachment' };
export const MAX_SECTIONS = 30;
export const MAX_NAME = 80;
export const MAX_CONTENT = 8000;
export const COVER_LAYOUTS = [
  { key: 'classic', label: 'Classic', note: 'Company block, customer, then the cover photo under the introduction.' },
  { key: 'minimal', label: 'Minimal', note: 'Text only: no cover photo.' },
  { key: 'photo_top', label: 'Photo on top', note: 'The cover photo opens the document, the title follows.' },
];
export const COVER_TITLE_MAX = 120;
// Roofr L3 (RX-w8-08, RX-w3-26): how many images a Photos page holds. A Photos section with no per_page keeps the classic layout
// (what every proposal and template made before this had, unchanged); a new Photos section starts at DEFAULT_PHOTO_LAYOUT. The choice
// is stored on the section itself, so a template's choice is copied to every proposal made from it and no migration is needed.
export const PHOTO_LAYOUTS = [1, 2, 4, 6];
export const DEFAULT_PHOTO_LAYOUT = 4;
export const photoLayoutOf = (v) => { const n = Number(v); return PHOTO_LAYOUTS.includes(n) ? n : null; };

const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, n);

export function defaultSections() {
  return ['cover', 'intro', 'estimate', 'photos', 'report', 'terms', 'warranty'].map(type => ({ id: type, type, name: TYPE_LABELS[type], visible: true }));
}

function parseRaw(raw) {
  if (raw == null || raw === '') return null;
  if (Array.isArray(raw)) return raw;
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : null; } catch { return null; }
}

// Whatever is stored, the result is a valid list: known types, unique ids, singletons at most once, Cover first, Estimate present
// and visible. A null or unreadable value is the default list, so a proposal made before this migration renders as before.
export function resolveSections(raw) {
  const src = parseRaw(raw);
  if (!src) return defaultSections();
  const seen = new Set(); const seenType = new Set(); const out = [];
  for (const s of src) {
    if (!s || !SECTION_TYPES.includes(s.type)) continue;
    if (SINGLETONS.includes(s.type) && seenType.has(s.type)) continue;
    const attachmentId = s.type === 'pdf' ? Number(s.attachment_id) : null;
    if (s.type === 'pdf' && (!Number.isInteger(attachmentId) || attachmentId < 1 || out.some(x => x.type === 'pdf' && x.attachment_id === attachmentId))) continue; // one section per attached file
    let id = clean(s.id, 24).replace(/[^a-z0-9_]/gi, '') || (s.type === 'pdf' ? `pdf${attachmentId}` : s.type);
    if (seen.has(id)) continue;
    seen.add(id); seenType.add(s.type);
    const sec = { id, type: s.type, name: clean(s.name, MAX_NAME) || TYPE_LABELS[s.type], visible: FIXED.includes(s.type) ? true : s.visible !== false && s.visible !== 0 && s.visible !== '0' };
    if (s.type === 'text') { sec.content = String(s.content ?? '').slice(0, MAX_CONTENT); if (s.format === 'rich') sec.format = 'rich'; } // L3 (RX-w3-24): rich = the safe Markdown subset of src/field/rich-text.js
    if (s.type === 'photos' && photoLayoutOf(s.per_page)) sec.per_page = photoLayoutOf(s.per_page); // L3 (RX-w8-08)
    if (s.type === 'pdf') sec.attachment_id = attachmentId;
    out.push(sec);
    if (out.length >= MAX_SECTIONS) break;
  }
  const cover = out.findIndex(s => s.type === 'cover');
  if (cover > 0) out.unshift(...out.splice(cover, 1)); else if (cover < 0) out.unshift({ id: 'cover', type: 'cover', name: TYPE_LABELS.cover, visible: true });
  if (!out.some(s => s.type === 'estimate')) out.splice(1, 0, { id: 'estimate', type: 'estimate', name: TYPE_LABELS.estimate, visible: true });
  return out;
}

const at = (list, id) => { const i = list.findIndex(s => s.id === id); if (i < 0) fail(404, 'That section is not on this proposal'); return i; };

export function addableTypes(list) {
  const have = new Set(list.map(s => s.type));
  return ['text', ...SINGLETONS.filter(t => !have.has(t))];
}
export function addSection(list, { type, name, content, format, per_page } = {}) {
  if (!SECTION_TYPES.includes(type) || FIXED.includes(type) || type === 'pdf') fail(400, `Section type must be one of: ${addableTypes(list).join(', ')}`);
  if (list.length >= MAX_SECTIONS) fail(400, `A proposal holds at most ${MAX_SECTIONS} sections`);
  if (type !== 'text' && list.some(s => s.type === type)) fail(409, `${TYPE_LABELS[type]} is already on this proposal`);
  let id = type;
  if (type === 'text') { let n = list.filter(s => s.type === 'text').length + 1; while (list.some(s => s.id === `t${n}`)) n += 1; id = `t${n}`; }
  const sec = { id, type, name: clean(name, MAX_NAME) || (type === 'text' ? 'Notes' : TYPE_LABELS[type]), visible: true };
  if (type === 'text') { sec.content = String(content ?? '').slice(0, MAX_CONTENT); if (format === 'rich') sec.format = 'rich'; }
  if (type === 'photos') sec.per_page = photoLayoutOf(per_page) || DEFAULT_PHOTO_LAYOUT; // L3: a Photos section added now starts at 4 per page
  return [...list, sec];
}
export function removeSection(list, id) {
  const i = at(list, id);
  if (FIXED.includes(list[i].type)) fail(400, `${TYPE_LABELS[list[i].type]} stays on every proposal`);
  if (list[i].type === 'pdf') fail(400, 'Remove the file under PDF attachments to take this section out. Hide keeps the file but leaves it out of the PDF.');
  return list.filter((_, k) => k !== i);
}
export function setVisible(list, id, visible) {
  const i = at(list, id);
  if (FIXED.includes(list[i].type)) fail(400, `${TYPE_LABELS[list[i].type]} cannot be hidden`);
  return list.map((s, k) => (k === i ? { ...s, visible: !!visible } : s));
}
export function renameSection(list, id, name, content, format) {
  const i = at(list, id);
  const nm = clean(name, MAX_NAME);
  return list.map((s, k) => {
    if (k !== i) return s;
    const next = { ...s, name: nm || s.name, ...(s.type === 'text' && content !== undefined ? { content: String(content ?? '').slice(0, MAX_CONTENT) } : {}) };
    if (s.type === 'text' && format !== undefined) { if (format === 'rich') next.format = 'rich'; else delete next.format; } // L3: plain | rich; not sent = unchanged
    return next;
  });
}
// L3 (RX-w8-08): images per Photos page: 1, 2, 4 or 6; blank or 'classic' goes back to the layout every proposal had before.
export function setPhotoLayout(list, id, perPage) {
  const i = at(list, id);
  if (list[i].type !== 'photos') fail(400, 'Only the Photos section has a layout');
  const raw = String(perPage ?? '').trim();
  const n = photoLayoutOf(raw);
  if (raw !== '' && raw !== 'classic' && !n) fail(400, `Images per page must be one of: ${PHOTO_LAYOUTS.join(', ')}`);
  return list.map((s, k) => { if (k !== i) return s; const next = { ...s }; if (n) next.per_page = n; else delete next.per_page; return next; });
}
// dir: 'up' | 'down' one step. Cover never moves and nothing moves above it.
export function moveSection(list, id, dir) {
  const i = at(list, id);
  if (list[i].type === 'cover') fail(400, 'The cover stays first');
  const j = dir === 'up' ? i - 1 : dir === 'down' ? i + 1 : fail(400, 'Direction must be up or down');
  if (j < 1 || j >= list.length) return list;
  const next = list.slice(); [next[i], next[j]] = [next[j], next[i]];
  return next;
}

// ---------- Roofr L5 (RX-w3-27): attached PDFs as sections ----------
// Where the pages of a PDF section land in the proposal PDF. The proposal's own pages are Cover and Introduction, the Estimate, the texts after
// the Estimate, then Terms, Warranty, Photos and the signature blocks, then the measurement report. The slot is read from the section's place in
// the list: before the Estimate = front; straight after it = afterEstimate; after it with only text sections between = afterTexts; further
// down but still above the report (or with no report on the list) = beforeReport; below the report = end (what every attachment did before).
export const PDF_SLOTS = ['front', 'afterEstimate', 'afterTexts', 'beforeReport', 'end'];
export function pdfSlots(list) {
  const est = list.findIndex(s => s.type === 'estimate');
  const rep = list.findIndex(s => s.type === 'report');
  const out = new Map();
  list.forEach((s, i) => {
    if (s.type !== 'pdf') return;
    let slot = 'end';
    if (est >= 0 && i < est) slot = 'front';
    else if (est >= 0) {
      const between = list.slice(est + 1, i).filter(x => x.type !== 'pdf');
      if (!between.length) slot = 'afterEstimate';
      else if (between.every(x => x.type === 'text')) slot = 'afterTexts';
      else if (rep >= 0 && rep < i) slot = 'end';
      else slot = 'beforeReport';
    }
    out.set(Number(s.attachment_id), { slot, visible: s.visible !== false, index: i, id: s.id });
  });
  return out;
}
// The list with a section for this attached file at the end (nothing added when the proposal is already full or the file has one).
export function withPdfSection(list, { attachment_id, name } = {}) {
  const aid = Number(attachment_id);
  if (!Number.isInteger(aid) || aid < 1 || list.some(s => s.type === 'pdf' && s.attachment_id === aid) || list.length >= MAX_SECTIONS) return list;
  const label = clean(String(name ?? '').replace(/\.pdf$/i, ''), MAX_NAME) || TYPE_LABELS.pdf;
  return [...list, { id: `pdf${aid}`, type: 'pdf', name: label, visible: true, attachment_id: aid }];
}
export const withoutPdfSection = (list, attachment_id) => list.filter(s => !(s.type === 'pdf' && s.attachment_id === Number(attachment_id)));

// What the page and the PDF read. show(type) for the built-in blocks; before / after are the visible text sections placed ahead
// of or behind the Estimate. A type that is not on the list at all is off (deleted), a hidden one is off.
export function planOf(raw) {
  const list = resolveSections(raw);
  const est = list.findIndex(s => s.type === 'estimate');
  const on = new Set(list.filter(s => s.visible).map(s => s.type));
  const texts = list.map((s, i) => ({ s, i })).filter(x => x.s.type === 'text' && x.s.visible && x.s.content);
  const photos = list.find(s => s.type === 'photos' && s.visible);
  return {
    list, show: (type) => on.has(type), photoPerPage: photos ? photoLayoutOf(photos.per_page) : null, // null = the classic layout
    before: texts.filter(x => x.i < est).map(x => x.s),
    after: texts.filter(x => x.i > est).map(x => x.s),
  };
}

export function coverOf(layout, title) {
  const key = COVER_LAYOUTS.some(l => l.key === layout) ? layout : 'classic';
  return { layout: key, title: clean(title, COVER_TITLE_MAX) };
}
export function coverInput(input = {}, current = {}) {
  const layout = input.cover_layout === undefined ? current.cover_layout : input.cover_layout;
  if (layout != null && layout !== '' && !COVER_LAYOUTS.some(l => l.key === layout)) fail(400, `Cover layout must be one of: ${COVER_LAYOUTS.map(l => l.key).join(', ')}`);
  const title = input.cover_title === undefined ? current.cover_title : input.cover_title;
  return { cover_layout: layout || null, cover_title: clean(title, COVER_TITLE_MAX) || null };
}

// One editor step on a list: add | remove | move | show | hide | rename. Used by proposals and templates alike.
export function applyOp(list, input = {}) {
  const id = String(input.section_id ?? input.section ?? '');
  switch (String(input.op ?? '')) {
    case 'add': return addSection(list, { type: input.type, name: input.name, content: input.content, format: input.text_format, per_page: input.per_page });
    case 'remove': return removeSection(list, id);
    case 'move': return moveSection(list, id, input.dir);
    case 'up': case 'down': return moveSection(list, id, input.op);
    case 'show': return setVisible(list, id, true);
    case 'hide': return setVisible(list, id, false);
    case 'rename': return renameSection(list, id, input.name, input.content, input.text_format);
    case 'layout': return setPhotoLayout(list, id, input.per_page);
    default: return fail(400, 'Unknown section change');
  }
}

// ---------- Roofr lane L3 (RX-w8-07, RX-w3-24): signature and initials pills in a text section ----------
// A text section carries {{customer_signature}}, {{cosigner_signature}}, {{customer_initials}} or {{cosigner_initials}}.
// They are not merge tags (nothing fills them when the proposal is made): the page and the PDF fill them from the signers.
// Unsigned they show a labelled blank line. A signature shows the signer's typed name and time. Initials are the first and
// last letter of that typed name: the customer draws one signature for the whole proposal, no separate initials are captured.
export const PILLS = [['customer_signature', 'Customer signature'], ['cosigner_signature', 'Co-signer signature'], ['customer_initials', 'Customer initials'], ['cosigner_initials', 'Co-signer initials']];
export function initialsOf(name) {
  const words = String(name ?? '').split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w));
  if (!words.length) return '';
  const letter = w => w.match(/[\p{L}\p{N}]/u)[0];
  return (letter(words[0]) + (words.length > 1 ? letter(words[words.length - 1]) : '')).toUpperCase();
}
// signers: { customer: { name, signed_at } | null, cosigner: same, fmt: (signed_at) => text }
// esc (rich text sections only): applied to what is put in, so a signer's typed name is never read as markup (rich-text.js mdEscape).
export function fillPills(text, { customer = null, cosigner = null, fmt = v => String(v ?? '') } = {}, esc = null) {
  const who = { customer, cosigner };
  return String(text ?? '').replace(/\{\{\s*(customer|cosigner)_(signature|initials)\s*\}\}/g, (all, role, kind) => {
    const s = who[role]; const label = `${role === 'customer' ? 'Customer' : 'Co-signer'} ${kind}`;
    const out = (!s || !s.name) ? `${label}: ${kind === 'signature' ? '______________' : '____'}`
      : kind === 'signature' ? `${label}: ${s.name}, ${fmt(s.signed_at)}` : `${label}: ${initialsOf(s.name)}`;
    return esc ? esc(out) : out;
  });
}
export function withPills(sections, signers = {}) {
  if (!Array.isArray(sections)) return sections; // none stored: the caller's default list stands
  return sections.map(s => (s.type === 'text' && s.content ? { ...s, content: fillPills(s.content, signers, s.format === 'rich' ? mdEscape : null) } : s));
}

// ---------- Roofr lane L3 (RX-w8-08): a caption typed for this proposal, per photo ----------
// Stored in option_edits.settings.photo_captions as { <photo id>: text }. The form fields are caption__<photo id>.
export const CAPTION_MAX = 160;
export function captionsFromInput(input = {}, current = {}) {
  const out = { ...(current || {}) };
  for (const k of Object.keys(input || {})) {
    const m = /^caption__(\d+)$/.exec(k); if (!m) continue;
    const v = Array.isArray(input[k]) ? input[k][input[k].length - 1] : input[k];
    const text = clean(String(v ?? '').replace(/\s+/g, ' '), CAPTION_MAX);
    if (text) out[m[1]] = text; else delete out[m[1]];
  }
  return out;
}
// ---------- Roofr L5 (RX-w2-46): File Manager images used as photos of this proposal ----------
// Stored in option_edits.settings.document_photos as [<document id>] (no migration). The PDF reads the image from the File Manager file.
export const MAX_DOCUMENT_PHOTOS = 6;
export const documentPhotosOf = (edits) => {
  const raw = edits && edits.settings && Array.isArray(edits.settings.document_photos) ? edits.settings.document_photos : [];
  return [...new Set(raw.map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, MAX_DOCUMENT_PHOTOS);
};
export const captionsOf = (edits) => (edits && edits.settings && typeof edits.settings.photo_captions === 'object' && edits.settings.photo_captions ? { ...edits.settings.photo_captions } : {});

// ---------- Roofr lane L3 (RX-w8-10, RX-w3-27): hide pages of an attached PDF ----------
// raw: "2, 4" or [2, 4] (1-based). Numbers outside the file are dropped; hiding every page is refused (remove the file instead).
export function excludedPagesOf(raw, total) {
  const parts = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
  const set = new Set(parts.map(x => Number(String(x).trim())).filter(n => Number.isInteger(n) && n >= 1 && n <= total));
  if (total > 0 && set.size >= total) fail(400, 'Keep at least one page of the attached PDF, or remove the file.');
  return [...set].sort((a, b) => a - b);
}
export const keptPages = (total, excluded = []) => Array.from({ length: total }, (_, i) => i).filter(i => !excluded.includes(i + 1));

// Who is the customer and who is the co-signer among the people who signed. Roles go by the co-signer's name on the proposal,
// not by who signed first: either may sign first. sigs: [{ signer_name, signed_at }] in signing order.
export function signersFrom(cosignerName, sigs = [], fmt) {
  const same = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
  const out = { customer: null, cosigner: null, ...(fmt ? { fmt } : {}) };
  for (const s of sigs || []) {
    if (!s) continue;
    const one = { name: s.signer_name, signed_at: s.signed_at };
    if (cosignerName && same(s.signer_name, cosignerName) && !out.cosigner) out.cosigner = one;
    else if (!out.customer) out.customer = one;
    else if (!out.cosigner) out.cosigner = one;
  }
  return out;
}
