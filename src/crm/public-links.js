// src/crm/public-links.js - customer links to documents (/d/<token> estimates and invoices, /p/<token> proposals) and to
// change orders (/c/<token>). Hashed tokens (migration 253): public_link_tokens stores only the SHA-256 of each token.
//
// A document can have SEVERAL live links, because it is sent more than once (an invoice, then reminders, then a receipt)
// and every message must carry a link that works. mintLink() adds one and returns the token exactly once; it never turns
// an earlier one off, so a link already in a customer's inbox keeps working. revokeLinks() turns every link of one
// document off. The old crm_documents.public_token / field_change_orders.public_token columns were backfilled into this
// table by migration 253 and nulled; nothing writes them any more.
import { q } from '../db.js';
import { hashToken, tokenHint, newHexToken } from '../util/token-hash.js';

export const KINDS = ['document', 'change_order'];
// A subquery for a WHERE clause: the id a live token points to. One parameter: hashToken(token).
export const DOC_TOKEN_SQL = "(SELECT t.ref_id FROM public_link_tokens t WHERE t.kind='document' AND t.token_hash=? AND t.revoked_at IS NULL)";
export const CO_TOKEN_SQL = "(SELECT t.ref_id FROM public_link_tokens t WHERE t.kind='change_order' AND t.token_hash=? AND t.revoked_at IS NULL)";
export const TOKEN = /^[a-f0-9]{32}$/;

// `run` is db.run inside a transaction, or the pool's q. source: where the link was made (staff, email, send, portal).
export async function mintLink(scope, kind, refId, { source = 'staff', run = null } = {}) {
  if (!KINDS.includes(kind)) throw new Error(`unknown link kind ${kind}`);
  const token = newHexToken();
  const sql = 'INSERT INTO public_link_tokens (workspace_id, project_id, kind, ref_id, token_hash, token_hint, source, created_by) VALUES (?,?,?,?,?,?,?,?)';
  const args = [scope.workspaceId, scope.projectId, kind, Number(refId), hashToken(token), tokenHint(token), String(source).slice(0, 16), scope.userId ?? null];
  if (run) await run(sql, args); else await q(sql, args);
  return token;
}
export async function revokeLinks(scope, kind, refId) {
  const r = await q('UPDATE public_link_tokens SET revoked_at=NOW() WHERE workspace_id=? AND project_id=? AND kind=? AND ref_id=? AND revoked_at IS NULL', [scope.workspaceId, scope.projectId, kind, Number(refId)]);
  return r.affectedRows;
}
export async function liveLinkCount(scope, kind, refId) {
  const r = await q('SELECT COUNT(*) AS n FROM public_link_tokens WHERE workspace_id=? AND project_id=? AND kind=? AND ref_id=? AND revoked_at IS NULL', [scope.workspaceId, scope.projectId, kind, Number(refId)]);
  return Number(r[0]?.n || 0);
}
