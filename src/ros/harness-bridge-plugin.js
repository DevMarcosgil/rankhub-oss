// Harness Portable Agent Bridge & BYO-AI Connection Screen (flag HARNESS_BRIEF):
//   Classic: GET/POST /harness/bridge?project=N
//   ROS:     GET/POST /ros/settings/agent-bridge?project=N
//   Tab:     renderBridgeTabCard(tab, ctx) inside /harness and /ros/harness
//
// Gives business owners one place to:
//   1. Connect Hermes Agent, OpenClaw, Claude Code, or Codex CLI via copy-paste MCP
//      configs (<YOUR_RANKHUB_API_KEY> placeholder, zero raw secrets in HTML)
//   2. Check live BYO-AI session readiness (Brief, Constitution, Policy Gateway,
//      Work-Log hash chain, Scoped Keys, SOPs, Routines)
//   3. Preview or import an OpenClaw / Hermes workspace bundle (SOUL.md, IDENTITY.md,
//      USER.md, MEMORY.md, HEARTBEAT.md, AGENTS.md, skills/*/SKILL.md) under RankHub
//      governance (Constitution & SOP changes queue as Tier-3 owner approvals)
//   4. Export the project's governed state back out as a portable agent bundle
import { harnessPage, ownerPageScope } from './harness-page.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { directOwner } from '../launch/feature-panel.js';
import { config } from '../config.js';
import {
  buildClientConnectionKit,
  verifyClientReadiness,
  previewAgentImport,
  applyAgentImport,
  exportAgentBundle,
} from '../harness/agent-bridge.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function bundleFromForm(body = {}) {
  let parsedJson = null;
  if (body.bundle_json && String(body.bundle_json).trim()) {
    try { parsedJson = JSON.parse(String(body.bundle_json)); } catch {
      throw Object.assign(new Error('Invalid JSON in bundle payload.'), { code: 'invalid_json', statusCode: 400 });
    }
  }
  if (parsedJson && typeof parsedJson === 'object') return parsedJson;
  return {
    soul_md: body.soul_md || '',
    identity_md: body.identity_md || '',
    user_md: body.user_md || '',
    memory_md: body.memory_md || '',
    heartbeat_md: body.heartbeat_md || '',
    agents_md: body.agents_md || '',
    hermes_config: body.hermes_config || '',
    skill_slug: body.skill_slug || '',
    skill_content: body.skill_content || '',
  };
}

export function renderBridgeTabCard(tab, ctx) {
  if (!config.harness?.brief || !ctx?.bridgeHref) return '';
  const href = `${esc(ctx.bridgeHref)}?project=${esc(ctx.projectId)}`;
  return `<section class="ht-card"><h2>Portable Agent Bridge &amp; BYO-AI Connection</h2>
<p>Bring your own <strong>Hermes Agent</strong>, <strong>OpenClaw</strong>, <strong>Claude Code</strong>, or <strong>Codex</strong> client under RankHub business governance — or import/export portable <code>SOUL.md</code>, <code>USER.md</code>, <code>MEMORY.md</code>, <code>HEARTBEAT.md</code>, and <code>SKILL.md</code> bundles. Durable constitution and SOP changes always queue for your approval.</p>
<p><a href="${href}">Open Portable Agent Bridge &amp; MCP Connection Kit →</a></p>
</section>`;
}

