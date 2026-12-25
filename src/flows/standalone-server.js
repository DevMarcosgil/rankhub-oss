// Standalone Runnable HTTP Server for RankHub Flows (Zero-Dependency Node 22 ESM)
// Allows immediate local booting & live HTTP end-to-end verification of all 39 routes,
// strict-CSP 6-tab HTML shell, /static/* assets, CSRF protection, and webhook endpoints.

import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { mountRankHubFlows } from '../routes/flows-plugin.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function compileRoutePattern(routePath) {
  const paramNames = [];
  const regexStr = '^' + routePath.replace(/:([A-Za-z0-9_]+)/g, (_, name) => {
    paramNames.push(name);
    return '([^/]+)';
  }) + '$';
  return { regex: new RegExp(regexStr), paramNames };
}

function renderFlowsHtml({ locals, csrfToken }) {
  const wfList = (locals.workflows || [])
    .map(
      (wf) =>
        `<li><button type="button" class="rh-flows-list-btn js-select-flow" data-flow-id="${escapeHtml(wf.id)}"><span class="rh-flows-item-title">${escapeHtml(wf.name)}</span><span class="rh-flows-pill rh-flows-pill-${escapeHtml(wf.status)}">${escapeHtml(wf.status)}</span></button></li>`
    )
    .join('');

  const tplList = (locals.templates || [])
    .map(
      (tpl) =>
        `<button type="button" class="rh-flows-template-btn js-clone-template" data-template-key="${escapeHtml(tpl.template_key)}"><strong>${escapeHtml(tpl.name)}</strong><span>${escapeHtml(tpl.description)}</span></button>`
    )
    .join('');

  const nodeOpts = (locals.nodeCatalog || [])
    .map((nc) => `<option value="${escapeHtml(nc.type)}">[${escapeHtml(nc.category)}] ${escapeHtml(nc.label)} (${escapeHtml(nc.type)})</option>`)
    .join('');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="csrf-token" content="${escapeHtml(csrfToken)}">
  <title>RankHub Flows</title>
  <link rel="stylesheet" href="/static/rankhub-flows.css">
</head>
<body>
  <main class="rh-flows-shell" data-brand-key="${escapeHtml(locals.project?.brand_key || 'default')}" data-external-live="${locals.externalLiveEnabled ? '1' : '0'}">
    <header class="rh-flows-header">
      <div class="rh-flows-header-row">
        <a class="rh-flows-btn rh-flows-btn-ghost" href="/library/app/all-tools">← All Tools</a>
        <div class="rh-flows-title-wrap">
          <h1 class="rh-flows-h1">Flows</h1>
          <p class="rh-flows-subtitle">${escapeHtml(locals.project?.name || 'Active Business')} · Visual Automation (n8n 3.x Compatible)</p>
        </div>
        <div class="rh-flows-header-actions">
          <button type="button" class="rh-flows-btn rh-flows-btn-secondary" id="btn-export-bundle">Export .n8np</button>
          <button type="button" class="rh-flows-btn rh-flows-btn-secondary" id="btn-open-import">Import n8n JSON</button>
          <button type="button" class="rh-flows-btn rh-flows-btn-primary" id="btn-new-flow">+ New Flow</button>
        </div>
      </div>
      <div class="rh-flows-status-banner" role="status">
        <span class="rh-flows-badge">Ship Dark</span>
        <span>Outbound email, SMS, HTTP, and live AI steps stay in draft / dry-run mode until approved.</span>
      </div>
      <form class="rh-flows-card rh-flows-toolbar" id="flows-assistant-form" aria-label="Flow Assistant Command Bar">
        <label class="rh-flows-item-meta" for="flows-assistant-input"><strong>Assistant</strong></label>
        <input type="text" id="flows-assistant-input" class="rh-flows-input" placeholder="Describe an automation..." autocomplete="off">
        <button type="submit" class="rh-flows-btn rh-flows-btn-secondary" id="btn-run-assistant">Draft Flow</button>
        <button type="button" class="rh-flows-btn rh-flows-btn-primary" id="btn-save-assistant-draft" hidden>Save Draft</button>
      </form>
    </header>
    <section class="rh-flows-workspace">
      <aside class="rh-flows-sidebar">
        <div class="rh-flows-card"><h2 class="rh-flows-h2">Your Flows</h2><ul class="rh-flows-list" id="flows-list">${wfList || '<li class="rh-flows-empty">No flows yet.</li>'}</ul></div>
        <div class="rh-flows-card"><h2 class="rh-flows-h2">Starter Blueprints</h2><div class="rh-flows-templates" id="flows-templates">${tplList}</div></div>
      </aside>
      <section class="rh-flows-editor-pane">
        <nav class="rh-flows-tabs" role="tablist" aria-label="Workspace Sections">
          <button type="button" class="rh-flows-tab is-active js-tab-btn" role="tab" data-tab="canvas">Canvas</button>
          <button type="button" class="rh-flows-tab js-tab-btn" role="tab" data-tab="executions">Executions</button>
          <button type="button" class="rh-flows-tab js-tab-btn" role="tab" data-tab="evaluations">Evaluations</button>
          <button type="button" class="rh-flows-tab js-tab-btn" role="tab" data-tab="schedules">Schedules</button>
          <button type="button" class="rh-flows-tab js-tab-btn" role="tab" data-tab="agents">Agents</button>
          <button type="button" class="rh-flows-tab js-tab-btn" role="tab" data-tab="credentials">Credentials</button>
        <button type="button" class="rh-flows-tab js-tab-btn" role="tab" data-tab="tables">Data Tables</button>
        <button type="button" class="rh-flows-tab js-tab-btn" role="tab" data-tab="variables">Variables</button>
        <button type="button" class="rh-flows-tab js-tab-btn" role="tab" data-tab="insights">Insights</button>
        </nav>

        <div class="rh-flows-tab-panel" data-tab-panel="canvas">
          <div class="rh-flows-card rh-flows-toolbar">
            <div class="rh-flows-toolbar-left"><strong id="active-flow-name">Select a flow</strong><span id="active-flow-status" class="rh-flows-pill">draft</span></div>
            <div class="rh-flows-toolbar-right">
              <button type="button" class="rh-flows-btn rh-flows-btn-secondary" id="btn-add-step" disabled>+ Add Step</button>
              <button type="button" class="rh-flows-btn rh-flows-btn-secondary" id="btn-save-flow" disabled>Save Flow</button>
              <button type="button" class="rh-flows-btn rh-flows-btn-ghost" id="btn-versions" disabled>Versions</button>
              <button type="button" class="rh-flows-btn rh-flows-btn-secondary" id="btn-publish-flow" disabled>Publish</button>
              <button type="button" class="rh-flows-btn rh-flows-btn-secondary" id="btn-export-n8n" disabled>Export n8n</button>
              <button type="button" class="rh-flows-btn rh-flows-btn-primary" id="btn-test-run" disabled>Test Run</button>
            </div>
          </div>
          <div class="rh-flows-canvas-wrap" id="flows-canvas-wrap"><svg class="rh-flows-wires" id="flows-wires" aria-hidden="true"></svg><div class="rh-flows-nodes" id="flows-nodes"></div></div>
          <section class="rh-flows-card rh-flows-inspector" id="flows-node-inspector" hidden aria-label="Step Inspector">
            <div class="rh-flows-toolbar"><h2 class="rh-flows-h2" id="inspector-heading">Step Inspector</h2><button type="button" class="rh-flows-btn rh-flows-btn-ghost" id="btn-delete-node">Remove Step</button></div>
            <div class="rh-flows-inspector-grid">
              <input type="text" id="inspector-node-name" class="rh-flows-input">
              <select id="inspector-node-next" class="rh-flows-input"></select>
              <label class="rh-flows-check-row"><input type="checkbox" id="inspector-node-disabled"><span>Disable step</span></label>
              <textarea id="inspector-node-params" class="rh-flows-textarea" rows="6"></textarea>
              <button type="button" class="rh-flows-btn rh-flows-btn-primary" id="btn-apply-node">Apply Step Changes</button>
            </div>
          </section>
        </div>

        <div class="rh-flows-tab-panel" data-tab-panel="executions" hidden>
          <div class="rh-flows-card">
            <div class="rh-flows-toolbar"><h2 class="rh-flows-h2">Execution History</h2><div class="rh-flows-toolbar-right"><label class="rh-flows-check-row"><input type="checkbox" id="chk-auto-refresh"><span>Auto-Refresh (10s)</span></label><button type="button" class="rh-flows-btn rh-flows-btn-secondary" id="btn-refresh-execs">Refresh</button></div></div>
            <div id="flows-executions-list" class="rh-flows-list"><p class="rh-flows-empty">Select a flow to view execution runs.</p></div>
          </div>
        </div>

        <div class="rh-flows-tab-panel" data-tab-panel="evaluations" hidden>
          <div class="rh-flows-card">
            <h2 class="rh-flows-h2">Workflow Evaluations (Dataset Runner)</h2>
            <textarea id="eval-dataset-input" class="rh-flows-textarea" rows="6">[{"id":"case_1","input":{"sample":true},"expected_status":"succeeded"}]</textarea>
            <div class="rh-flows-dialog-actions"><button type="button" class="rh-flows-btn rh-flows-btn-primary" id="btn-run-eval">Run Evaluation</button></div>
          </div>
        </div>

        <div class="rh-flows-tab-panel" data-tab-panel="schedules" hidden>
          <div class="rh-flows-card">
            <h2 class="rh-flows-h2">Durable Cron Schedule</h2>
            <form class="rh-flows-toolbar" id="flows-schedule-form">
              <select id="schedule-cron-input" class="rh-flows-input"><option value="@hourly">@hourly</option><option value="@daily" selected>@daily</option><option value="@weekly">@weekly</option><option value="*/15 * * * *">*/15 * * * *</option></select>
              <button type="submit" class="rh-flows-btn rh-flows-btn-primary">Save Schedule</button>
              <button type="button" class="rh-flows-btn rh-flows-btn-secondary" id="btn-tick-schedules">Tick Due Now</button>
            </form>
          </div>
        </div>

        <div class="rh-flows-tab-panel" data-tab-panel="agents" hidden>
          <div class="rh-flows-card">
            <h2 class="rh-flows-h2">Reusable AI Agents</h2>
            <form class="rh-flows-inspector-grid" id="flows-agent-form">
              <input type="text" id="agent-name-input" class="rh-flows-input" placeholder="Agent name">
              <textarea id="agent-prompt-input" class="rh-flows-textarea" rows="3" placeholder="System prompt..."></textarea>
              <div class="rh-flows-dialog-actions"><button type="submit" class="rh-flows-btn rh-flows-btn-primary">+ Create Agent</button></div>
            </form>
            <ul class="rh-flows-list" id="flows-agents-list"></ul>
          </div>
        </div>

        <div class="rh-flows-tab-panel" data-tab-panel="credentials" hidden>
          <div class="rh-flows-card">
            <h2 class="rh-flows-h2">Sealed Credentials Vault (AES-256-GCM)</h2>
            <form class="rh-flows-inspector-grid" id="flows-cred-form">
              <input type="text" id="cred-name-input" class="rh-flows-input" placeholder="Credential name">
              <input type="password" id="cred-secret-input" class="rh-flows-input" placeholder="API Key or Token">
              <div class="rh-flows-dialog-actions"><button type="submit" class="rh-flows-btn rh-flows-btn-primary">Seal Credential</button></div>
            </form>
            <ul class="rh-flows-list" id="flows-creds-list"></ul>
          </div>
        </div>

        
      <div class="rh-flows-tab-panel" data-tab-panel="tables" hidden>
        <div class="rh-flows-card">
          <h2 class="rh-flows-h2">Data Tables (Scoped Storage)</h2>
          <form class="rh-flows-toolbar" id="flows-table-form">
            <input type="text" id="table-key-input" class="rh-flows-input" placeholder="Table key (e.g. service_zones)">
            <button type="submit" class="rh-flows-btn rh-flows-btn-primary">+ Create Table</button>
            <button type="button" class="rh-flows-btn rh-flows-btn-secondary" id="btn-refresh-tables">Refresh</button>
          </form>
          <ul class="rh-flows-list" id="flows-tables-list"></ul>
        </div>
      </div>

      <div class="rh-flows-tab-panel" data-tab-panel="variables" hidden>
        <div class="rh-flows-card">
          <h2 class="rh-flows-h2">Project Variables ($vars)</h2>
          <form class="rh-flows-toolbar" id="flows-var-form">
            <input type="text" id="var-key-input" class="rh-flows-input" placeholder="Key (e.g. sla_hours)">
            <input type="text" id="var-val-input" class="rh-flows-input" placeholder="Value (e.g. 4)">
            <button type="submit" class="rh-flows-btn rh-flows-btn-primary">Save Variable</button>
          </form>
          <ul class="rh-flows-list" id="flows-vars-list"></ul>
        </div>
      </div>

      <div class="rh-flows-tab-panel" data-tab-panel="insights" hidden>
        <div class="rh-flows-card">
          <div class="rh-flows-toolbar">
            <h2 class="rh-flows-h2">Execution Insights</h2>
            <button type="button" class="rh-flows-btn rh-flows-btn-secondary" id="btn-refresh-insights">Refresh Metrics</button>
          </div>
          <pre class="rh-flows-json" id="flows-insights-output">Click Refresh Metrics to load workspace insights.</pre>
        </div>
      </div>

      <div class="rh-flows-card rh-flows-trace" id="flows-trace-panel" hidden><h2 class="rh-flows-h2">Output &amp; Inspector</h2><pre class="rh-flows-json" id="flows-trace-output"></pre></div>
      </section>
    </section>
    <dialog class="rh-flows-dialog" id="add-step-dialog"><form method="dialog" class="rh-flows-dialog-body" id="add-step-form"><select id="add-step-type" class="rh-flows-input">${nodeOpts}</select><input id="add-step-name" class="rh-flows-input"><button type="submit" class="rh-flows-btn rh-flows-btn-primary">Add Step</button></form></dialog>
    <dialog class="rh-flows-dialog" id="import-n8n-dialog"><form method="dialog" class="rh-flows-dialog-body" id="import-n8n-form"><textarea id="import-n8n-textarea" class="rh-flows-textarea"></textarea><button type="submit" class="rh-flows-btn rh-flows-btn-primary">Import</button></form></dialog>
  </main>
  <script src="/static/rankhub-flows.js" defer></script>
</body>
</html>`;
}

export function createStandaloneFlowsServer({
  scope = { workspaceId: 1, projectId: 22, userId: 101, projectName: 'Bluegrass Test Services LLC', brandKey: 'default' },
  csrfToken = crypto.randomBytes(16).toString('hex'),
  env = { ...process.env, RANKHUB_FLOWS: '1' },
} = {}) {
  const routes = [];
  const register = (method, routePath, handler) => {
    const compiled = compileRoutePattern(routePath);
    routes.push({ method, path: routePath, ...compiled, handler });
  };

  const app = {
    get: (p, h) => register('GET', p, h),
    post: (p, h) => register('POST', p, h),
    patch: (p, h) => register('PATCH', p, h),
    delete: (p, h) => register('DELETE', p, h),
  };

  const mounted = mountRankHubFlows(app, {
    getScope: () => scope,
    inMemory: true,
    env,
    enabled: true,
  });

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    const method = String(req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/static/rankhub-flows.css') {
      const css = await fs.readFile(path.join(ROOT, 'public/rankhub-flows.css'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      return res.end(css);
    }
    if (method === 'GET' && pathname === '/static/rankhub-flows.js') {
      const js = await fs.readFile(path.join(ROOT, 'public/rankhub-flows.js'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      return res.end(js);
    }

    if (pathname.startsWith('/api/flows') && !['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      const headerToken = req.headers['x-csrf-token'];
      if (headerToken !== csrfToken) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'csrf_invalid' }));
      }
    }

    const candidates = routes.filter((r) => r.method === method && r.regex.test(pathname));
    candidates.sort((a, b) => a.paramNames.length - b.paramNames.length);
    const matched = candidates[0] || null;
    if (!matched) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'not_found' }));
    }

    const m = pathname.match(matched.regex);
    const params = {};
    matched.paramNames.forEach((name, idx) => {
      params[name] = decodeURIComponent(m[idx + 1]);
    });

    const query = Object.fromEntries(urlObj.searchParams.entries());
    let body = {};
    if (!['GET', 'HEAD'].includes(method)) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim()) {
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (ct.includes('application/x-www-form-urlencoded')) {
          body = Object.fromEntries(new URLSearchParams(raw).entries());
        } else {
          try {
            body = JSON.parse(raw);
          } catch {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: 'invalid_json_body' }));
          }
        }
      }
    }

    let statusCode = 200;
    let contentType = 'application/json; charset=utf-8';
    const reply = {
      code(c) {
        statusCode = c;
        return reply;
      },
      type(ct) {
        contentType = ct;
        return reply;
      },
      send(payload) {
        res.writeHead(statusCode, {
          'Content-Type': contentType,
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self';",
        });
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
        return reply;
      },
      view(_tpl, locals) {
        const html = renderFlowsHtml({ locals, csrfToken });
        res.writeHead(statusCode, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self';",
        });
        res.end(html);
        return reply;
      },
    };

    try {
      await matched.handler({ method, url: req.url, headers: req.headers, params, query, body, packScope: scope }, reply);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message || 'internal_error' }));
    }
  });

  return { server, csrfToken, mounted };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT || 3940);
  const { server, csrfToken, mounted } = createStandaloneFlowsServer();
  server.listen(port, '127.0.0.1', () => {
    console.log(`RankHub Flows standalone server listening on http://127.0.0.1:${port}/flows (${mounted.routeCount} routes, CSRF=${csrfToken.slice(0, 8)}...)`);
  });
}
