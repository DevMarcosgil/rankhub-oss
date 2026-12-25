// src/field/work-order-translate.js — R5a (Roofr #106): a Spanish copy of a work order, on the work order page.
// Only the work order's own words are translated: title, instructions and materials note. A work order never carries a
// price (src/field/work-orders.js has no money column), and a role without money.view gets "$" amounts masked in those
// words BEFORE they leave for the model, same as the thread translate (photo-ai-runs.js runCommentTranslate). Job ID,
// address, crew, dates and status are not sent.
//
// Cache: field_ai_translations (migration 116), source_kind 'work_order', source_id = the work order id, one row per field
// text and language. The same words come back from the table (no call, no cost); an edit to the work order changes the
// words, so the next Translate makes a new row and the old one is simply not matched.
// GET never calls the model: the page only reads the cache (cachedCopy). The model is called by the POST action
// translate-wo (translateWorkOrder), which needs jobs.view and the same visibility as reading the work order.
// Unavailable (budget cap, provider down, no key): translateWorkOrder does not throw. It returns available:false with a
// plain reason and the page keeps showing the English original. The copy is always labelled as machine-translated.
import { q, one } from '../db.js';
import { fail } from '../crm/store.js';
import * as team from './team.js';
import * as wo from './work-orders.js';

export const LANGS = ['en', 'es'];
export const FIELDS = ['title', 'instructions', 'materials_note'];
export const KIND = 'work_order';
export const MACHINE_NOTE = {
  es: 'Traducido automáticamente (IA). Puede tener errores: confirme los detalles importantes con su jefe de cuadrilla.',
  en: 'Machine-translated (AI). It can contain mistakes: confirm anything important with your crew lead.',
};
export const langOf = (v) => (LANGS.includes(String(v ?? '').toLowerCase()) ? String(v).toLowerCase() : 'en');

const textsOf = (w, see) => Object.fromEntries(FIELDS.map((k) => [k, (see ? String(w[k] ?? '') : team.maskMoneyText(w[k] ?? '')).trim()]).filter(([, v]) => v));

async function cached(scope, id, lang, text) {
  return one('SELECT id, body FROM field_ai_translations WHERE workspace_id=? AND project_id=? AND source_kind=? AND source_id=? AND lang=? AND source_text=? ORDER BY id DESC LIMIT 1',
    [scope.workspaceId, scope.projectId, KIND, id, lang, text]);
}

// What the page shows for lang: the cached copy only. { lang, fields, complete } — fields holds a translated string per
// field that has one saved; complete = every non-empty field has a copy. Reads only.
export async function cachedCopy(scope, w, lang, { see = false } = {}) {
  lang = langOf(lang);
  if (lang === 'en') return { lang, fields: {}, complete: true, machine: false };
  const texts = textsOf(w, see);
  const fields = {};
  for (const [k, text] of Object.entries(texts)) {
    const hit = await cached(scope, w.id, lang, text);
    if (hit) fields[k] = see ? String(hit.body) : team.maskMoneyText(hit.body); // masked at read time too: an owner's saved copy may hold an amount
  }
  return { lang, fields, complete: Object.keys(fields).length === Object.keys(texts).length, machine: true };
}

// The POST action. Never throws for an unavailable translation (falls back to English); a bad request still fails 4xx.
export async function translateWorkOrder(scope, input = {}) {
  await team.requirePerm(scope, 'jobs.view', 'Translating');
  const lang = String(input.to ?? input.lang ?? 'es').toLowerCase();
  if (lang !== 'es') fail(400, "Pick 'es' (Spanish). English is the original.");
  const w = await wo.readWorkOrder(scope, input.work_order_id ?? input.id); // visibility: a work order this login cannot see is a 404
  const see = await team.can(scope, 'money.view');
  const texts = textsOf(w, see);
  if (!Object.keys(texts).length) fail(400, 'Nothing to translate.');
  const runs = await import('./photo-ai-runs.js');
  const ai = await import('./photo-ai.js');
  let calls = 0;
  for (const [k, text] of Object.entries(texts)) {
    if (text.length > 5000) fail(400, `${k} is over 5,000 characters; shorten it first.`);
    if (await cached(scope, w.id, lang, text)) continue;
    let out;
    try { out = await runs.runMetered(() => ai.translate(scope, { text, to: lang })); }
    catch (e) {
      if (!e.crm) throw e;
      return { available: false, reason: runs.aiErrorText(e.message, see), fallback: 'en', ...(await cachedCopy(scope, w, lang, { see })) };
    }
    if (!out || out.state === 'needs' || !String(out.text || '').trim()) {
      return { available: false, reason: 'Translation is not set up for this workspace yet.', fallback: 'en', ...(await cachedCopy(scope, w, lang, { see })) };
    }
    await q('INSERT INTO field_ai_translations (workspace_id, project_id, source_kind, source_id, lang, source_text, body, ai_model, ai_input_tokens, ai_output_tokens, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, KIND, w.id, lang, text, String(out.text), out.usage?.model || null, out.usage?.input ?? null, out.usage?.output ?? null, scope.userId ?? null]);
    calls++;
  }
  return { available: true, calls, cached: calls === 0, ...(await cachedCopy(scope, w, lang, { see })) };
}

// Roofr lane C (RF-10): the Spanish copy made when a work order is SENT with translate_to='es'. Same cache, same
// model path; the send never fails because of it (a missing key, a budget cap or a provider error come back as
// available:false and the crew lead's page shows English until a later send or a manual Translate fills the cache).
export async function translateOnSend(scope, id) {
  try { return await translateWorkOrder(scope, { work_order_id: id, to: 'es' }); }
  catch (e) { if (!e.crm) throw e; return { available: false, reason: e.message, fallback: 'en' }; }
}
// The copy the public link shows: the cached Spanish fields when every non-empty field has one, else null (English).
// Costs on the crew copy follow the work order's own show_costs, so the text is read unmasked here (see: true) and the
// public view decides what prints.
export async function publicCopy(scope, w, lang = null) {
  const want = langOf(lang || w.translate_to || 'en');
  if (want === 'en') return null;
  const copy = await cachedCopy(scope, w, want, { see: true }).catch(() => null);
  return copy && copy.complete && Object.keys(copy.fields).length ? copy : null;
}
