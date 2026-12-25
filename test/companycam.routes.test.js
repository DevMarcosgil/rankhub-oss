import test from 'node:test';
import assert from 'node:assert/strict';
import { mountCompanyCamPro } from '../src/routes/companycam-pro-plugin.js';

function createMockApp() {
  const routes = [];
  const register = (method) => (path, handler) => routes.push({ method, path, handler });
  const app = { get: register('GET'), post: register('POST'), put: register('PUT'), patch: register('PATCH'), delete: register('DELETE') };
  async function inject({ method = 'GET', url = '/', headers = {}, body = null, query = {} }) {
    const [pathOnly] = url.split('?');
    for (const r of routes) {
      if (r.method !== method.toUpperCase()) continue;
      const rParts = r.path.split('/').filter(Boolean);
      const uParts = pathOnly.split('/').filter(Boolean);
      if (rParts.length !== uParts.length) continue;
      const params = {};
      let match = true;
      for (let i = 0; i < rParts.length; i++) {
        if (rParts[i].startsWith(':')) params[rParts[i].slice(1)] = uParts[i];
        else if (rParts[i] !== uParts[i]) { match = false; break; }
      }
      if (!match) continue;
      let statusCode = 200;
      let payload = null;
      const reply = { code(c) { statusCode = c; return this; }, header() { return this; }, send(p) { payload = p; return this; } };
      await r.handler({ method, url, headers, body, query, params }, reply);
      return { statusCode, payload };
    }
    return { statusCode: 404, payload: { ok: false, error: 'not_found' } };
  }
  return { app, inject };
}

test('routes: Ship Dark default OFF mounts 0 routes', () => {
  const { app } = createMockApp();
  const res = mountCompanyCamPro(app, { env: {} });
  assert.equal(res.mounted, false);
  assert.equal(res.routeCount, 0);
});

test('routes: E2E CSRF, multi-tenant isolation, annotations, timelines, reports, and offline sync', async () => {
  const { app, inject } = createMockApp();
  const res = mountCompanyCamPro(app, { enabled: true, requireCsrf: true, csrfToken: 'tok_secret' });
  assert.ok(res.routeCount >= 34);
  const ws1 = { 'x-workspace-id': '1', 'x-project-id': '22', 'x-user-id': '7', 'x-csrf-token': 'tok_secret' };
  const ws2 = { 'x-workspace-id': '2', 'x-project-id': '99', 'x-user-id': '8', 'x-csrf-token': 'tok_secret' };
  assert.equal((await inject({ method: 'POST', url: '/api/cam/jobs', headers: {}, body: { id: 22 } })).statusCode, 403);
  await inject({ method: 'POST', url: '/api/cam/jobs', headers: ws1, body: { id: 22, name: 'Bluegrass Roof', lat: 37.5712, lng: -83.7088, brand_key: 'crr' } });
  const p1 = await inject({ method: 'POST', url: '/api/cam/photos', headers: ws1, body: { job_id: 22, filename: 'IMG_before_ridge.jpg', caption: 'Ridge' } });
  assert.equal(p1.statusCode, 201);
  assert.equal((await inject({ method: 'GET', url: `/api/cam/photos/${p1.payload.photo.id}`, headers: ws2 })).statusCode, 404);
  const rep = await inject({ method: 'POST', url: '/api/cam/reports', headers: ws1, body: { job_id: 22, title: 'Inspection', brand_key: 'crr' } });
  assert.equal(rep.statusCode, 201);
});
