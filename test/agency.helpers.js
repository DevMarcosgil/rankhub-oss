// Shared fixtures for the agency / SaaS / OAuth tests (lane 15). Every name, email and domain is fake.
import { createBrowser } from './helpers.js';

const { q, one } = await import('../src/db.js');
const { createWorkspaceWithOwner, signSession, hashPassword } = await import('../src/auth.js');

export const sessionFor = (userId, workspaceId, extra = {}) => signSession({ uid: userId, wid: workspaceId, sv: 0, exp: Date.now() + 3600000, ...extra });
export const JSON_H = { accept: 'application/json' };

/** A workspace on `plan` with its owner, one project and a signed-in browser. agencyOn flips is_agency without the route. */
export async function tenant(app, email, { plan = 'agency', agencyOn = false, name } = {}) {
  const { workspaceId, userId } = await createWorkspaceWithOwner({ email, password: 'longenough123', workspaceName: name || `${email} co`, plan });
  if (agencyOn) await q('UPDATE workspaces SET is_agency = 1 WHERE id = ?', [workspaceId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, 'Main brand', 'main.example']);
  const user = await one('SELECT * FROM users WHERE id = ?', [userId]);
  const b = createBrowser(app, { cookie: `rh_session=${sessionFor(userId, workspaceId)}` });
  return { workspaceId, userId, projectId: p.insertId, user, b, post: (url, payload = {}) => b.post(url, payload, JSON_H), get: (url) => b.get(url, JSON_H) };
}

/** Another login in the same workspace (a member row too), with its own browser. */
export async function addUser(app, workspaceId, email, role = 'admin') {
  const r = await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, email, hashPassword('longenough123'), email.split('@')[0], role]);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [r.insertId, workspaceId, role]);
  const b = createBrowser(app, { cookie: `rh_session=${sessionFor(r.insertId, workspaceId)}` });
  return { userId: r.insertId, workspaceId, b, post: (url, payload = {}) => b.post(url, payload, JSON_H), get: (url) => b.get(url, JSON_H) };
}

/** A client account under `agency`, created through the route, with the agency owner as its admin. */
export async function newSub(agency, name, extra = {}) {
  const res = await agency.post('/agency/sub-accounts', { name, domain: `${name.toLowerCase().replace(/[^a-z0-9]/g, '')}.example`, ...extra });
  if (res.statusCode !== 200) throw new Error(`sub-account create failed ${res.statusCode}: ${res.body}`);
  return res.json();
}

/** Setup rows a snapshot should carry, plus customer rows it must never carry. Returns the markers to look for. */
export async function seedConfig(workspaceId, projectId) {
  const W = workspaceId; const P = projectId;
  const pipe = await q('INSERT INTO crm_pipelines (workspace_id, project_id, name) VALUES (?,?,?)', [W, P, 'Roof leads']);
  const s1 = await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,?,?,'open')", [W, pipe.insertId, 'New lead', 0]);
  const s2 = await q("INSERT INTO crm_stages (workspace_id, pipeline_id, name, position, kind) VALUES (?,?,?,?,'won')", [W, pipe.insertId, 'Job won', 1]);
  await q("INSERT INTO crm_custom_fields (workspace_id, project_id, object_type, field_key, label, field_type) VALUES (?,?,'contact','roof_age','Roof age','text')", [W, P]);
  await q("INSERT INTO crm_custom_values (workspace_id, project_id, value_key, label, value_text) VALUES (?,?,'office_phone','Office phone','555-0199-PRIVATE')", [W, P]);
  await q("INSERT INTO crm_tag_colors (workspace_id, project_id, tag, color) VALUES (?,?,'hot','red')", [W, P]);
  await q("INSERT INTO crm_message_templates (workspace_id, project_id, name, channel, subject, body) VALUES (?,?,'Thanks','sms','','Thanks for calling.')", [W, P]);
  const cal = await q("INSERT INTO crm_calendars (workspace_id, project_id, token, name, timezone, availability, booking_secret) VALUES (?,?,?,?,?,?,?)", [W, P, 'a'.repeat(32), 'Estimates', 'America/New_York', '{}', 'b'.repeat(64)]);
  const form = await q("INSERT INTO crm_forms (token, workspace_id, project_id, title, stage_id, fields) VALUES (?,?,?,?,?,?)", ['c'.repeat(64), W, P, 'Request a quote', s1.insertId, '[]']);
  const definition = {
    trigger: { type: 'pipeline_stage_changed', config: { pipeline_id: pipe.insertId, stage_id: s2.insertId } },
    steps: [
      { id: 's1', type: 'webhook', config: { url: 'https://hooks.example.com/in?token=WEBHOOK-SECRET', headers: { Authorization: 'Bearer HEADER-SECRET' } }, next: 's2' },
      { id: 's2', type: 'create_appointment', config: { calendar_id: cal.insertId, form_id: form.insertId, assignee_id: 77 } },
    ],
  };
  await q("INSERT INTO crm_workflows (workspace_id, project_id, name, status, draft_definition, trigger_type) VALUES (?,?,?,'published',?,?)", [W, P, 'After win', JSON.stringify(definition), 'pipeline_stage_changed']);
  // Customer data that must never travel.
  await q("INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone) VALUES (?,?,?,?,?)", [W, P, 'Jane Customer', 'jane.customer@example.com', '555-0100']);
  await q("INSERT INTO crm_products (workspace_id, project_id, name, price_cents) VALUES (?,?,?,?)", [W, P, 'Secret price list item', 91827364]);
  return { pipelineId: pipe.insertId, stageIds: [s1.insertId, s2.insertId], calendarId: cal.insertId, formId: form.insertId, secrets: ['WEBHOOK-SECRET', 'HEADER-SECRET', '555-0199-PRIVATE'], customer: ['jane.customer@example.com', 'Jane Customer', '555-0100', 'Secret price list item', '91827364'] };
}
