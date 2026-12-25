import crypto from 'node:crypto';

// Review hashes bind the form to the item the owner saw. The authenticated
// session remains the sole source of authority, never a hash or caller field.
function digest(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value, (_, v) => {
    if (typeof v === 'bigint') return String(v);
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]));
    }
    return v;
  })).digest('hex');
}

export function humanOwner(auth, workspaceId) {
  return auth?.kind === 'session' && auth.user?.role === 'owner' &&
    Number(auth.user.id) > 0 && Number(workspaceId) > 0 && Number(auth.workspace?.id) === Number(workspaceId) &&
    !auth.internal && !auth.acting && !auth.delegatedRunId && !auth.impersonator && !auth.support && !auth.apiKey && auth.apiKeyId == null &&
    !auth.harnessOrigin && !auth.harnessApproval && !auth.delegatedRun && !auth.user.deactivated_at;
}

export function trustedRole(auth = {}, args = {}) {
  let scopes = auth.apiKey?.scopes ?? auth.scopes;
  if (typeof scopes === 'string') {
    try { scopes = JSON.parse(scopes); } catch { return null; }
  }
  if (Array.isArray(scopes)) {
    for (const scope of scopes) {
      const match = /^role:([A-Za-z0-9._-]{1,80})$/.exec(String(scope).trim());
      if (match) return match[1];
    }
  } else if (scopes?.role) return String(scopes.role).slice(0, 80);
  return humanOwner(auth, auth.workspace?.id) && args.role_id ? String(args.role_id).slice(0, 80) : null;
}

export function actionDigest(a) {
  return digest([a.workspace_id, a.project_id, a.id, a.tool, a.action, a.entity_ref, a.requester, a.payload,
    a.policy_version, a.policy_hash, a.envelope_id, a.tier, a.reason, a.facts, a.expires_at]);
}

export function emailDigest(m) {
  return digest([m.workspace_id, m.project_id, m.id, m.conversation_id, m.contact_id, m.destination, m.cc, m.bcc,
    m.subject, m.body, m.body_html, m.sender_id, m.sender_email, m.reply_to, m.source_type, m.campaign_id, m.sequence_id, m.attachment_manifest]);
}

export function validateReview(row, {auth, projectId, reviewHash}) {
  if (!row || !humanOwner(auth, row.workspace_id) ||
      (projectId !== undefined && (!(Number(projectId) > 0) || Number(projectId) !== Number(row.project_id)))) {
    throw Object.assign(new Error('Approval not found.'), {code:'not_found'});
  }
  // The review-hash bind applies to callers that reviewed the approval (the
  // shells and the management surfaces always pass it). Internal callers that
  // never saw a review hash are bound by the owner + project checks instead.
  if (reviewHash !== undefined && reviewHash !== actionDigest(row)) {
    throw Object.assign(new Error('The approval changed. Refresh and review it again.'), {code:'approval_changed'});
  }
}
