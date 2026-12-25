// src/crm/forms-w51.js - GHL parity W5.1: the database side of the forms, surveys and quizzes builder. Extends src/crm/store.js (forms) and
// src/crm/form-templates-w16.js; there is no second form system. Pure rules live in src/crm/form-rules-w51.js.
//   - quiz results written to contact custom fields (D-A4-083), finished drafts removed, sticky cookie issued (D-A4-072)
//   - sticky contact: a visitor cookie tied to a form they submitted, or a signed expiring prefill link (never an id or email in the URL)
//   - save progress and resume (D-A4-074): random token, only its hash is stored, expiring
//   - bulk form settings (D-A4-080), custom-field tiles in the builder (GHL-699)
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { serverSecret } from '../auth.js';
import { assertManager } from './access-w15.js';
import { tx, fail, CrmError, owned, ownedStage, activity, formFields, rulesOf, settingsPatchOf } from './store.js';
import { BULK_KEYS, parseSettings, questionFromCustomField, validateSettings, whenOf, effectiveFields } from './form-rules-w51.js';
import { validateRules } from './form-logic.js';

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const HEX64 = /^[a-f0-9]{64}$/;
const DAY = 86400000;
export const stickyCookie = (form) => `rh_known_${Number(form.project_id)}`; // one cookie per project, so two businesses on this site never overwrite each other
export const STICKY_DAYS = 90;
export const DRAFT_DAYS = 14;
export const PREFILL_DAYS = 7;
export const MAX_DRAFT_BYTES = 20000;

// ---------- after a submission (inside capture's transaction) ----------
// D-A4-083: the quiz score, result title and winning category go to contact custom fields (all of them for a contact this submission created; only still-empty fields for a matched contact).
// Only a field of this workspace and project, and only a value the field accepts (saveValuesTx type-checks it); a bad mapping is skipped, because a
// visitor's submission must not fail over the owner's field setup.
export async function afterCapture(db, scope, form, contact, { result, resumeToken, isNewContact = false } = {}) {
  const st = parseSettings(form.settings);
  if (result && st.result_map && form.form_type === 'quiz') {
    const want = {};
    if (st.result_map.score) want[st.result_map.score] = String(result.score);
    if (st.result_map.result && result.title) want[st.result_map.result] = String(result.title);
    if (st.result_map.category && result.category) {
      const c = (st.categories || []).find((x) => x.key === result.category);
      if (c) want[st.result_map.category] = c.title;
    }
    const { saveValuesTx } = await import('./depth.js');
    // An anonymous visitor can type any email, so an existing contact's filled fields are never overwritten (the rule applyMappedFields uses):
    // a contact this submission created gets every mapped value; a matched contact only gets fields that are still empty.
    if (!isNewContact) {
      const have = await db.all(`SELECT f.field_key FROM crm_custom_field_values v JOIN crm_custom_fields f ON f.id=v.field_id AND f.workspace_id=v.workspace_id
        WHERE v.workspace_id=? AND v.project_id=? AND v.record_id=? AND f.object_type='contact'`, [scope.workspaceId, scope.projectId, contact.id]);
      for (const r of have) delete want[r.field_key];
    }
    for (const [k, v] of Object.entries(want)) {
      try { await saveValuesTx(db, scope, 'contact', contact.id, { [k]: v }); } catch (e) { if (!(e instanceof CrmError)) throw e; }
    }
  }
  if (resumeToken && HEX64.test(String(resumeToken))) await db.run('DELETE FROM crm_form_drafts WHERE token_hash=? AND form_id=? AND workspace_id=?', [sha(resumeToken), form.id, form.workspace_id]);
}

