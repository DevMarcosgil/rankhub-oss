// Harness constitution settings (ROS): the owner's editing surface for the business constitution
// and the owner profile at /ros/settings/harness. Owner-only, flag-gated (HARNESS_BRIEF) — and the
// ONLY write path for the constitution: API/MCP tools read it, they can never write it
// (src/tools/harness.js is read-only by construction). Saves go through
// src/harness/constitution.js, which enforces the size budget (tighten, don't append), versions
// every save, and keeps a restorable history.
import { harnessPage, ownerPageScope } from './harness-page.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { directOwner } from '../launch/feature-panel.js';
import { config } from '../config.js';
import { getConstitution, saveConstitution, restoreConstitution, constitutionHistory, getOwnerProfile, saveOwnerProfile, renderConstitutionMarkdown } from '../harness/constitution.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const lines = (v) => String(v || '').split('\n').map((s) => s.trim()).filter(Boolean);
const csv = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

async function applySettingsAction({ workspaceId, projectId, userId, body = {} }) {
  const action = String(body.action || '');
  if (action === 'constitution') {
    await saveConstitution(workspaceId, projectId, {
      business: {
        name: body.name, legal_name: body.legal_name, trade_name: body.trade_name,
        domain: body.domain, phone: body.phone, email: body.email,
      },
      services: lines(body.services),
      service_areas: { cities: csv(body.cities), zips: csv(body.zips) },
      price_anchors: lines(body.anchors).map((l) => {
        const [label, amount] = l.split('|').map((s) => s.trim());
        return { label: label || '', amount_cents: Math.round((parseFloat(String(amount || '').replace(/[^0-9.]/g, '')) || 0) * 100) };
      }).filter((a) => a.label),
      greeting: body.greeting, voice: body.voice, standing_rules: lines(body.rules), hours: body.hours,
    }, { userId });
    return true;
  }
  if (action === 'profile') {
    await saveOwnerProfile(workspaceId, {
      approver_name: body.approver_name, approver_email: body.approver_email,
      decision_style: body.decision_style, quiet_hours: body.quiet_hours,
      contact_preferences: body.contact_preferences,
    });
    return true;
  }
  if (action === 'restore') {
    await restoreConstitution(workspaceId, projectId, Number(body.version), { userId });
    return true;
  }
  return false;
}

export function renderConstitutionClassic({ constitution, history, profile, markdown, projectId, error = null, notice = null }) {
  const base = `/harness/constitution?project=${projectId}`;
  const c = constitution.record || {};
  const b = c.business || {};
  const anchorsText = (c.price_anchors || []).map((a) => `${a.label} | ${a.amount_cents / 100}`).join('\n');
  const histForms = (history || []).map((h) => `<form method="post" action="${base}" style="display:inline;margin-right:6px"><input type="hidden" name="action" value="restore"><input type="hidden" name="version" value="${h.version}"><button type="submit">Restore v${h.version}</button></form>`).join('');
  return `<section class="ai-constitution-panel">
<h1>AI constitution</h1>
<p>What every AI that connects to this business reads first: what the business is, what it sells, where it works, and the standing rules it works under. Only you can edit it — connected AIs can read it, never change it. Version ${esc(constitution.version)}${constitution.source === 'seed' ? ' (seeded from your existing settings — edit and save to make it yours)' : ''}.</p>
${error ? `<p role="alert" style="color:#b91c1c">${esc(error)}</p>` : ''}${notice ? `<p style="color:#15803d">${esc(notice)}</p>` : ''}
<form method="post" action="${base}">
<input type="hidden" name="action" value="constitution">
<label>Business name <input type="text" name="name" value="${esc(b.name || '')}"></label>
<label>Legal name <input type="text" name="legal_name" value="${esc(b.legal_name || '')}"></label>
<label>Trade name <input type="text" name="trade_name" value="${esc(b.trade_name || '')}"></label>
<label>Website <input type="text" name="domain" value="${esc(b.domain || '')}"></label>
<label>Phone <input type="text" name="phone" value="${esc(b.phone || '')}"></label>
<label>Email <input type="text" name="email" value="${esc(b.email || '')}"></label>
<label>Hours <input type="text" name="hours" value="${esc(c.hours || '')}"></label>
<label>Services (one per line) <textarea name="services" rows="6">${esc((c.services || []).join('\n'))}</textarea></label>
<label>Service-area cities (comma separated) <input type="text" name="cities" value="${esc((c.service_areas?.cities || []).join(', '))}"></label>
<label>ZIP codes (comma separated) <input type="text" name="zips" value="${esc((c.service_areas?.zips || []).join(', '))}"></label>
<label>Price anchors (one per line: Label | dollars) <textarea name="anchors" rows="3">${esc(anchorsText)}</textarea></label>
<label>Voice — how the business talks <textarea name="voice" rows="3">${esc(c.voice || '')}</textarea></label>
<label>Phone greeting <textarea name="greeting" rows="2">${esc(c.greeting || '')}</textarea></label>
<label>Standing rules (one per line — capped budget: tighten instead of appending) <textarea name="rules" rows="6">${esc((c.standing_rules || []).join('\n'))}</textarea></label>
<button type="submit">Save constitution</button>
</form>
${histForms ? `<h2>History</h2><div>${histForms}</div>` : ''}
<h2>As the AI sees it</h2>
<pre>${esc(markdown)}</pre>
</section>
<section class="ai-owner-profile-panel">
<h2>Owner profile</h2>
<p>How decisions should reach you across all projects in this workspace.</p>
<form method="post" action="${base}">
<input type="hidden" name="action" value="profile">
<label>Approver name <input type="text" name="approver_name" value="${esc(profile?.approver_name || '')}"></label>
<label>Approver email <input type="text" name="approver_email" value="${esc(profile?.approver_email || '')}"></label>
<label>Quiet hours <input type="text" name="quiet_hours" value="${esc(profile?.quiet_hours || '')}" placeholder="21:00-07:00"></label>
<label>How you want decisions presented <textarea name="decision_style" rows="2">${esc(profile?.decision_style || '')}</textarea></label>
<label>Contact preferences <textarea name="contact_preferences" rows="2">${esc(profile?.contact_preferences || '')}</textarea></label>
<button type="submit">Save owner profile</button>
</form>
</section>`;
}

