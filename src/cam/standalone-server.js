/**
 * CompanyCam Pro — Zero-Dependency Standalone Local Smoke Server
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mountCompanyCamPro } from '../routes/companycam-pro-plugin.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

export function createStandaloneServer({ csrfToken = 'smoke_csrf_token_2026' } = {}) {
  const routes = [];
  const register = (method) => (routePath, handler) => routes.push({ method, path: routePath, handler });
  const miniApp = {
    get: register('GET'),
    post: register('POST'),
    put: register('PUT'),
    patch: register('PATCH'),
    delete: register('DELETE'),
  };

  const mounted = mountCompanyCamPro(miniApp, {
    enabled: true,
    requireCsrf: true,
    csrfToken,
  });

  const demoScope = { workspace_id: 1, project_id: 22, user_id: 1, user_name: 'Field Inspector' };
  mounted.store.upsertJob(demoScope, {
    id: 22,
    name: 'Bluegrass Test Services — Roof Audit',
    address: '100 Main St, Beattyville, KY 41311',
    lat: 37.5712,
    lng: -83.7088,
    brand_key: 'crr',
  });
  mounted.store.addPhoto(demoScope, {
    job_id: 22,
    filename: 'IMG_before_ridge_cap.jpg',
    caption: 'North ridge cap before repair',
    shot_key: 'ridge_cap',
    lat: 37.5712,
    lng: -83.7088,
  });

  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const pathname = parsed.pathname;

    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:;");
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (pathname === '/static/companycam-pro.css' || pathname === '/static/companycam-pro.js') {
      const file = path.join(ROOT, 'public', path.basename(pathname));
      if (fs.existsSync(file)) {
        res.statusCode = 200;
        res.setHeader('Content-Type', pathname.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8');
        res.end(fs.readFileSync(file, 'utf8'));
        return;
      }
    }

    const query = Object.fromEntries(parsed.searchParams.entries());
    let body = null;
    if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw) {
        try { body = JSON.parse(raw); } catch { body = {}; }
      }
    }

    for (const r of routes) {
      if (r.method !== req.method) continue;
      const rParts = r.path.split('/').filter(Boolean);
      const uParts = pathname.split('/').filter(Boolean);
      if (rParts.length !== uParts.length) continue;
      const params = {};
      let match = true;
      for (let i = 0; i < rParts.length; i++) {
        if (rParts[i].startsWith(':')) params[rParts[i].slice(1)] = decodeURIComponent(uParts[i]);
        else if (rParts[i] !== uParts[i]) { match = false; break; }
      }
      if (!match) continue;

      let statusCode = 200;
      const headers = {};
      const reply = {
        code(c) { statusCode = c; return this; },
        header(k, v) { headers[k] = v; return this; },
        view(tplPath, locals) {
          const rawEjs = fs.readFileSync(path.join(ROOT, 'views', tplPath), 'utf8');
          const html = rawEjs
            .replace(/<%=\s*typeof csrfToken !== 'undefined' \? csrfToken : ''\s*%>/g, locals.csrfToken || '')
            .replace(/<%=\s*typeof tool !== 'undefined' \? tool : 'FieldCam Pro'\s*%>/g, locals.tool || 'FieldCam Pro')
            .replace(/<%=\s*project && project\.brand_key \? project\.brand_key : 'default'\s*%>/g, locals.project?.brand_key || 'default')
            .replace(/<%=\s*project && project\.id \? project\.id : 22\s*%>/g, String(locals.project?.id || 22));
          res.statusCode = statusCode;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end(html);
          return this;
        },
        send(payload) {
          res.statusCode = statusCode;
          for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
          if (typeof payload === 'string') {
            if (!headers['content-type']) res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end(payload);
          } else {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.end(JSON.stringify(payload));
          }
          return this;
        },
      };
      await r.handler({ method: req.method, url: req.url, headers: req.headers, query, body, params, csrfToken }, reply);
      return;
    }

    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });

  return { server, mounted, csrfToken };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3955);
  const { server } = createStandaloneServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`FieldCam Pro standalone smoke server listening on http://127.0.0.1:${port}/cam`);
  });
}
