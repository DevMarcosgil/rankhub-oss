// src/crm/auto-company.js — W1.4 D-A1-006: when a contact is saved with a work email, find or make the company for that email's website.
// A leaf module (database only), so store.js can call it from createContact without an import cycle. Off until the workspace turns it on
// (crm_contact_config, user_id 0, k 'auto_company'). Free-mail domains never make a company; the exclusion list can be extended.
import { q, one } from '../db.js';

export const FREE_MAIL = ['gmail.com', 'googlemail.com', 'yahoo.com', 'ymail.com', 'hotmail.com', 'outlook.com', 'live.com', 'msn.com', 'aol.com', 'icloud.com', 'me.com', 'mac.com',
  'comcast.net', 'att.net', 'sbcglobal.net', 'verizon.net', 'bellsouth.net', 'cox.net', 'charter.net', 'earthlink.net', 'proton.me', 'protonmail.com', 'gmx.com', 'mail.com', 'zoho.com', 'yandex.com'];
const DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const keyOf = (v) => String(v ?? '').trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/[/?#].*$/, '').replace(/^www\./, '').replace(/\.+$/, '');

export async function getSetting(scope, db = null) {
  const row = await (db ? db.get.bind(db) : one)('SELECT v FROM crm_contact_config WHERE workspace_id=? AND project_id=? AND user_id=0 AND k=?', [scope.workspaceId, scope.projectId, 'auto_company']);
  let v = null; try { v = row ? JSON.parse(row.v) : null; } catch { v = null; }
  return { on: !!v?.on, exclude: Array.isArray(v?.exclude) ? v.exclude.filter(d => DOMAIN.test(d)).slice(0, 200) : [] };
}
export function parseExclude(text) {
  const list = (Array.isArray(text) ? text : String(text ?? '').split(/[\s,;]+/)).map(keyOf).filter(Boolean);
  return [...new Set(list)];
}
// The domain of an email that may make a company, or '' (free mail, an excluded domain, or not a domain).
export function companyDomain(email, exclude = []) {
  const at = String(email ?? '').lastIndexOf('@');
  if (at < 0) return '';
  const d = keyOf(String(email).slice(at + 1));
  if (!DOMAIN.test(d) || FREE_MAIL.includes(d) || exclude.map(keyOf).includes(d)) return '';
  return d;
}
const titleOf = (domain) => domain.split('.')[0].split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ').slice(0, 150);

// Runs inside the caller's transaction (db). `force` true/false overrides the workspace setting for one call (an import's own switch).
// Returns { company_id, created } or null. A contact that already has a company is left alone.
export async function ensureCompanyFor(db, scope, contact, { force } = {}) {
  if (!contact?.email || contact.company_id) return null;
  const cfg = await getSetting(scope, db);
  if (!(force === undefined || force === null ? cfg.on : force)) return null;
  const domain = companyDomain(contact.email, cfg.exclude);
  if (!domain) return null;
  const rows = await db.all('SELECT id, name, domain FROM crm_companies WHERE workspace_id=? AND project_id=? AND archived_at IS NULL AND domain LIKE ?', [scope.workspaceId, scope.projectId, `%${domain.replace(/[\\%_]/g, '\\$&')}%`]);
  let hit = rows.find(r => keyOf(r.domain) === domain); let created = false;
  if (!hit) {
    let name = titleOf(domain);
    if (await db.get('SELECT id FROM crm_companies WHERE project_id=? AND name=?', [scope.projectId, name])) name = `${name} (${domain})`.slice(0, 160);
    const r = await db.run('INSERT INTO crm_companies (workspace_id, project_id, name, domain, phone, address) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, name, domain, '', '']);
    hit = { id: r.insertId, name }; created = true;
  }
  await db.run('UPDATE crm_contacts SET company_id=?, company=IF(company=\'\' OR company IS NULL, ?, company) WHERE id=? AND workspace_id=?', [hit.id, hit.name, contact.id, scope.workspaceId]);
  return { company_id: Number(hit.id), created, name: hit.name };
}
// Settings page / API: read and save (owner or admin; checked by the caller on the loaded user).
export async function saveSetting(scope, { on, exclude }) {
  const v = JSON.stringify({ on: !!on, exclude: parseExclude(exclude).filter(d => DOMAIN.test(d)).slice(0, 200) });
  await q('INSERT INTO crm_contact_config (workspace_id, project_id, user_id, k, v) VALUES (?,?,0,?,?) ON DUPLICATE KEY UPDATE v=VALUES(v)', [scope.workspaceId, scope.projectId, 'auto_company', v]);
  return getSetting(scope);
}
