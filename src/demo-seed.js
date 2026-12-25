// src/demo-seed.js — the App Review demo workspace (iOS spec M7). Fictional company, streets on "Example" roads,
// 859-555-01xx phones, example.com emails. No prices and no figures of any kind. Never real customers. Refuses
// production unless the operator passes allowProduction (Phase C, with Marcos's OK), and refuses to run twice.
import crypto from 'node:crypto';
import { q, one } from './db.js';
import { config } from './config.js';
import { createWorkspaceWithOwner, findUserByEmail, hashPassword, randomPassword } from './auth.js';
import * as team from './field/team.js';
import { savePrefs } from './crm/notifications.js';
import { canManageApns } from './integrations/apns-config.js';

export const DEMO_NAME = 'RankHub Demo Roofing';
const JOBS = [
  // Statuses are labels from DEFAULT_STATUSES (src/field/boards.js), so every card lands in a board column.
  ['DEMO-01', '100 Example Ave, Lexington, KY', 'Needs Bid'], ['DEMO-02', '214 Sample St, Lexington, KY', 'Bid Submitted'],
  ['DEMO-03', '35 Fictional Ct, Richmond, KY', 'Sold'], ['DEMO-04', '8 Example Ln, Richmond, KY', 'In Progress'],
  ['DEMO-05', '77 Example Blvd, Lexington, KY', 'Completed'], ['DEMO-06', '402 Demo Dr, Lexington, KY', 'Scheduled'],
];
const PEOPLE = [['Avery Example', '859-555-0101'], ['Blake Sample', '859-555-0102'], ['Casey Fiction', '859-555-0103'], ['Drew Demo', '859-555-0104'], ['Emery Test', '859-555-0105'], ['Finley Mock', '859-555-0106']];

export async function seedDemo({ email, allowProduction = false } = {}) {
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) throw new Error('A valid owner email is required.');
  if (config.isProd() && !allowProduction) throw new Error('Refusing to seed the demo workspace on production without --allow-production.');
  if (await one('SELECT id FROM workspaces WHERE name = ?', [DEMO_NAME])) throw new Error(`${DEMO_NAME} already exists.`);
  const password = randomPassword(20); const crewPassword = randomPassword(20);
  const { workspaceId, userId } = await createWorkspaceWithOwner({ workspaceName: DEMO_NAME, email: String(email).toLowerCase(), password, name: 'Demo Owner', plan: 'free' });
  await q('UPDATE users SET email_verified_at = NOW() WHERE id = ? AND workspace_id = ?', [userId, workspaceId]);
  const projectId = (await q('INSERT INTO projects (workspace_id, name, domain) VALUES (?,?,?)', [workspaceId, DEMO_NAME, 'demo-roofing.example'])).insertId;
  const scope = { workspaceId, projectId, userId };
  const crewEmail = `crew+${crypto.randomBytes(3).toString('hex')}@example.com`;
  const crewId = (await q('INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at) VALUES (?,?,?,?,?,NOW())', [workspaceId, crewEmail, hashPassword(crewPassword), 'Demo Crew', 'member'])).insertId;
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?,?,?)', [crewId, workspaceId, 'member']);
  await team.seedDefaultRoles(scope);
  const crewRole = (await team.listRoles(scope)).find((r) => r.name === 'Crew');
  await team.setUserRole(scope, { user_id: crewId, role_id: crewRole.id });
  const jobIds = [];
  for (let i = 0; i < JOBS.length; i++) {
    const [name, phone] = PEOPLE[i];
    const contactId = (await q('INSERT INTO crm_contacts (workspace_id, project_id, name, email, phone, source) VALUES (?,?,?,?,?,?)', [workspaceId, projectId, name, `${name.split(' ')[0].toLowerCase()}@example.com`, phone, 'manual'])).insertId;
    jobIds.push((await q('INSERT INTO field_jobs (workspace_id, project_id, job_code, address, status, contact_id) VALUES (?,?,?,?,?,?)', [workspaceId, projectId, JOBS[i][0], JOBS[i][1], JOBS[i][2], contactId])).insertId);
  }
  // Notifications are off by default (the five iPhone-app kinds). The demo logins turn them on, in this demo workspace only, so
  // App Review can see a push; real workspaces are never touched.
  const on = (kinds) => Object.fromEntries([['prefs_push', '1'], ...kinds.flatMap((k) => [[`in_app_${k}`, '1'], [`push_${k}`, '1']])]);
  await savePrefs({ workspaceId, userId }, on(['lead_new', 'job_assigned', 'bid_won', 'photo_recap', 'rank_score']));
  await savePrefs({ workspaceId, userId: crewId }, on(['job_assigned']));
  await team.assign(scope, { job_id: jobIds[3], user_id: crewId, role_label: 'crew' });
  return { workspaceId, projectId, ownerEmail: String(email).toLowerCase(), crewEmail, password, crewPassword };
}

// ---- Operator action (web): run seedDemo once from the app, because production's database is only reachable from the server. ----
// Same gate as the app push key on /account/devices: a browser session of the owner of the internal workspace.
export const DEFAULT_DEMO_EMAIL = 'appreview-demo@ops.example.com';
export function canSeedDemo(auth) { return canManageApns(auth); }
export async function demoWorkspace() { return one('SELECT id, created_at FROM workspaces WHERE name = ?', [DEMO_NAME]); }
const seedErr = (statusCode, message) => Object.assign(new Error(message), { statusCode, demoSeed: true });
let running = false;
// Returns { exists: true, workspaceId } when the demo workspace is already there (nothing is created or changed), else
// { created: true, ...logins } with the one-time passwords. Throws { demoSeed: true, statusCode } for operator mistakes.
export async function runDemoSeed(auth, { email, confirm } = {}) {
  if (!canSeedDemo(auth)) throw seedErr(403, 'Only the owner of the internal workspace may create the demo workspace.');
  if (!['1', 'on', 'true', true].includes(confirm)) throw seedErr(400, 'Tick the confirm box to create the demo workspace.');
  const mail = String(email || '').trim().toLowerCase() || DEFAULT_DEMO_EMAIL;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(mail) || mail.length > 190) throw seedErr(400, 'Enter a valid owner email for the demo login.');
  const have = await demoWorkspace();
  if (have) return { exists: true, workspaceId: have.id };
  if (await findUserByEmail(mail)) throw seedErr(409, 'That email already has a RankHub login. Use a different address for the demo owner.');
  if (running) throw seedErr(409, 'The demo workspace is being created. Reload in a moment.');
  running = true;
  try {
    // The operator's confirmed click on production is the "Marcos's OK" that seedDemo's own production guard asks for.
    return { created: true, ...(await seedDemo({ email: mail, allowProduction: true })) };
  } catch (e) {
    // A half-built demo workspace would block a retry and nobody would hold its passwords: remove it, then report.
    const partial = await demoWorkspace().catch(() => null);
    if (partial) await (await import('./account-delete.js')).purgeWorkspace(partial.id).catch(() => {});
    throw e;
  } finally { running = false; }
}