export function registerHarnessSettingsRoutes(app, store) {
  async function owner(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!config.harness?.brief) return reply.code(404).send({ error: 'not_found' });
    if (!directOwner(req.auth)) return reply.code(403).send({ error: 'owner_only' });
    if (req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }
  const base = (req) => '/ros/settings/harness?project=' + req.packScope.projectId;

  async function page(req, reply) {
    const projectId = req.packScope.projectId;
    const workspaceId = req.packScope.workspaceId;
    const constitution = await getConstitution(workspaceId, projectId);
    const history = await constitutionHistory(workspaceId, projectId);
    const profile = await getOwnerProfile(workspaceId);
    const settings = await store.getSettingsData({ projectId });
    const shell = buildRosNativeShellLocals(req, settings, { projectId, classicHref: '/harness/constitution?project=' + projectId, backHref: '/ros/settings/company?project=' + projectId, backLabel: 'Company settings' });
    return reply.view('ros/page-harness-constitution.ejs', {
      ...shell, projectId, constitution, history, profile,
      markdown: renderConstitutionMarkdown(constitution.record),
      error: req.query.error || null,
      notice: req.query.saved ? 'Saved.' : null,
    });
  }

  app.get('/ros/settings/harness', { preHandler: owner }, async (req, reply) => page(req, reply));

  app.post('/ros/settings/harness', { preHandler: owner }, async (req, reply) => {
    try {
      const ok = await applySettingsAction({
        workspaceId: req.packScope.workspaceId, projectId: req.packScope.projectId,
        userId: req.packScope.userId, body: req.body || {},
      });
      if (!ok) return reply.code(400).send({ error: 'unknown_action' });
      return reply.redirect(base(req) + '&saved=1', 303);
    } catch (err) {
      if (err.code === 'constitution_over_budget' || err.code === 'owner_profile_over_budget' || err.code === 'version_not_found') {
        return reply.redirect(base(req) + '&error=' + encodeURIComponent(err.message), 303);
      }
      throw err;
    }
  });
}

export function registerHarnessSettingsClassicRoutes(app) {
  app.get('/harness/constitution', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness?.brief);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const constitution = await getConstitution(scope.workspaceId, scope.projectId);
    const history = await constitutionHistory(scope.workspaceId, scope.projectId);
    const profile = await getOwnerProfile(scope.workspaceId);
    const inner = renderConstitutionClassic({
      constitution, history, profile,
      markdown: renderConstitutionMarkdown(constitution.record),
      projectId: scope.projectId,
      error: req.query?.error || null,
      notice: req.query?.saved ? 'Saved.' : null,
    });
    return reply.type('text/html').send(harnessPage(scope.projectId, 'AI constitution', inner));
  });

  app.post('/harness/constitution', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness?.brief);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const base = `/harness/constitution?project=${scope.projectId}`;
    try {
      const ok = await applySettingsAction({
        workspaceId: scope.workspaceId, projectId: scope.projectId,
        userId: scope.userId, body: req.body || {},
      });
      if (!ok) return reply.code(400).send({ error: 'unknown_action' });
      return reply.redirect(base + '&saved=1', 303);
    } catch (err) {
      if (err.code === 'constitution_over_budget' || err.code === 'owner_profile_over_budget' || err.code === 'version_not_found') {
        return reply.redirect(base + '&error=' + encodeURIComponent(err.message), 303);
      }
      throw err;
    }
  });
}
