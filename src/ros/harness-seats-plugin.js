// Harness Wave 8c — Seat settings (flag HARNESS_SEATS, default off; both
// shells 404 while off):
//   ROS:     GET/POST /ros/settings/seat?project=N
//   Classic: GET/POST /harness/seat?project=N
// One shared renderer, one store (src/harness/seats.js). This is the seat's
// OWN page: any signed-in seat edits its own profile here (within the
// owner-set ceiling — the store refuses a widening save and logs it);
// owner/admin may open another seat's page with ?user=<id> and are the only
// ones who see (and may move) the ceiling fields. The Harness tab's Seats
// section is the owner's fleet view; this page is the bench itself.
import { harnessPage } from './harness-page.js';
import { one, q } from '../db.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { seatsEnabled, getSeatProfile, saveSeatProfile, memberOf, themeForSurface } from '../harness/seats.js';
import { TOOLKITS } from '../ia.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const SEAT_CSS = `<style>
.seat-page{max-width:760px;margin:0 auto;padding:8px 4px 48px}
.seat-page h1{font-size:24px;margin:6px 0}
.seat-page label{display:block;margin:8px 0;font-size:14px}
.seat-page input[type=text],.seat-page select{padding:5px 8px;border:1px solid #d6d3cd;border-radius:6px;min-width:280px}
.seat-page .sp-checks{display:flex;flex-wrap:wrap;gap:4px 14px}
.seat-page .sp-checks label{display:inline-flex;gap:5px;align-items:center;margin:2px 0}
.seat-page .sp-err{border:1px solid #b91c1c;color:#b91c1c;border-radius:8px;padding:8px 12px}
.seat-page .sp-note{border:1px solid #15803d;color:#14532d;border-radius:8px;padding:8px 12px}
.seat-page .sp-muted{opacity:.75;font-size:13px}
</style>`;

function entriesFromForm(body, prefix) {
  const toolkits = [].concat(body?.[`${prefix}_toolkits`] || []).map(String).filter(Boolean);
  const tools = String(body?.[`${prefix}_tools`] || '').split(',').map((s) => s.trim()).filter(Boolean)
    .map((s) => (s.startsWith('tool:') ? s : `tool:${s}`));
  return [...toolkits.map((k) => `toolkit:${k}`), ...tools];
}
function collectionsFromForm(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (s.toLowerCase() === 'none') return [];
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}
export function seatPatchFromSettingsForm(body) {
  return {
    note: body?.note != null ? String(body.note) : undefined,
    profile_name: body?.profile_name ? String(body.profile_name) : null,
    default_project_id: body?.default_project_id ? Number(body.default_project_id) : null,
    default_role_id: body?.default_role_id ? String(body.default_role_id) : null,
    posture: body?.posture_active ? entriesFromForm(body, 'posture') : null,
    ...(body?.ceiling_present ? { posture_ceiling: body?.ceiling_active ? entriesFromForm(body, 'ceiling') : null } : {}),
    brain_collections: collectionsFromForm(body?.brain_collections),
    sop_collections: collectionsFromForm(body?.sop_collections),
    theme: body?.theme_accent || body?.theme_dark ? { accent: body?.theme_accent ? String(body.theme_accent) : undefined, dark: !!body?.theme_dark } : null,
    landing: body?.landing_lead ? { lead: String(body.landing_lead) } : null,
  };
}

export function renderSeatSettings({ profile, seat, projects, base, projectId, privileged, error = null, notice = null }) {
  const p = profile || {};
  const boxes = (name, list) => TOOLKITS.map((t) => `<label><input type="checkbox" name="${name}" value="${esc(t.key)}" ${(list || []).includes(`toolkit:${t.key}`) ? 'checked' : ''}> ${esc(t.title)}</label>`).join('');
  const toolEntries = (list) => (list || []).filter((e) => e.startsWith('tool:')).map((e) => e.slice(5)).join(', ');
  const theme = themeForSurface(profile, 'internal');
  const themeCss = theme?.accent ? `<style>.seat-page h1{color:${theme.accent}}</style>` : '';
  const editingOther = seat.user_id !== seat.viewer_id;
  const actionHref = `${base}?project=${projectId}${editingOther ? `&amp;user=${seat.user_id}` : ''}`;
  return `${SEAT_CSS}${themeCss}<div class="seat-page">
<h1>${!editingOther ? 'My seat' : `Seat — ${esc(seat.name || seat.email)}`}</h1>
<p>Your harness shape in this workspace: what your AI wakes up to, which tools it may reach through your keys, and which knowledge collections it can see. Posture can only narrow — widening is an owner act.</p>
${error ? `<p class="sp-err" role="alert">${esc(error)}</p>` : ''}${notice ? `<p class="sp-note">${esc(notice)}</p>` : ''}
<form method="post" action="${actionHref}">
${editingOther ? `<input type="hidden" name="user" value="${seat.user_id}">` : ''}
<label>Preference note <input type="text" name="note" value="${esc(p.note || '')}" maxlength="500" placeholder="What your AI should know about how you work"></label>
<label>Brief profile <select name="profile_name"><option value="">— workspace default —</option>${['guided', 'standard', 'lean'].map((n) => `<option value="${n}" ${p.profile_name === n ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
<label>Default project <select name="default_project_id"><option value="">— none —</option>${projects.map((pr) => `<option value="${pr.id}" ${p.default_project_id === pr.id ? 'selected' : ''}>${esc(pr.name)}</option>`).join('')}</select></label>
<label>Default agent role <input type="text" name="default_role_id" value="${esc(p.default_role_id || '')}" placeholder="e.g. estimator"></label>
<label><input type="checkbox" name="posture_active" value="1" ${p.posture ? 'checked' : ''}> Toolkit posture narrows my keys:</label>
<div class="sp-checks">${boxes('posture_toolkits', p.posture)}</div>
<label>Extra tool grants <input type="text" name="posture_tools" value="${esc(toolEntries(p.posture))}" placeholder="toolkit/slug, comma-separated"></label>
${privileged ? `<input type="hidden" name="ceiling_present" value="1">
<label><input type="checkbox" name="ceiling_active" value="1" ${p.posture_ceiling ? 'checked' : ''}> Ceiling (owner-set — the widest this posture may ever go):</label>
<div class="sp-checks">${boxes('ceiling_toolkits', p.posture_ceiling)}</div>
<label>Ceiling tool grants <input type="text" name="ceiling_tools" value="${esc(toolEntries(p.posture_ceiling))}" placeholder="toolkit/slug, comma-separated"></label>` : `<p class="sp-muted">Ceiling: ${p.posture_ceiling ? esc(p.posture_ceiling.join(', ')) : 'set by your keys’ allowlists'} — only the owner can raise it.</p>`}
<label>Brain collections <input type="text" name="brain_collections" value="${esc((p.brain_collections || []).join(', '))}" placeholder="blank = all · 'none' = none"></label>
<label>SOP collections <input type="text" name="sop_collections" value="${esc((p.sop_collections || []).join(', '))}" placeholder="blank = all · 'none' = none"></label>
<label>Theme accent (internal only — customers always see the workspace brand) <input type="text" name="theme_accent" value="${esc(p.theme?.accent || '')}" placeholder="#1f3a5f"></label>
<label><input type="checkbox" name="theme_dark" value="1" ${p.theme?.dark ? 'checked' : ''}> Dark internal theme</label>
<label>Tab lead section <input type="text" name="landing_lead" value="${esc(p.landing?.lead || '')}" placeholder="e.g. sops, routines, brief, approvals, brain"></label>
<button type="submit">Save my seat</button></form>
</div>`;
}

// Resolve who is being edited: the viewer's own seat by default; another
// seat only for owner/admin (the store re-checks on save regardless).
async function seatScope(workspaceId, auth, query) {
  const viewer = auth?.user;
  if (!viewer?.id) return null;
  const viewerMember = await memberOf(workspaceId, viewer.id);
  if (!viewerMember) return null;
  const privileged = ['owner', 'admin'].includes(viewerMember.role);
  const targetId = query?.user && privileged ? Number(query.user) : Number(viewer.id);
  const target = await memberOf(workspaceId, targetId);
  if (!target) return null;
  return { workspaceId, viewer, privileged, target };
}

async function seatPageData(scope, projectId) {
  const profile = await getSeatProfile(scope.workspaceId, scope.target.id);
  const projects = await q('SELECT id, name FROM projects WHERE workspace_id = ? ORDER BY id', [scope.workspaceId]);
  return {
    profile,
    seat: { user_id: Number(scope.target.id), viewer_id: Number(scope.viewer.id), name: scope.target.name, email: scope.target.email },
    projects: projects.map((p) => ({ id: Number(p.id), name: p.name })),
    projectId, privileged: scope.privileged,
  };
}

const userParam = (scope) => (Number(scope.target.id) !== Number(scope.viewer.id) ? `&user=${Number(scope.target.id)}` : '');

export function registerHarnessSeatsClassicRoutes(app) {
  const scopeOf = async (req) => {
    if (!seatsEnabled()) return null;
    const auth = req.auth || req.session?.auth;
    if (!auth?.workspace?.id || auth.kind !== 'session') return null;
    const projectId = Number(req.query?.project || req.body?.project || 0);
    if (!projectId) return null;
    const project = await one('SELECT id FROM projects WHERE id = ? AND workspace_id = ?', [projectId, auth.workspace.id]);
    if (!project) return null;
    const scope = await seatScope(auth.workspace.id, auth, { ...(req.query || {}), ...(req.body?.user ? { user: req.body.user } : {}) });
    return scope ? { ...scope, projectId } : null;
  };

  app.get('/harness/seat', async (req, reply) => {
    const scope = await scopeOf(req);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const data = await seatPageData(scope, scope.projectId);
    const html = renderSeatSettings({ ...data, base: '/harness/seat', error: req.query.error || null, notice: req.query.saved ? 'Saved.' : null });
    return reply.type('text/html').send(harnessPage(scope.projectId, 'My seat', html));
  });

  app.post('/harness/seat', async (req, reply) => {
    const scope = await scopeOf(req);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const suffix = userParam(scope);
    try {
      await saveSeatProfile(scope.workspaceId, scope.target.id, seatPatchFromSettingsForm(req.body || {}), { user_id: scope.viewer.id, kind: 'session' });
    } catch (err) {
      return reply.redirect(`/harness/seat?project=${scope.projectId}${suffix}&error=${encodeURIComponent(err.message)}`, 303);
    }
    return reply.redirect(`/harness/seat?project=${scope.projectId}${suffix}&saved=1`, 303);
  });
}

export function registerHarnessSeatsRosRoutes(app, store) {
  async function guard(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!seatsEnabled()) return reply.code(404).send({ error: 'not_found' });
    if (!req.auth?.user?.id || !req.packScope?.workspaceId) return reply.code(403).send({ error: 'seat_only' });
    if (req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }
  const base = (req, scope) => '/ros/settings/seat?project=' + req.packScope.projectId + (scope ? userParam(scope) : '');

  app.get('/ros/settings/seat', { preHandler: guard }, async (req, reply) => {
    const scope = await seatScope(req.packScope.workspaceId, req.auth, req.query || {});
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const data = await seatPageData(scope, req.packScope.projectId);
    const settings = await store.getSettingsData({ projectId: req.packScope.projectId });
    const shell = buildRosNativeShellLocals(req, settings, {
      projectId: req.packScope.projectId,
      classicHref: '/harness/seat?project=' + req.packScope.projectId + userParam(scope),
      backHref: '/ros/settings/company?project=' + req.packScope.projectId,
      backLabel: 'Company settings',
    });
    const seatHtml = renderSeatSettings({ ...data, base: '/ros/settings/seat', error: req.query.error || null, notice: req.query.saved ? 'Saved.' : null });
    return reply.view('ros/page-harness-seat.ejs', { ...shell, projectId: req.packScope.projectId, seatHtml });
  });

  app.post('/ros/settings/seat', { preHandler: guard }, async (req, reply) => {
    const scope = await seatScope(req.packScope.workspaceId, req.auth, { ...(req.query || {}), ...(req.body?.user ? { user: req.body.user } : {}) });
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    try {
      await saveSeatProfile(scope.workspaceId, scope.target.id, seatPatchFromSettingsForm(req.body || {}), { user_id: scope.viewer.id, kind: 'session' });
    } catch (err) {
      return reply.redirect(base(req, scope) + '&error=' + encodeURIComponent(err.message), 303);
    }
    return reply.redirect(base(req, scope) + '&saved=1', 303);
  });
}
