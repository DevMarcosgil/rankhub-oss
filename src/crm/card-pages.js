// src/crm/card-pages.js - lane L (2026-11-13), behind CRM_QR_CARD_PAGE (default off): a business card page for a person, public at
// /card/<32 hex token> (D-A4-088). It shows a name, role, business, phone, email, website, a short intro, up to 8 links and the weekly hours,
// offers a save-contact (vCard) download, and can link to one existing public form of the same project ("Contact me"). The page itself
// collects nothing and sends nothing. A card is switched off, never deleted; a QR code for it is counted through a trigger link.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { config } from '../config.js';
import { tx, fail, str, idOf, activity } from './store.js';
import { safeUrl, saveLink } from './sites.js';

const on = () => { if (!config.crm.qrCardPage) fail(404, 'Business card pages are not turned on'); };
const PHONE = /^\+?[0-9().\-\s]{3,30}$/;
const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const TOKEN = /^[a-f0-9]{32}$/;

// "Label | https://address" per line, up to 8. All lines are checked before anything is saved.
export function parseLinks(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (lines.length > 8) fail(400, 'A card shows up to 8 links');
  return lines.map((line, i) => {
    const [label, ...rest] = line.split('|');
    if (!label?.trim() || !rest.length) fail(400, `Link ${i + 1} needs "Label | https://address"`);
    return { label: str(label, { max: 60, min: 1, label: `Label of link ${i + 1}` }), url: safeUrl(rest.join('|').trim(), `Address of link ${i + 1}`) };
  });
}
// "Mon 8am-5pm" per line (day then free text up to 40 characters); at most one line per day.
export function parseHours(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const seen = new Set();
  return lines.map((line, i) => {
    const m = /^([A-Za-z]{3})[A-Za-z]*\s*[:\-]?\s*(.{1,40})$/.exec(line);
    const day = m && DAYS.find((d) => d.toLowerCase() === m[1].toLowerCase());
    if (!day) fail(400, `Hours line ${i + 1} must start with a day, like "Mon 8am-5pm"`);
    if (seen.has(day)) fail(400, `${day} is listed twice`);
    seen.add(day);
    return { day, text: m[2].trim() };
  }).sort((a, b) => DAYS.indexOf(a.day) - DAYS.indexOf(b.day));
}
const json = (v) => { try { const x = JSON.parse(v || '[]'); return Array.isArray(x) ? x : []; } catch { return []; } };
const present = (r) => ({ ...r, links: json(r.links), hours: json(r.hours), active: !!r.active, path: `/card/${r.token}` });

export async function listCards(scope) {
  if (!config.crm.qrCardPage) return [];
  return (await q('SELECT * FROM crm_card_pages WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 100', [scope.workspaceId, scope.projectId])).map(present);
}
// The public forms a card can point at (this project's active forms).
export async function formChoices(scope) {
  if (!config.crm.qrCardPage) return [];
  return q("SELECT id, title FROM crm_forms WHERE workspace_id=? AND project_id=? AND active=1 AND form_type='form' ORDER BY title LIMIT 200", [scope.workspaceId, scope.projectId]).catch(() => []);
}
export async function saveCard(scope, input) {
  on();
  const v = {
    name: str(input.name, { max: 120, min: 1, label: 'Name' }), title: str(input.title, { max: 120, label: 'Role' }), business: str(input.business, { max: 120, label: 'Business' }),
    phone: str(input.phone, { max: 30, label: 'Phone' }), email: str(input.email, { max: 120, label: 'Email' }), intro: str(input.intro, { max: 500, label: 'Intro' }),
    website: input.website ? safeUrl(input.website, 'Website') : '',
  };
  if (v.phone && !PHONE.test(v.phone)) fail(400, 'Enter a valid phone number');
  if (v.email && !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(v.email)) fail(400, 'Enter a valid email');
  if (v.website.length > 500) fail(400, 'The website address is too long');
  const links = parseLinks(input.links); const hours = parseHours(input.hours);
  const formId = input.form_id ? idOf(input.form_id, 'Form') : null;
  return tx(async (db) => {
    if (formId && !(await db.get("SELECT id FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=? AND active=1 AND form_type='form'", [formId, scope.workspaceId, scope.projectId]))) fail(404, 'Form not found');
    const args = [v.name, v.title, v.business, v.phone, v.email, v.website, v.intro, JSON.stringify(links), JSON.stringify(hours), formId];
    if (input.card_id) {
      const id = idOf(input.card_id, 'Card');
      const r = await db.run('UPDATE crm_card_pages SET name=?, title=?, business=?, phone=?, email=?, website=?, intro=?, links=?, hours=?, form_id=? WHERE id=? AND workspace_id=? AND project_id=?', [...args, id, scope.workspaceId, scope.projectId]);
      if (!r.affectedRows) fail(404, 'Card not found');
      await activity(db, scope, 'card.saved', id, v.name);
      return { id, updated: true };
    }
    const token = crypto.randomBytes(16).toString('hex');
    const r = await db.run('INSERT INTO crm_card_pages (workspace_id, project_id, name, title, business, phone, email, website, intro, links, hours, form_id, token) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, ...args, token]);
    await activity(db, scope, 'card.created', Number(r.insertId), v.name);
    return { id: Number(r.insertId), token, path: `/card/${token}` };
  });
}
export async function setCardActive(scope, input) {
  on();
  const id = idOf(input.card_id, 'Card');
  const active = ['1', 'true', 'on', true].includes(input.active) ? 1 : 0;
  const r = await q('UPDATE crm_card_pages SET active=? WHERE id=? AND workspace_id=? AND project_id=?', [active, id, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Card not found');
  return { id, active: !!active };
}
// A counted QR code for the card: scans go through a trigger link to /card/<token>, so the picture never changes if the card moves.
export async function makeCardQr(scope, input) {
  on();
  const c = await one('SELECT id, name, token FROM crm_card_pages WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.card_id, 'Card'), scope.workspaceId, scope.projectId]);
  if (!c) fail(404, 'Card not found');
  const l = await saveLink(scope, { name: `QR: Card ${c.name}`, target_url: `${config.appUrl}/card/${c.token}` });
  const r = await q('INSERT INTO crm_qr_codes (workspace_id, project_id, name, target_url, link_id, kind) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, `Card: ${c.name}`.slice(0, 120), l.url, l.id, 'url']);
  await q('UPDATE crm_card_pages SET qr_id=? WHERE id=? AND workspace_id=? AND project_id=?', [Number(r.insertId), c.id, scope.workspaceId, scope.projectId]);
  return { id: Number(r.insertId), card_id: c.id, target_url: l.url };
}
// The live card for a public token, or null (wrong token, switched off and unknown all look the same). The row names its own workspace and project.
export async function publicCard(token) {
  if (!TOKEN.test(String(token || ''))) return null;
  const r = await one('SELECT * FROM crm_card_pages WHERE token=? AND active=1 AND workspace_id>0', [token]);
  if (!r) return null;
  const card = present(r);
  const f = card.form_id ? await one("SELECT token FROM crm_forms WHERE id=? AND workspace_id=? AND project_id=? AND active=1 AND form_type='form'", [card.form_id, r.workspace_id, r.project_id]) : null;
  card.form_path = f ? `/f/${f.token}` : '';
  return card;
}
