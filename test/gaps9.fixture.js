// Shared setup for the lane 9 tests (gaps 6-9). Not a test file itself (no .test.js suffix).
import { cookieFrom, browserRequest } from './helpers.js';

export async function signup(app, { domain = 'acmeroofing.example', name = 'Acme Roofing', location = '1017874' } = {}) {
  const { q, one } = await import('../src/db.js');
  const res = await browserRequest(app, { method: 'POST', url: '/signup', payload: { email: 'l9@example.com', password: 'longenough123', name: 'L', workspace: 'L9 Co' } });
  const cookie = cookieFrom(res);
  await browserRequest(app, { method: 'POST', url: '/projects/new', headers: { cookie }, payload: { domain, name, location_code: location } });
  await q('DELETE FROM keywords');
  await q('DELETE FROM jobs');
  return { cookie, project: await one('SELECT * FROM projects'), workspace: await one('SELECT * FROM workspaces'), user: await one('SELECT * FROM users') };
}

export function fakeDfs(responder) {
  const calls = [];
  return {
    calls,
    call: async (endpoint, task, opts = {}) => {
      calls.push({ endpoint, task, opts });
      const r = await responder(endpoint, task);
      if (r instanceof Error) throw r;
      return { result: r.result ?? [], cost: r.cost ?? 0.003, cached: !!r.cached, fetchedAt: new Date(), task, raw: r.raw ?? { tasks: [{ id: r.taskId || 'task-1', result: r.result ?? [] }] }, noResults: !!r.noResults };
    },
    items: (res) => res?.result?.[0]?.items || [],
    isConfigured: () => true,
  };
}

export function ctx(s, input = {}, query = {}, dfs = fakeDfs(() => ({ result: [] })), user = { id: 1, role: 'owner' }) {
  return { req: { query, auth: { user: { ui_mode: 'advanced' } } }, user, workspace: s.workspace, plan: { key: 'internal' }, project: s.project, projects: [s.project], input: { domain: s.project.domain, keyword: '', url: '', competitors: [], location: s.project.location_code, device: 'desktop', date: '30d', prompt: '', tab: '', run: false, ...input }, dfs, log: { info() {}, error() {} } };
}

export const pj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
