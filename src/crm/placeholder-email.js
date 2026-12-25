// Detect placeholder or fake contact emails so intake stores them as no email, with no consent and no sends.
// Keep the lists explicit: overly broad rules would drop real addresses.

export const PLACEHOLDER_LOCAL_PARTS = Object.freeze(['none', 'noemail', 'no-email', 'na', 'n/a', 'null', 'test', 'noreply', 'no-reply', 'donotreply', 'do-not-reply']);
export const RESERVED_DOMAINS = Object.freeze(['example.com', 'example.net', 'example.org']);
export const RESERVED_TLDS = Object.freeze(['example', 'test', 'invalid', 'localhost']);

const LOCAL_RE = /^[^\s@<>,]{1,64}$/;
const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function labelsOf(domain) {
  return String(domain || '').toLowerCase();
}

function isReservedDomain(domain) {
  if (RESERVED_DOMAINS.includes(domain)) return true;
  if (RESERVED_DOMAINS.some((d) => domain.endsWith(`.${d}`))) return true;
  const tld = domain.includes('.') ? domain.slice(domain.lastIndexOf('.') + 1) : domain;
  return RESERVED_TLDS.includes(tld);
}

function isDummyDomain(domain, dummyDomains) {
  const list = (dummyDomains || []).map((d) => labelsOf(d)).filter(Boolean);
  return list.some((d) => domain === d || domain.endsWith(`.${d}`));
}

function looksLikeEmail(local, domain) {
  if (local.length > 64 || domain.length > 253) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  return LOCAL_RE.test(local) && DOMAIN_RE.test(domain);
}

// classifyEmail(value) -> { email, reason }. email is the address to store, or null.
// reason is null when the address is kept; otherwise empty | invalid | placeholder_local | reserved_domain | dummy_domain.
export function classifyEmail(value, { dummyDomains } = {}) {
  if (value == null) return { email: null, reason: 'empty' };
  const raw = String(value).trim();
  if (!raw) return { email: null, reason: 'empty' };
  const at = raw.split('@');
  if (at.length !== 2 || !at[0] || !at[1]) return { email: null, reason: 'invalid' };
  const local = at[0];
  const domain = labelsOf(at[1]).replace(/\.$/, '');
  if (!local || !domain) return { email: null, reason: 'invalid' };
  if (PLACEHOLDER_LOCAL_PARTS.includes(local.toLowerCase())) return { email: null, reason: 'placeholder_local' };
  if (isReservedDomain(domain)) return { email: null, reason: 'reserved_domain' };
  if (isDummyDomain(domain, dummyDomains)) return { email: null, reason: 'dummy_domain' };
  if (!looksLikeEmail(local, domain)) return { email: null, reason: 'invalid' };
  return { email: `${local.toLowerCase()}@${domain}`, reason: null };
}


// What to pass to createContact on an intake write: null for a placeholder, the normalized address otherwise.
export function intakeEmail(value) {
  const classified = classifyEmail(value);
  return {
    classified,
    email: isPlaceholderReason(classified.reason) ? null : classified.email,
    isPlaceholder: isPlaceholderReason(classified.reason),
    isInvalid: classified.reason === 'invalid' || classified.reason === 'empty',
  };
}

export function isPlaceholderReason(reason) {
  return reason === 'placeholder_local' || reason === 'reserved_domain' || reason === 'dummy_domain';
}

const WHY = {
  placeholder_local: 'placeholder local part',
  reserved_domain: 'reserved example or test domain',
  dummy_domain: 'configured dummy or internal domain',
};

export function placeholderAuditDetail(classified, raw) {
  const shown = String(raw ?? '').trim().slice(0, 80);
  const why = WHY[classified?.reason] || classified?.reason || 'placeholder';
  return `Placeholder email "${shown}" was not stored (${why}).`;
}


// Drop placeholder addresses from a cleaned extra-email list (lowercase unique strings).
export function withoutPlaceholderEmails(list) {
  return (list || []).filter((e) => classifyEmail(e).email);
}
export async function recordPlaceholderIfNeeded(db, scope, contactId, classified, raw) {
  if (!isPlaceholderReason(classified?.reason) || !contactId) return;
  // The note is for staff only. It runs inside the lead's own transaction, so an error here must never drop the lead.
  try {
    await db.run(
      'INSERT INTO crm_activity (workspace_id, project_id, actor_id, action, entity_id, detail) VALUES (?,?,?,?,?,?)',
      [scope.workspaceId, scope.projectId, scope.userId ?? null, 'contact.email_placeholder', contactId, placeholderAuditDetail(classified, raw)],
    );
  } catch { /* the reason note is best effort */ }
}