// ---------- sticky contact (D-A4-072) ----------
// Issue: the visitor just submitted this form. Their browser gets a random token; only its hash is stored, together with the name, email and phone
// THIS visitor typed in that submission. Prefill later shows only that snapshot, never the contact row's current data, so submitting someone else's
// email can never reveal that person's real details.
export async function stickyIssue(db, scope, contactId, typed) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + STICKY_DAYS * DAY);
  const snap = { name: String(typed?.name ?? '').slice(0, 160), email: String(typed?.email ?? '').slice(0, 254), phone: String(typed?.phone ?? '').slice(0, 40) };
  await db.run('DELETE FROM crm_form_visitors WHERE workspace_id=? AND expires_at < ? LIMIT 200', [scope.workspaceId, new Date()]);
  await db.run('INSERT INTO crm_form_visitors (workspace_id, project_id, token_hash, contact_id, snapshot, expires_at) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, sha(token), contactId, JSON.stringify(snap), expires]);
  return { token, expires, maxAge: STICKY_DAYS * 86400 };
}
const contactFor = (workspaceId, projectId, id) => one('SELECT name, email, phone FROM crm_contacts WHERE id=? AND workspace_id=? AND project_id=? AND deleted_at IS NULL', [id, workspaceId, projectId]);
// Look up: the cookie must be a token this server issued for THIS workspace and project, unexpired, for a contact that still exists.
// Returns the typed snapshot { name, email, phone } or null.
export async function stickyLookup(form, cookieValue) {
  if (!HEX64.test(String(cookieValue || ''))) return null;
  const row = await one('SELECT contact_id, snapshot FROM crm_form_visitors WHERE token_hash=? AND workspace_id=? AND project_id=? AND expires_at > ?', [sha(cookieValue), form.workspace_id, form.project_id, new Date()]);
  if (!row || !await contactFor(form.workspace_id, form.project_id, row.contact_id)) return null;
  let snap = {}; try { snap = typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : row.snapshot || {}; } catch { snap = {}; }
  return { name: snap.name || '', email: snap.email || '', phone: snap.phone || '' };
}
// A prefill link: HMAC over { workspace, project, form, contact, expiry }. It prefills name, email and phone for that one contact on that one form and
// nothing else. The signing key comes from the server secret with its own purpose string, so no session or other token can stand in for it.
const PURPOSE = 'rankhub:form-prefill:v1';
const macKey = () => crypto.createHmac('sha256', serverSecret()).update(PURPOSE).digest();
const mac = (body) => crypto.createHmac('sha256', macKey()).update(body).digest('base64url');
export function mintPrefillToken({ workspaceId, projectId, formId, contactId }, days = PREFILL_DAYS, now = Date.now()) {
  const d = Math.max(1, Math.min(30, Math.trunc(Number(days)) || PREFILL_DAYS));
  const exp = now + d * DAY;
  const body = Buffer.from(JSON.stringify({ p: 'form-prefill', w: Number(workspaceId), pr: Number(projectId), f: Number(formId), c: Number(contactId), exp })).toString('base64url');
  return { token: `${body}.${mac(body)}`, expires_at: new Date(exp).toISOString() };
}
export function verifyPrefillToken(token, now = Date.now()) {
  if (typeof token !== 'string' || token.length > 400 || !/^[A-Za-z0-9_-]{20,300}\.[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const [body, sig] = token.split('.');
  const a = Buffer.from(sig); const b = Buffer.from(mac(body));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let c; try { c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!c || c.p !== 'form-prefill' || ![c.w, c.pr, c.f, c.c].every((n) => Number.isInteger(n) && n > 0) || !(c.exp > now)) return null;
  return c;
}
export async function prefillFromToken(form, token) {
  const c = verifyPrefillToken(token);
  if (!c || c.w !== Number(form.workspace_id) || c.pr !== Number(form.project_id) || c.f !== Number(form.id)) return null;
  const row = await contactFor(c.w, c.pr, c.c);
  return row ? { name: row.name || '', email: row.email || '', phone: row.phone || '' } : null;
}
// Staff action: a prefill link for one contact on one form of this project.
export async function prefillLink(scope, input, baseUrl) {
  const form = await tx(async (db) => owned(db, 'crm_forms', scope, input.form_id, 'Form'));
  const contact = await tx(async (db) => owned(db, 'crm_contacts', scope, input.contact_id, 'Contact'));
  const { token, expires_at } = mintPrefillToken({ workspaceId: scope.workspaceId, projectId: scope.projectId, formId: form.id, contactId: contact.id }, input.days);
  return { url: `${baseUrl}/f/${form.token}?k=${token}`, expires_at };
}

// ---------- save progress and resume (D-A4-074) ----------
const cleanDraftAnswers = (form, raw) => {
  const known = new Map(formFields(form).map((f) => [f.key, f]));
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const f = known.get(k);
    if (!f || f.type === 'calculation' || f.type === 'hidden') continue;
    if (typeof v === 'string') out[k] = v.slice(0, 4000);
    else if (typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (Array.isArray(v) && v.length <= 31 && v.every((x) => typeof x === 'string')) out[k] = v.map((x) => x.slice(0, 130));
    else if (v && typeof v === 'object' && !Array.isArray(v) && f.type === 'address') out[k] = Object.fromEntries(['street', 'city', 'state', 'zip'].map((a) => [a, String(v[a] ?? '').slice(0, 120)]));
  }
  return out;
};
// -> { token, expires_at }. A valid `resume` token updates that draft (same token back); anything else starts a new one.
export async function saveDraft(form, { resume, answers, name, email, phone, step }) {
  const data = { answers: cleanDraftAnswers(form, answers), name: String(name ?? '').slice(0, 160), email: String(email ?? '').slice(0, 254), phone: String(phone ?? '').slice(0, 40), step: Math.max(0, Math.min(30, Math.trunc(Number(step)) || 0)) };
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json) > MAX_DRAFT_BYTES) fail(413, 'That is too much to save. Please submit the form.');
  const expires = new Date(Date.now() + DRAFT_DAYS * DAY);
  await q('DELETE FROM crm_form_drafts WHERE workspace_id=? AND expires_at < ? LIMIT 200', [form.workspace_id, new Date()]);
  if (HEX64.test(String(resume || ''))) {
    const r = await q('UPDATE crm_form_drafts SET answers=?, expires_at=? WHERE token_hash=? AND form_id=? AND workspace_id=? AND expires_at > ?', [json, expires, sha(resume), form.id, form.workspace_id, new Date()]);
    if (r.affectedRows) return { token: String(resume), expires_at: expires.toISOString() };
  }
  const n = await one('SELECT COUNT(*) AS n FROM crm_form_drafts WHERE form_id=? AND workspace_id=?', [form.id, form.workspace_id]);
  if (Number(n.n) >= 20000) fail(429, 'Saving is busy right now. Please submit the form.');
  const token = crypto.randomBytes(32).toString('hex');
  await q('INSERT INTO crm_form_drafts (workspace_id, project_id, form_id, token_hash, answers, expires_at) VALUES (?,?,?,?,?,?)', [form.workspace_id, form.project_id, form.id, sha(token), json, expires]);
  return { token, expires_at: expires.toISOString() };
}
// -> { answers, name, email, phone, step } | null. Only the holder of the exact token for THIS form gets this draft; nothing else is ever listed.
export async function loadDraft(form, token) {
  if (!HEX64.test(String(token || ''))) return null;
  const row = await one('SELECT answers FROM crm_form_drafts WHERE token_hash=? AND form_id=? AND workspace_id=? AND expires_at > ?', [sha(token), form.id, form.workspace_id, new Date()]);
  if (!row) return null;
  try { return typeof row.answers === 'string' ? JSON.parse(row.answers) : row.answers; } catch { return null; }
}

