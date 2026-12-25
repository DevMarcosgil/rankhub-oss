// Job and customer merge fields (Roofr lane J, 2026-10-30): {{job.address}} {{job.name}} {{job.code}} {{job.status}}
// {{job.owner}} {{job.owner_email}} and {{customer.full_name}} {{customer.first_name}} {{customer.last_name}}.
// A known token with no value fills with nothing (a blank, never the braces); an unknown token is left as typed, so the
// merge-field check can flag it. Used by saved email templates, campaigns, document emails and workflow steps.

export const JOB_KEYS = ['description', 'address', 'name', 'code', 'status', 'type', 'owner', 'owner_email'];
export const CUSTOMER_KEYS = ['full_name', 'first_name', 'last_name'];

const TOKEN = /\{\{\s*(job|customer)\.([a-z0-9_]{1,40})\s*\}\}/gi;

// Pure: fill the job / customer tokens of `text` from a flat vars object { 'job.address': '...', ... }.
export function fillJobTokens(text, vars = {}) {
  return String(text ?? '').replace(TOKEN, (whole, ns, key) => {
    const k = `${ns.toLowerCase()}.${key.toLowerCase()}`;
    const known = k.startsWith('job.') ? JOB_KEYS.includes(k.slice(4)) : CUSTOMER_KEYS.includes(k.slice(9));
    return known ? String(vars[k] ?? '') : whole;
  });
}

// The general merge renderer consumes the job namespace, including fallback clauses.
// Give it the explicitly selected job, even if that job has no values in this project.
export function jobFields(vars) {
  return Object.fromEntries(Object.entries(vars).filter(([key]) => key.startsWith('job.')).map(([key, value]) => [key.slice(4), value]));
}

// The customer's name split for {{customer.*}}.
export function customerVars(name) {
  const full = String(name ?? '').trim().replace(/\s+/g, ' ');
  const parts = full ? full.split(' ') : [];
  return { 'customer.full_name': full, 'customer.first_name': parts[0] || '', 'customer.last_name': parts.length > 1 ? parts[parts.length - 1] : '' };
}

// Read the values for one job. `db` is anything with get(sql, params) and all(sql, params). The owner is the job's first
// sales rep (Job people); a rep who is a user also gives the owner email.
export async function jobVars(db, scope, job, contactName = '') {
  const vars = { ...customerVars(contactName) };
  if (!job) return vars;
  const owner = await db.get(`SELECT p.name, u.email FROM field_job_people p LEFT JOIN users u ON u.id=p.user_id AND u.workspace_id=p.workspace_id
    WHERE p.job_id=? AND p.workspace_id=? AND p.project_id=? AND p.role='sales_rep' ORDER BY p.position, p.id LIMIT 1`, [job.id, scope.workspaceId, scope.projectId]);
  Object.assign(vars, {
    'job.description': String(job.description || '').trim(),
    'job.address': job.address || '', 'job.name': job.address || job.job_code || '', 'job.code': job.job_code || '',
    'job.status': job.status || '', 'job.type': job.type || '',
    'job.owner': owner?.name || job.sales_rep || '', 'job.owner_email': owner?.email || '',
  });
  return vars;
}
