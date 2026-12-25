// Shared setup for test/r13-seo.*.test.js (round 13 track 1). Not a test file itself.
import fs from 'node:fs';
import { createBrowser } from './helpers.js';

export const SERP_WITH_ADS = JSON.parse(fs.readFileSync(new URL('./fixtures/r13-serp-regular-with-ads.json', import.meta.url), 'utf8'));

// A workspace with an owner, one project and a browser session. plan 'internal' = verified email, no caps.
export async function tenant(app, email, { plan = 'internal', domain = 'acmeroofing.example', name = 'Acme Roofing', location_code = 1017874, location_name = 'Richmond, Kentucky, United States', settings = null } = {}) {
  const { q } = await import('../src/db.js');
  const { createWorkspaceWithOwner, signSession } = await import('../src/auth.js');
  const id = await createWorkspaceWithOwner({ email, password: 'strong-test-password-123', workspaceName: email, plan });
  await q('UPDATE users SET ui_mode = "advanced" WHERE id = ?', [id.userId]);
  const p = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name, settings) VALUES (?, ?, ?, ?, ?, ?)', [id.workspaceId, name, domain, location_code, location_name, settings ? JSON.stringify(settings) : null]);
  const token = signSession({ uid: id.userId, wid: id.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { ...id, projectId: p.insertId, cookie: `rh_session=${token}`, b: createBrowser(app, { cookie: `rh_session=${token}` }) };
}

export async function addProject(t, { domain, name, location_code = 1017818, location_name = 'Lexington, Kentucky, United States' }) {
  const { q } = await import('../src/db.js');
  const p = await q('INSERT INTO projects (workspace_id, name, domain, location_code, location_name) VALUES (?, ?, ?, ?, ?)', [t.workspaceId, name, domain, location_code, location_name]);
  return p.insertId;
}

// Another login of the same workspace with a role (member, viewer, admin).
export async function member(app, t, email, role = 'member') {
  const { q } = await import('../src/db.js');
  const { signSession } = await import('../src/auth.js');
  const u = await q("INSERT INTO users (workspace_id, email, password_hash, name, role, email_verified_at, ui_mode) VALUES (?, ?, 'x', ?, ?, NOW(), 'advanced')", [t.workspaceId, email, role, role]);
  await q('INSERT IGNORE INTO workspace_members (user_id, workspace_id, role) VALUES (?, ?, ?)', [u.insertId, t.workspaceId, role]);
  const token = signSession({ uid: u.insertId, wid: t.workspaceId, sv: 0, exp: Date.now() + 3600000 });
  return { userId: u.insertId, cookie: `rh_session=${token}`, b: createBrowser(app, { cookie: `rh_session=${token}` }) };
}

// Replaces globalThis.fetch: DataForSEO, Anthropic and every outside host are recorded and refused unless `answer`
// returns a Response for them. Returns { calls, restore }.
export function guardFetch(answer = () => null) {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (u, opts) => {
    const url = String(u?.url || u);
    if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(url)) return real(u, opts);
    calls.push({ url, body: opts?.body ? String(opts.body) : null });
    const r = await answer(url, opts);
    if (r) return r;
    throw new Error(`outside call refused in test: ${url}`);
  };
  return { calls, restore: () => { globalThis.fetch = real; } };
}

export const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
export const dfsEnvelope = (result, cost = 0.02) => ({ version: '0.1.20250101', status_code: 20000, status_message: 'Ok.', time: '0.5 sec.', cost, tasks_count: 1, tasks_error: 0, tasks: [{ id: '10061214-0000-0000-0000-000000000000', status_code: 20000, status_message: 'Ok.', time: '0.4 sec.', cost, result_count: 1, path: [], data: {}, result }] });
