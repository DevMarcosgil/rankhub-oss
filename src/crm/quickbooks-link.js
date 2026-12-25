// src/crm/quickbooks-link.js — QuickBooks link state per invoice (Roofr re-audit row RF-11, lane D, migration 325).
// A stored record says whether an invoice is linked to QuickBooks (its QuickBooks id), which fields changed since the
// last sync (outdated_fields), when it last synced and the last message. The sync itself is a stub: with no QuickBooks
// credential it records and reports "not connected" and nothing leaves the server. The credential (an Intuit OAuth
// client id, secret and realm id, plus the consent click) is PENDING-MARCOS item 27; it is never worked around.
import { q } from '../db.js';
import { tx, fail, idOf } from './store.js';

export const STATUSES = ['not_connected', 'never', 'linked', 'outdated', 'error'];
export const CREDENTIAL_KEYS = ['QUICKBOOKS_CLIENT_ID', 'QUICKBOOKS_CLIENT_SECRET', 'QUICKBOOKS_REALM_ID'];
export const NOT_CONNECTED = 'QuickBooks is not connected. Add the Intuit app credentials and connect the company (PENDING-MARCOS item 27); until then invoices stay in RankHub only.';

// Pure: are the credentials present? Reads the given env (process.env by default); never echoes a value.
export function hasCredential(env = process.env) {
  return CREDENTIAL_KEYS.every((k) => typeof env[k] === 'string' && env[k].trim() !== '');
}
const parseFields = (v) => { if (!v) return []; try { const x = JSON.parse(v); return Array.isArray(x) ? x.map(String) : []; } catch { return []; } };
// Pure: the link state the editor shows, from a stored row (or none).
export function linkState(row, connected = false) {
  if (!row) return { connected, status: connected ? 'never' : 'not_connected', quickbooks_id: null, outdated_fields: [], last_sync_at: null, message: connected ? 'Not synced yet.' : NOT_CONNECTED };
  const outdated = parseFields(row.outdated_fields);
  const status = !connected ? 'not_connected' : row.quickbooks_id ? (outdated.length ? 'outdated' : 'linked') : (row.status === 'error' ? 'error' : 'never');
  return { connected, status, quickbooks_id: row.quickbooks_id || null, outdated_fields: outdated, last_sync_at: row.last_sync_at || null, message: !connected ? NOT_CONNECTED : row.last_message || '' };
}

export async function readLink(scope, documentId, env = process.env) {
  const row = (await q('SELECT * FROM crm_quickbooks_links WHERE workspace_id=? AND project_id=? AND document_id=?', [scope.workspaceId, scope.projectId, idOf(documentId, 'Document')]))[0];
  return linkState(row || null, hasCredential(env));
}
// Called inside the editing transaction when an invoice changes: a linked invoice remembers which fields are now
// stale in QuickBooks. Invoices never synced have no row and nothing to remember.
export async function noteChange(db, scope, documentId, fields = []) {
  const row = await db.get('SELECT id, quickbooks_id, outdated_fields FROM crm_quickbooks_links WHERE workspace_id=? AND document_id=? FOR UPDATE', [scope.workspaceId, documentId]);
  if (!row || !row.quickbooks_id) return false;
  const next = [...new Set([...parseFields(row.outdated_fields), ...fields.map(String)])];
  await db.run('UPDATE crm_quickbooks_links SET outdated_fields=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [JSON.stringify(next), row.id, scope.workspaceId]);
  return true;
}
// The sync stub. Without a credential it stores a not_connected record with the message and returns it; nothing is
// sent anywhere. With a credential present the OAuth client is not built in this lane, so it says so honestly.
export async function syncInvoice(scope, input, env = process.env) {
  const pay = await import('./payments.js');
  const connected = hasCredential(env);
  return tx(async (db) => {
    const d = await pay.ownedDoc(db, scope, input.document_id, true);
    if (d.kind !== 'invoice') fail(400, 'Only invoices sync to QuickBooks');
    const message = connected ? 'QuickBooks credentials found, but the sync client is not built yet; nothing was sent.' : NOT_CONNECTED;
    const status = connected ? 'error' : 'not_connected';
    await db.run(`INSERT INTO crm_quickbooks_links (workspace_id, project_id, document_id, status, last_message) VALUES (?,?,?,?,?)
      ON DUPLICATE KEY UPDATE status=VALUES(status), last_message=VALUES(last_message), updated_at=CURRENT_TIMESTAMP(3)`, [scope.workspaceId, scope.projectId, d.id, status, message.slice(0, 300)]);
    const row = await db.get('SELECT * FROM crm_quickbooks_links WHERE workspace_id=? AND document_id=?', [scope.workspaceId, d.id]);
    return { document_id: Number(d.id), synced: false, ...linkState(row, connected) };
  });
}