// ---------- bulk settings (D-A4-080) ----------
// input.form_ids: an array (or "all"); input.exclude_ids: forms left out; input.patch: only keys in BULK_KEYS. One form that cannot take the change
// (for instance a rule that no longer fits the slide numbering) is reported and skipped; the others still change.
export async function bulkSettings(scope, input) {
  let patch = input.patch;
  if (typeof patch === 'string') { try { patch = JSON.parse(patch || '{}'); } catch { fail(400, 'The settings to apply must be valid JSON'); } }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) fail(400, 'Choose a setting to apply');
  const bad = Object.keys(patch).filter((k) => !BULK_KEYS.includes(k));
  if (bad.length) fail(400, `These settings cannot be applied in bulk: ${bad.join(', ')}`);
  if (!Object.keys(patch).length) fail(400, 'Choose a setting to apply');
  const list = (v) => (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => Number(String(x).trim())).filter((n) => Number.isSafeInteger(n) && n > 0);
  const exclude = new Set(list(input.exclude_ids));
  let rows;
  if (input.form_ids === 'all') rows = await q('SELECT * FROM crm_forms WHERE workspace_id=? AND project_id=? ORDER BY id LIMIT 100', [scope.workspaceId, scope.projectId]);
  else {
    const ids = list(input.form_ids);
    if (!ids.length || ids.length > 100) fail(400, 'Choose 1 to 100 forms');
    rows = await q(`SELECT * FROM crm_forms WHERE workspace_id=? AND project_id=? AND id IN (${ids.map(() => '?').join(',')})`, [scope.workspaceId, scope.projectId, ...ids]);
    if (rows.length !== new Set(ids).size) fail(404, 'Form not found');
  }
  rows = rows.filter((f) => !exclude.has(Number(f.id)));
  if (!rows.length) fail(400, 'No forms are left to change');
  const settingsPatch = settingsPatchOf(patch);
  validateSettings(settingsPatch, null, fail); // a value that is wrong for every form is a 400 here, not a skipped form per row
  return tx(async (db) => {
    const stage = patch.stage_id !== undefined ? await ownedStage(db, scope, patch.stage_id) : null;
    const updated = []; const skipped = [];
    for (const f of rows) {
      try {
        const settings = validateSettings(settingsPatch, f.settings, fail);
        const fields = formFields(f);
        const laid = effectiveFields(fields, settings);
        // a changed slide layout must still fit the form's skip rules
        validateRules(rulesOf(f), laid, fail);
        const opens = patch.opens_at === undefined ? f.opens_at : whenOf(patch.opens_at, fail, 'Opens at');
        const closes = patch.closes_at === undefined ? f.closes_at : whenOf(patch.closes_at, fail, 'Closes at');
        if (opens && closes && new Date(opens) >= new Date(closes)) fail(400, 'The form must open before it closes');
        const locale = patch.locale === undefined ? f.locale : (['en', 'es'].includes(patch.locale) ? patch.locale : fail(400, 'Language is en or es'));
        const thank = patch.thank_you === undefined ? f.thank_you : String(patch.thank_you).trim().slice(0, 500) || fail(400, 'A confirmation message is required');
        let redirect = f.redirect_url;
        if (patch.redirect_url !== undefined) {
          redirect = '';
          if (patch.redirect_url) { try { const u = new URL(String(patch.redirect_url)); if (!['http:', 'https:'].includes(u.protocol)) throw new Error(); redirect = u.toString().slice(0, 500); } catch { fail(400, 'Redirect must be a full http(s) address'); } }
        }
        const opp = patch.create_opportunity === undefined ? f.create_opportunity : (['1', 'true', 'on', true, 1].includes(patch.create_opportunity) ? 1 : 0);
        await db.run('UPDATE crm_forms SET settings=?, opens_at=?, closes_at=?, locale=?, thank_you=?, redirect_url=?, create_opportunity=?, stage_id=? WHERE id=? AND workspace_id=? AND project_id=?',
          [JSON.stringify(settings), opens ?? null, closes ?? null, locale, thank, redirect ?? null, opp, stage ? stage.id : f.stage_id, f.id, scope.workspaceId, scope.projectId]);
        updated.push(Number(f.id));
      } catch (e) {
        if (!(e instanceof CrmError)) throw e;
        skipped.push({ id: Number(f.id), title: f.title, reason: e.message });
      }
    }
    await activity(db, scope, 'form.bulk_settings', null, `${updated.length} forms`);
    return { updated, skipped };
  });
}

