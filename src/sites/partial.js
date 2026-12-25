// Partial survey capture (GHL parity wave 2, lane 11, GHL-710). When the owner turns it on for a survey, the survey page sends the
// visitor's name and email as soon as they are typed, so a visitor who leaves halfway still leaves a contact. Nothing else is
// sent (no answers), no consent is implied, and the contact is tagged partial-survey so a workflow can treat it differently. An
// existing contact is never changed. Public: honeypot, per-address limit, and it only works for a form whose switch is on.
import { one } from '../db.js';
import { tx, createContact } from '../crm/store.js';
import { consumeRateLimit } from '../security.js';

export const FORM_TOKEN = /^[a-f0-9]{64}$/;
export async function capturePartial(token, input, { ip = '' } = {}) {
  if (!FORM_TOKEN.test(String(token))) return { status: 404 };
  if (input?.website) return { status: 204 };
  if (!await consumeRateLimit(`site-partial-form:${ip}`, { limit: 10, seconds: 600 }) || !await consumeRateLimit(`site-partial-form-all:${token}`, { limit: 200, seconds: 3600 })) return { status: 429 };
  const form = await one('SELECT id, workspace_id, project_id FROM crm_forms WHERE token=? AND active=1 AND partial_capture=1', [token]);
  if (!form) return { status: 404 };
  const email = String(input?.email || '').trim().toLowerCase().slice(0, 254);
  const name = String(input?.name || '').replace(/[<>]/g, '').trim().slice(0, 160);
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { status: 204 };
  const sc = { workspaceId: form.workspace_id, projectId: form.project_id, userId: null };
  await tx(async (db) => {
    let c = await db.get('SELECT id FROM crm_contacts WHERE project_id=? AND email=? AND workspace_id=? AND deleted_at IS NULL', [form.project_id, email, form.workspace_id]);
    if (!c) {
      c = await createContact(db, sc, { name, email, phone: String(input?.phone || '').replace(/[^0-9+().\-\s]/g, '').slice(0, 40), source: 'survey-partial' });
      await db.run('INSERT IGNORE INTO crm_contact_tags (workspace_id, contact_id, tag) VALUES (?,?,?)', [form.workspace_id, c.id, 'partial-survey']);
    }
  });
  return { status: 204 };
}
