// Settings > API & MCP (ROS): /ros/settings/api-mcp — the ROS twin of Classic
// /settings/api-keys (parity rule: same panels, same key store in src/api/keys.js).
// Keys are workspace-level; the project in the URL is shell context only. The MASTER key
// (migration 840) is created here under the same rule as Classic: an owner session only.
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { directOwner } from '../launch/feature-panel.js';
import { keyToolkitOptions, createKey, createMasterKey, listKeys, ownedWorkspaces, parseSpendLimit, revokeKey, keysEnabled, composeKeyScopes, presetScopes, keyTemplate, updateKeyHarness } from '../api/keys.js';
import { can, SCOPES } from '../security.js';
import { config } from '../config.js';

export function registerApiMcpSettingsRoutes(app, store) {
  async function guard(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!req.auth || req.auth.kind !== 'session' || req.auth.impersonator || req.auth.support) return reply.code(403).send({ error: 'sign_in_required' });
    if (req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }
  const base = (req) => '/ros/settings/api-mcp?project=' + req.packScope.projectId;

  async function page(req, reply, justCreated = null) {
    const projectId = req.packScope.projectId;
    const workspaceId = req.packScope.workspaceId;
    const settings = await store.getSettingsData({ projectId });
    const shell = buildRosNativeShellLocals(req, settings, { projectId, classicHref: '/settings/api-keys', backHref: '/ros/settings?project=' + projectId, backLabel: 'Settings' });
    const isOwnerSession = directOwner(req.auth);
    const day = (v) => (v ? new Date(v).toISOString().slice(0, 10) : '');
    const keyRows = (await listKeys(workspaceId)).map((k) => ({
      ...k,
      created_label: day(k.created_at),
      last_used_label: k.last_used_at ? day(k.last_used_at) + (k.last_used_via ? ' · ' + k.last_used_via : '') : '',
      expires_label: day(k.expires_at),
      revoked_label: day(k.revoked_at),
      month_spend_label: '$' + Number(k.month_spend_usd || 0).toFixed(2),
      cap_label: k.max_spend_usd_month != null ? '$' + Number(k.max_spend_usd_month).toFixed(2) : '',
      // Harness Wave 4 (present only when the flag is on — listKeys adds the fields then).
      log_spend_label: k.log_month_spend_usd != null ? '$' + Number(k.log_month_spend_usd).toFixed(2) : '',
      log_last_label: k.log_last_activity_at ? day(k.log_last_activity_at) : '',
    }));
    return reply.view('ros/page-settings-api-mcp.ejs', {
      ...shell, projectId, justCreated,
      keys: keyRows,
      isOwnerSession,
      ownedWorkspaces: isOwnerSession ? await ownedWorkspaces(req.auth.user) : [],
      mcpUrl: config.appUrl + '/mcp',
      apiBase: config.appUrl + '/api/v1',
      err: req.query.err || '',
      // Harness Wave 4: the key screen's harness fields (allowlist, preset, profile, label).
      harnessKeys: keysEnabled(),
      toolkitOptions: keyToolkitOptions(),
    });
  }

  app.get('/ros/settings/api-mcp', { preHandler: guard }, (req, reply) => page(req, reply));

  // A normal key, same rules as Classic: scopes are capped by the creator's role, the secret
  // is shown exactly once (this render), and an API key can never reach this page at all.
  app.post('/ros/settings/api-mcp/keys', { preHandler: guard }, async (req, reply) => {
    // Harness Wave 4: the read-only AI preset replaces the scope checkboxes when chosen.
    // G-24: a per-agent key template also prefills the key name and agent label.
    const template = keysEnabled() ? keyTemplate(String(req.body?.preset || '')) : null;
    const preset = template ? template.scopes : null;
    const requested = preset || [].concat(req.body?.scopes || 'read');
    const scopes = [...new Set(requested.filter((s) => SCOPES.includes(s)))];
    if (!scopes.length || requested.some((s) => !SCOPES.includes(s) || !can(req.auth, s))) return reply.redirect(base(req) + '&err=scope', 303);
    const days = Number(req.body?.expires_days || 90);
    if (!Number.isInteger(days) || days < 1 || days > 365) return reply.redirect(base(req) + '&err=expiry', 303);
    let maxSpend;
    try { maxSpend = parseSpendLimit(req.body?.max_spend_usd_month); } catch { return reply.redirect(base(req) + '&err=spend', 303); }
    let finalScopes = scopes;
    if (keysEnabled()) {
      try {
        finalScopes = composeKeyScopes({
          scopes,
          profile: req.body?.profile ? String(req.body.profile) : null,
          label: req.body?.agent_label ? String(req.body.agent_label) : (template ? template.label : null),
          toolkits: req.body?.toolkits ? [].concat(req.body.toolkits).map(String) : null,
          // Phase 6.2: the project allowlist, the Classic twin's field.
          projects: req.body?.projects ? [].concat(req.body.projects).map(Number) : null,
        });
      } catch { return reply.redirect(base(req) + '&err=scope', 303); }
    }
    const k = await createKey({ workspaceId: req.packScope.workspaceId, userId: req.auth.user.id, name: String(req.body?.name || '').trim() || (template ? template.keyName : undefined), scopes: finalScopes, expiresDays: days, maxSpendUsdMonth: maxSpend });
    return page(req, reply, k.raw);
  });

  // Harness Wave 4: owner edit of an existing key's harness entries (label / profile /
  // toolkit allowlist) — the Classic /settings/api-keys/:id/harness twin.
  app.post('/ros/settings/api-mcp/keys/:id/harness', { preHandler: guard }, async (req, reply) => {
    if (!keysEnabled()) return reply.code(404).send({ error: 'not_found' });
    let updated;
    try {
      updated = await updateKeyHarness(req.packScope.workspaceId, req.params.id, {
        label: req.body?.agent_label != null ? String(req.body.agent_label) : undefined,
        profile: req.body?.profile != null ? String(req.body.profile) || null : undefined,
        toolkits: req.body?.toolkits_present ? [].concat(req.body.toolkits || []).map(String) : undefined,
        projects: req.body?.projects_present ? [].concat(req.body.projects || []).map(Number) : undefined,
      });
    } catch { return reply.redirect(base(req) + '&err=scope', 303); }
    if (!updated) return reply.code(404).send({ error: 'not_found', message: 'No such key in this workspace.' });
    return page(req, reply);
  });

  app.post('/ros/settings/api-mcp/keys/:id/revoke', { preHandler: guard }, async (req, reply) => {
    await revokeKey(req.packScope.workspaceId, req.params.id);
    return reply.redirect(base(req), 303);
  });

  // The MASTER key: owner session only — a member gets a 403 and no key is created.
  app.post('/ros/settings/api-mcp/master', { preHandler: guard }, async (req, reply) => {
    if (!directOwner(req.auth)) return reply.code(403).send({ error: 'owner_only' });
    let maxSpend;
    try { maxSpend = parseSpendLimit(req.body?.max_spend_usd_month); } catch { return reply.redirect(base(req) + '&err=spend', 303); }
    const k = await createMasterKey({ workspaceId: req.packScope.workspaceId, userId: req.auth.user.id, name: String(req.body?.name || '').trim() || 'Master key', maxSpendUsdMonth: maxSpend });
    return page(req, reply, k.raw);
  });
}