export function renderBridgePage({
  shell = 'classic',
  projectId,
  basePath,
  tabHref,
  keysHref,
  kit,
  readiness,
  preview = null,
  exported = null,
  error = null,
  notice = null,
}) {
  const actionUrl = `${esc(basePath)}?project=${esc(projectId)}`;
  const c = readiness?.checks || {};
  const pill = (ok, label) => `<span style="display:inline-block;padding:3px 10px;border-radius:999px;font-size:12px;font-weight:600;margin:2px 4px 2px 0;background:${ok ? '#dcfce7' : '#fef3c7'};color:${ok ? '#166534' : '#92400e'}">${ok ? '✓' : '•'} ${esc(label)}</span>`;

  const previewHtml = preview ? `<section style="border:1px solid #d6d3cd;border-radius:10px;padding:14px;margin:14px 0;background:#fafaf9">
    <h2>Dry-run import preview (${preview.scan?.ok ? 'passed security scan' : 'quarantined'})</h2>
    ${!preview.scan?.ok ? `<p role="alert" style="color:#b91c1c;font-weight:600">Violations: ${preview.scan.violations.map(esc).join(' · ')}</p>` : ''}
    <ul>
      <li>Files detected: ${preview.files_detected.length ? preview.files_detected.map(esc).join(', ') : 'none'}</li>
      <li>Constitution proposal: ${preview.constitution_proposal.has_changes ? `queues Tier-3 approval (${preview.constitution_proposal.standing_rules.length} rule(s))` : 'no changes'}</li>
      <li>SOP proposals from SKILL.md: ${preview.sops.length} (${preview.sops.map((s) => esc(s.slug)).join(', ') || 'none'})</li>
      <li>Working memory note: ${preview.working_memory ? esc(preview.working_memory.title) : 'none'}</li>
      <li>Seat preference note: ${preview.seat_note ? esc(preview.seat_note.slice(0, 120)) : 'none'}</li>
      <li>Matched standing routines: ${preview.routines.length ? preview.routines.map((r) => `${esc(r.key)} (${r.ready ? 'ready' : 'needs setup'})`).join(', ') : 'none'}</li>
      ${preview.dropped_boot_hacks.length ? `<li>Superseded AGENTS.md boot instructions: ${preview.dropped_boot_hacks.length} (handled automatically by <code>harness_brief</code>)</li>` : ''}
    </ul>
  </section>` : '';

  const exportHtml = exported ? `<section style="border:1px solid #d6d3cd;border-radius:10px;padding:14px;margin:14px 0;background:#fafaf9">
    <h2>Exported Portable Agent Bundle (<code>${esc(exported.format)}</code>)</h2>
    <p>Credential-scanned and customer-record-free. Copy individual files or the full JSON bundle below.</p>
    <pre style="max-height:320px;overflow:auto;padding:10px;background:#1c1917;color:#f5f5f4;border-radius:8px;font-size:12px">${esc(JSON.stringify(exported, null, 2))}</pre>
  </section>` : '';

  return `<div class="harness-bridge" style="max-width:980px;margin:0 auto;padding:8px 4px 40px">
  <h1>Portable Agent Bridge &amp; BYO-AI Connection Kit</h1>
  <p>Connect <strong>Hermes Agent</strong>, <strong>OpenClaw</strong>, <strong>Claude Code</strong>, or <strong>Codex</strong> to <strong>${esc(kit.project.name)}</strong>, or migrate portable agent files into RankHub's governed Harness. <a href="${esc(tabHref)}">Back to Harness</a> · <a href="${esc(keysHref)}">Manage scoped API keys</a></p>
  ${error ? `<p role="alert" style="color:#b91c1c;font-weight:600">${esc(error)}</p>` : ''}
  ${notice ? `<p style="color:#15803d;font-weight:600">${esc(notice)}</p>` : ''}

  <section style="border:1px solid #e7e5e4;border-radius:12px;padding:16px;margin:14px 0;background:#fff">
    <h2>Session Readiness Certification</h2>
    <div>
      ${pill(c.brief, 'Brief ready')}
      ${pill(c.constitution, `Constitution (${c.constitution_source || 'seed'})`)}
      ${pill(c.policy_gateway, 'Tiered policy gateway')}
      ${pill(c.worklog_chain_valid, 'Hash-chained work log')}
      ${pill(c.scoped_keys_count > 0, `${c.scoped_keys_count || 0} active API key(s)`)}
      ${pill(c.sops_count > 0, `${c.sops_count || 0} published SOP(s)`)}
      ${pill(c.routines_ready_count > 0, `${c.routines_ready_count || 0}/${c.routines_total_count || 0} routines ready`)}
    </div>
    <p style="font-size:13px;opacity:.8;margin-top:8px">Recommended scoped key grants: <code>${esc(kit.recommended_key_scopes.join(', '))}</code></p>
  </section>

  <section style="border:1px solid #e7e5e4;border-radius:12px;padding:16px;margin:14px 0;background:#fff">
    <h2>BYO-AI Client Connection Snippets</h2>
    <p>Replace <code>&lt;YOUR_RANKHUB_API_KEY&gt;</code> with a scoped key minted on the Harness Tab. Raw keys are never printed after creation.</p>
    <h3>Hermes Agent (<code>~/.hermes/config.yaml</code>)</h3>
    <pre style="padding:10px;background:#1c1917;color:#f5f5f4;border-radius:8px;overflow:auto;font-size:12px">${esc(kit.clients.hermes.http_yaml)}</pre>
    <h3>OpenClaw (<code>openclaw.json</code>)</h3>
    <pre style="padding:10px;background:#1c1917;color:#f5f5f4;border-radius:8px;overflow:auto;font-size:12px">${esc(kit.clients.openclaw.mcp_json)}</pre>
    <h3>Claude Code &amp; Codex CLI</h3>
    <pre style="padding:10px;background:#1c1917;color:#f5f5f4;border-radius:8px;overflow:auto;font-size:12px">${esc(kit.clients.claude_code.cli_http + '\n\n' + kit.clients.codex.config_toml)}</pre>
  </section>

  ${previewHtml}
  ${exportHtml}

  <section style="border:1px solid #e7e5e4;border-radius:12px;padding:16px;margin:14px 0;background:#fff">
    <h2>Import OpenClaw / Hermes Workspace Bundle</h2>
    <p>Every file passes credential and dangerous-shell scanning first. <code>SOUL.md</code> and <code>SKILL.md</code> never overwrite live rules directly — they queue as Tier-3 approvals for your sign-off.</p>
    <form method="post" action="${actionUrl}" style="display:grid;gap:10px">
      <label>IDENTITY.md (optional agent name &amp; role)
        <textarea name="identity_md" rows="2" style="width:100%" placeholder="Name: Roofing Estimator&#10;Role: Residential Estimator"></textarea>
      </label>
      <label>SOUL.md (voice &amp; standing rules → queues Tier-3 constitution proposal)
        <textarea name="soul_md" rows="4" style="width:100%" placeholder="# Voice&#10;Plainspoken contractor voice.&#10;## Rules&#10;- Never invent a measurement."></textarea>
      </label>
      <label>USER.md (operator preferences → saves to your Seat Profile note)
        <textarea name="user_md" rows="2" style="width:100%" placeholder="Keep updates under 150 words; blockers first."></textarea>
      </label>
      <label>MEMORY.md (episodic context → snapshot-versioned Working Memory note)
        <textarea name="memory_md" rows="3" style="width:100%" placeholder="Current storm batch notes..."></textarea>
      </label>
      <label>HEARTBEAT.md (maps to RankHub Standing Routines &amp; preflight checks)
        <textarea name="heartbeat_md" rows="2" style="width:100%" placeholder="- Every morning check unquoted jobs and overdue invoices"></textarea>
      </label>
      <div style="display:grid;grid-template-columns:1fr 2fr;gap:10px">
        <label>Skill slug (optional)
          <input type="text" name="skill_slug" style="width:100%" placeholder="roof-inspection">
        </label>
        <label>SKILL.md content (queues Tier-3 SOP proposal)
          <textarea name="skill_content" rows="3" style="width:100%" placeholder="---&#10;name: Roof Inspection&#10;description: Hail check&#10;---&#10;Check ridge and valleys."></textarea>
        </label>
      </div>
      <label>Or paste a full JSON bundle (<code>{ "files": [{ "path": "SOUL.md", "content": "..." }] }</code>)
        <textarea name="bundle_json" rows="2" style="width:100%"></textarea>
      </label>
      <div style="display:flex;gap:10px;flex-wrap:wrap">
        <button type="submit" name="bridge_action" value="preview">Dry-run security scan &amp; preview</button>
        <button type="submit" name="bridge_action" value="apply">Import under RankHub governance</button>
      </div>
    </form>
  </section>

  <section style="border:1px solid #e7e5e4;border-radius:12px;padding:16px;margin:14px 0;background:#fff">
    <h2>Export Governed State as Portable Bundle</h2>
    <p>Exports live Constitution, Seat preferences, Working Memory, Standing Routines, and published SOPs as <code>SOUL.md</code>, <code>USER.md</code>, <code>MEMORY.md</code>, <code>HEARTBEAT.md</code>, and <code>skills/*/SKILL.md</code> — scrubbed of secrets and customer records.</p>
    <form method="post" action="${actionUrl}">
      <button type="submit" name="bridge_action" value="export">Generate portable export bundle</button>
    </form>
  </section>
</div>`;
}

