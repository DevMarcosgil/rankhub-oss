// src/field/estimator-embed-kit.js - Field > Add Instant Estimator to your site (Roofr RX-w7-05, no migration).
// A link's address is shown once, when it is made, and only its SHA-256 is stored (src/field/estimator.js). So this page does not look
// a link up: the owner pastes the link they saved, it is hashed, and it must be one of THIS workspace and project's links, active.
// The snippets are the existing ones (src/field/estimator-embed.js): a sandboxed iframe, or a script that builds the same iframe.
import { one } from '../db.js';
import { fail } from '../crm/store.js';
import { hashToken } from '../util/token-hash.js';
import { TOKEN_RE, SANDBOX, iframeSnippet, scriptSnippet } from './estimator-embed.js';

// A pasted full link (https://host/estimate/<token>, with or without /embed), a path, or the bare 43-character token -> the token, or null.
export function tokenFromLink(text) {
  const s = String(text ?? '').trim();
  if (!s || s.length > 600) return null;
  const m = /\/estimate\/([A-Za-z0-9_-]{43})(?:[/?#]|$)/.exec(s);
  if (m) return m[1];
  return TOKEN_RE.test(s) ? s : null;
}

// The kit for one pasted link. Throws a 400 (not a link), 404 (not this project's link) or 409 (turned off); never reveals another
// workspace's link: an unknown token and another workspace's token read the same.
export async function embedKitFor(scope, link, origin) {
  const token = tokenFromLink(link);
  if (!token) fail(400, 'Paste the full link of one of your estimator links (it ends in 43 letters and numbers).');
  const row = await one('SELECT id, name, active, token_hint FROM field_estimators WHERE token_hash=? AND workspace_id=? AND project_id=?', [hashToken(token), scope.workspaceId, scope.projectId]);
  if (!row) fail(404, 'That is not an estimator link of this project. Paste a current link, or press New link on the Instant Estimator page.');
  if (!row.active) fail(409, 'That link is turned off, so a visitor would see "not available". Turn it on first on the Instant Estimator page.');
  return {
    name: row.name, token_hint: row.token_hint, sandbox: SANDBOX,
    iframe: iframeSnippet(origin, token), script: scriptSnippet(origin, token),
    preview_path: `/estimate/${token}/embed`,
  };
}

// The links of this project, to help the owner recognise which one to paste. No token, only the name and the last six characters.
export async function linkChoices(scope, q) {
  const rows = await q('SELECT name, token_hint, active FROM field_estimators WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 50', [scope.workspaceId, scope.projectId]);
  return rows.map((r) => ({ name: r.name, token_hint: r.token_hint, active: !!r.active }));
}