// ---------- custom-field tiles in the builder (GHL-699) ----------
// The contact custom fields a question can be made from.
export async function builderFields(scope) {
  const { listFields } = await import('./depth.js');
  return (await listFields(scope, 'contact')).map((f) => ({ field_key: f.field_key, label: f.label, field_type: f.field_type, options: f.options || null }));
}
// A question for an existing contact custom field, or (label + field_type) a brand-new one created here by someone allowed to manage fields.
export async function questionForField(scope, input, takenKeys) {
  const depth = await import('./depth.js');
  let key = String(input.field_key || '').trim();
  if (!key) {
    await assertManager(scope, 'add fields'); // a new field is a schema change: owner or admin, as on the Custom Fields page
    const made = await depth.createField(scope, { object_type: 'contact', label: input.label, field_type: input.field_type || 'text', options: input.options ? String(input.options).split(',').map((s) => s.trim()).filter(Boolean) : undefined, required: false });
    key = made.field_key;
  }
  const cf = (await depth.listFields(scope, 'contact')).find((f) => f.field_key === key);
  if (!cf) fail(404, 'That contact field does not exist');
  const question = questionFromCustomField(cf, takenKeys);
  if (!question) fail(400, `A ${cf.field_type} field cannot be asked on a form`);
  return question;
}