async function loadBridgeModel({ workspaceId, projectId, auth, req }) {
  const host = req.headers?.host ? `${req.protocol || 'https'}://${req.headers.host}` : (config.publicUrl || 'https://ops.example.com');
  const readiness = await verifyClientReadiness(workspaceId, projectId, { auth });
  const kit = buildClientConnectionKit({
    baseUrl: host,
    projectId,
    projectName: readiness.project.name,
  });
  return { kit, readiness };
}

export function registerHarnessBridgeClassicRoutes(app) {
  app.get('/harness/bridge', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness?.brief);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    reply.header('Cache-Control', 'private, no-store');
    const { kit, readiness } = await loadBridgeModel({ workspaceId: scope.workspaceId, projectId: scope.projectId, auth: scope.auth, req });
    const exported = req.query?.export === '1' ? await exportAgentBundle(scope.workspaceId, scope.projectId, { userId: scope.userId }) : null;
    const html = renderBridgePage({
      shell: 'classic',
      projectId: scope.projectId,
      basePath: '/harness/bridge',
      tabHref: `/harness?project=${scope.projectId}`,
      keysHref: `/harness?project=${scope.projectId}`,
      kit,
      readiness,
      exported,
      error: req.query?.error || null,
      notice: req.query?.imported ? 'Portable bundle imported. Queued proposals await your approval on the Harness Tab.' : null,
    });
    return reply.type('text/html').send(harnessPage(scope.projectId, 'Portable Agent Bridge', html));
  });

  app.post('/harness/bridge', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness?.brief);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const base = `/harness/bridge?project=${scope.projectId}`;
    const action = String(req.body?.bridge_action || req.body?.action || 'apply');
    try {
      if (action === 'export') {
        return reply.redirect(`${base}&export=1`, 303);
      }
      const bundle = bundleFromForm(req.body || {});
      if (action === 'preview') {
        const preview = await previewAgentImport(scope.workspaceId, scope.projectId, bundle);
        const { kit, readiness } = await loadBridgeModel({ workspaceId: scope.workspaceId, projectId: scope.projectId, auth: scope.auth, req });
        const html = renderBridgePage({
          shell: 'classic',
          projectId: scope.projectId,
          basePath: '/harness/bridge',
          tabHref: `/harness?project=${scope.projectId}`,
          keysHref: `/harness?project=${scope.projectId}`,
          kit,
          readiness,
          preview,
        });
        return reply.type('text/html').send(harnessPage(scope.projectId, 'Portable Agent Bridge', html));
      }
      if (action === 'apply') {
        await applyAgentImport(scope.workspaceId, scope.projectId, bundle, { userId: scope.userId, auth: scope.auth });
        return reply.redirect(`${base}&imported=1`, 303);
      }
      return reply.code(400).send({ error: 'unknown_action' });
    } catch (e) {
      return reply.redirect(`${base}&error=${encodeURIComponent(e.message)}`, 303);
    }
  });
}

export function registerHarnessBridgeRosRoutes(app, store) {
  async function owner(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!config.harness?.brief) return reply.code(404).send({ error: 'not_found' });
    if (!directOwner(req.auth)) return reply.code(403).send({ error: 'owner_only' });
    if (req.query?.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }
  const base = (req) => `/ros/settings/agent-bridge?project=${req.packScope.projectId}`;

  async function renderRos(req, reply, extra = {}) {
    const { workspaceId, projectId, userId } = req.packScope;
    const { kit, readiness } = await loadBridgeModel({ workspaceId, projectId, auth: req.auth, req });
    const exported = extra.exported ?? (req.query?.export === '1' ? await exportAgentBundle(workspaceId, projectId, { userId }) : null);
    const settings = await store.getSettingsData({ projectId });
    const shell = buildRosNativeShellLocals(req, settings, {
      projectId,
      classicHref: `/harness/bridge?project=${projectId}`,
      backHref: `/ros/harness?project=${projectId}`,
      backLabel: 'Harness',
    });
    const bridgeHtml = renderBridgePage({
      shell: 'ros',
      projectId,
      basePath: '/ros/settings/agent-bridge',
      tabHref: `/ros/harness?project=${projectId}`,
      keysHref: `/ros/settings/api-mcp?project=${projectId}`,
      kit,
      readiness,
      preview: extra.preview || null,
      exported,
      error: extra.error ?? req.query?.error ?? null,
      notice: extra.notice ?? (req.query?.imported ? 'Portable bundle imported. Queued proposals await your approval on the Harness Tab.' : null),
    });
    return reply.view('ros/page-harness-bridge.ejs', { ...shell, projectId, bridgeHtml });
  }

  app.get('/ros/settings/agent-bridge', { preHandler: owner }, (req, reply) => renderRos(req, reply));

  app.post('/ros/settings/agent-bridge', { preHandler: owner }, async (req, reply) => {
    const { workspaceId, projectId, userId } = req.packScope;
    const action = String(req.body?.bridge_action || req.body?.action || 'apply');
    try {
      if (action === 'export') {
        return reply.redirect(`${base(req)}&export=1`, 303);
      }
      const bundle = bundleFromForm(req.body || {});
      if (action === 'preview') {
        const preview = await previewAgentImport(workspaceId, projectId, bundle);
        return renderRos(req, reply, { preview });
      }
      if (action === 'apply') {
        await applyAgentImport(workspaceId, projectId, bundle, { userId, auth: req.auth });
        return reply.redirect(`${base(req)}&imported=1`, 303);
      }
      return reply.code(400).send({ error: 'unknown_action' });
    } catch (e) {
      return reply.redirect(`${base(req)}&error=${encodeURIComponent(e.message)}`, 303);
    }
  });
}
