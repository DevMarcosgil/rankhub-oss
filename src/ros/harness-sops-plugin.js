import { harnessPage, ownerPageScope } from './harness-page.js';
// Harness Wave 5 surfaces (flag HARNESS_SOPS, default off — nothing mounts while off):
//   ROS:     GET/POST /ros/settings/sops?project=N — the owner's SOP binder editor: the
//            procedure list, the editor, curation proposals (stale / archive-due — the
//            owner's tap archives, never the clock), the curation thresholds, and the
//            pending AI-drafted SOP proposals with approve/reject.
//   Classic: GET /harness/sops?project=N + POST /harness/sops/{save,archive,decide} —
//            the same binder in the Classic shell.
// Owner writes here are the owner's own (publishSop via 'owner'); AI drafts reach the
// binder only as Wave 3 approvals, decided through policy.js executeApproval — the
// requesting key can never decide its own proposal.
import { config } from '../config.js';
import { humanOwner } from '../harness/approval-identity.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';

import { listSops, getSopSettings, saveSopSettings, publishSop, archiveSop, curationProposals, normalizeDraft } from '../harness/sops.js';
import { runShiftReview } from '../harness/shift-review.js';
import { listApprovals, executeApproval, rejectApproval } from '../harness/policy.js';
import { getDocument } from '../harness/brain/documents.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };

// The binder list — metadata and lifecycle state only. An SOP body NEVER renders here;
// bodies live in the editor (owner) and in sop-get (the governed AI load).
export function renderSopList(sops, { curation = [], projectId, base = '', archivePath = null } = {}) {
  const rows = (sops || []).map((s) => `<li><strong>${esc(s.title)}</strong> (${esc(s.slug)}) — ${esc(s.description || '')}
<br><small>v${s.version} · loaded ${s.load_count} time(s)${s.last_used_at ? ` · last used ${esc(s.last_used_at)}` : ' · never loaded'}${s.curation ? ` · <em>curation: ${s.curation === 'archive_due' ? 'archive proposal' : 'stale — review proposed'}</em>` : ''}</small>
<a href="${base}?project=${projectId}&amp;edit=${esc(s.slug)}">Edit</a>
<form method="post" action="${archivePath || `${base}?project=${projectId}`}" style="display:inline"><input type="hidden" name="action" value="archive"><input type="hidden" name="slug" value="${esc(s.slug)}"><button type="submit">Archive</button></form></li>`).join('');
  const props = (curation || []).map((c) => `<li><strong>${esc(c.title)}</strong> (${esc(c.slug)}) — idle ${c.days_idle} day(s): ${c.proposal === 'archive' ? 'archive proposed' : 'review proposed'}. Nothing is archived until you tap Archive — a seasonal procedure can look dead and still be load-bearing.</li>`).join('');
  return `<section class="sop-binder-panel"><h2>SOP binder</h2>
${props ? `<h3>Curation proposals</h3><ul class="curation-proposals">${props}</ul>` : ''}
<ul>${rows || '<li>No procedures yet. Draft one below, or let an AI propose one — drafts wait for your approval.</li>'}</ul>
</section>`;
}

export function renderSopEditor({ sop = null, projectId, savePath = null } = {}) {
  const s = sop || {};
  return `<section class="sop-editor-panel"><h2>${sop ? 'Edit procedure' : 'New procedure'}</h2>
<form method="post" action="${savePath || `?project=${projectId}`}">
<input type="hidden" name="action" value="save_sop">
<label>Slug <input type="text" name="slug" value="${esc(s.slug || '')}" placeholder="tpo-install"></label>
<label>Title <input type="text" name="title" value="${esc(s.title || '')}"></label>
<label>Description (all the AI sees before loading) <input type="text" name="description" value="${esc(s.description || '')}"></label>
<label>Body (Markdown; point to bundled references with [[key]])
<textarea name="body_md" rows="14">${esc(s.body_md || '')}</textarea></label>
<label>Bundled references (JSON: [{"key":"spec","title":"Spec","body_md":"..."}])
<textarea name="references_json" rows="4">${esc(s.references ? JSON.stringify(s.references) : '')}</textarea></label>
<button type="submit">Save procedure</button>
</form></section>`;
}

export function renderSopSettingsAndShiftReview({ settings, settingsPath, shiftReviewPath }) {
  return `<section class="sop-settings-panel"><h2>Curation thresholds</h2>
<form method="post" action="${settingsPath}">
<input type="hidden" name="action" value="save_settings">
<label>Stale after (days untouched) <input type="number" name="stale_days" value="${esc(settings?.stale_days ?? 30)}"></label>
<label>Archive proposed after (days untouched) <input type="number" name="archive_days" value="${esc(settings?.archive_days ?? 90)}"></label>
<button type="submit">Save thresholds</button>
</form></section>
<section class="sop-shift-review-panel"><h2>Shift Review — SOP distillation</h2>
<p>Distil repeatable AI actions from the recent work log into draft SOP proposals. Nothing goes live until you approve it below.</p>
<form method="post" action="${shiftReviewPath}">
<input type="hidden" name="action" value="shift_review">
<button type="submit">Run Shift Review now</button>
</form></section>`;
}

export function renderSopProposals(proposals, { decidePath }) {
  const rows = (proposals || []).map((a) => `<article><h3>#${a.id} — ${esc(a.tool)} (Tier ${a.tier}) — ${esc(a.status)}</h3>
<ul>${(a.facts || []).map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
<p>Queued ${esc(a.created_at)} · expires ${esc(a.expires_at)} · ${esc(a.reason)}</p>
<details><summary>Review exact action</summary><pre>${esc(JSON.stringify(a.payload, null, 2))}</pre></details>
${a.status === 'pending' ? `<form method="post" action="${decidePath}" style="display:inline"><input type="hidden" name="approval_id" value="${a.id}"><input type="hidden" name="review_hash" value="${esc(a.review_hash)}"><input type="hidden" name="decision" value="approve"><button type="submit">Approve &amp; publish</button></form>
<form method="post" action="${decidePath}" style="display:inline"><input type="hidden" name="approval_id" value="${a.id}"><input type="hidden" name="review_hash" value="${esc(a.review_hash)}"><input type="hidden" name="decision" value="reject"><button type="submit">Reject</button></form>` : ''}
</article>`).join('');
  return `<section class="sop-proposals-panel"><h2>AI-drafted SOP proposals</h2>${rows || '<p>No drafts are waiting. An AI\u2019s draft SOPs and revisions land here, never straight into the binder.</p>'}</section>`;
}

async function sopProposals(workspaceId, projectId) {
  const all = await listApprovals(workspaceId, { projectId, limit: 100 });
  return all.filter((a) => a.tool === 'harness/sop-propose');
}

async function decide(req, projectId, decision) {
  const auth = req.auth || req.session?.auth;
  const workspaceId = auth?.workspace?.id;
  const approvalId = Number(req.body?.approval_id);
  const options = { auth, projectId, reviewHash: req.body?.review_hash };
  if (decision === 'approve') return (await executeApproval(workspaceId, approvalId, options)).approval;
  if (decision === 'reject') return rejectApproval(workspaceId, approvalId, options);
  throw new Error('Unknown approval decision.');
}

function draftFromForm(body) {
  return normalizeDraft({
    slug: body.slug, title: body.title, description: body.description,
    body_md: body.body_md, references: parseJson(body.references_json) || [],
  });
}

export function registerHarnessSopsRosRoutes(app, store) {
  async function owner(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!config.harness?.sops) return reply.code(404).send({ error: 'not_found' });
    if (!humanOwner(req.auth, req.packScope.workspaceId)) return reply.code(403).send({ error: 'owner_only' });
    if (req.query.project !== String(req.packScope.projectId) ||
        (req.body?.project != null && String(req.body.project) !== req.query.project)) return reply.code(404).send({ error: 'project_not_found' });
  }
  const base = (req) => '/ros/settings/sops?project=' + req.packScope.projectId;

  app.get('/ros/settings/sops', { preHandler: owner }, async (req, reply) => {
    const workspaceId = req.packScope.workspaceId;
    const projectId = req.packScope.projectId;
    const sops = await listSops(workspaceId, projectId);
    const curation = await curationProposals(workspaceId, projectId);
    const proposals = await sopProposals(workspaceId, projectId);
    const settings = await getSopSettings(workspaceId);
    let editSop = null;
    if (req.query.edit) {
      editSop = await getDocument(workspaceId, { slug: String(req.query.edit), projectId, collection: 'procedures' });
    }
    const settingsData = await store.getSettingsData({ projectId });
    const shell = buildRosNativeShellLocals(req, settingsData, { projectId, classicHref: '/harness/sops?project=' + projectId, backHref: '/ros/settings/company?project=' + projectId, backLabel: 'Company settings' });
    const distilledNote = req.query.distilled != null ? `Shift review ran: ${Number(req.query.distilled) || 0} proposal(s) queued.` : null;
    return reply.view('ros/page-harness-sops.ejs', {
      ...shell, projectId, sops, curation, proposals, settings, editSop,
      error: req.query.error || null,
      notice: distilledNote || (req.query.saved ? 'Saved.' : req.query.decided ? `Proposal #${req.query.decided} decided.` : null),
    });
  });

  app.post('/ros/settings/sops', { preHandler: owner }, async (req, reply) => {
    const workspaceId = req.packScope.workspaceId;
    const projectId = req.packScope.projectId;
    const body = req.body || {};
    try {
      const action = String(body.action || '');
      if (action === 'save_sop') {
        await publishSop(workspaceId, projectId, draftFromForm(body), { updatedBy: `user:${req.packScope.userId}`, via: 'owner' });
        return reply.redirect(base(req) + '&saved=1', 303);
      }
      if (action === 'archive') {
        await archiveSop(workspaceId, projectId, String(body.slug || ''), { updatedBy: `user:${req.packScope.userId}` });
        return reply.redirect(base(req) + '&saved=1', 303);
      }
      if (action === 'save_settings') {
        await saveSopSettings(workspaceId, { stale_days: Number(body.stale_days), archive_days: Number(body.archive_days) }, { userId: req.packScope.userId });
        return reply.redirect(base(req) + '&saved=1', 303);
      }
      if (action === 'shift_review') {
        const out = await runShiftReview(workspaceId, { projectId, actor: { kind: 'session', user_id: req.packScope.userId } });
        return reply.redirect(base(req) + '&distilled=' + out.proposals.length, 303);
      }
      if (action === 'approve' || action === 'reject') {
        const approval = await decide(req, req.packScope.projectId, action);
        return reply.redirect(base(req) + '&decided=' + approval.id, 303);
      }
      return reply.code(400).send({ error: 'unknown_action' });
    } catch (err) {
      return reply.redirect(base(req) + '&error=' + encodeURIComponent(err.message), 303);
    }
  });
}

export function registerHarnessSopsClassicRoutes(app) {
  app.get('/harness/sops', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness.sops);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const sops = await listSops(scope.workspaceId, scope.projectId);
    const curation = await curationProposals(scope.workspaceId, scope.projectId);
    const proposals = await sopProposals(scope.workspaceId, scope.projectId);
    const settings = await getSopSettings(scope.workspaceId);
    let editorDoc = null;
    if (req.query?.edit) {
      editorDoc = await getDocument(scope.workspaceId, { slug: String(req.query.edit), projectId: scope.projectId, collection: 'procedures' });
    }
    const notice = req.query?.distilled != null
      ? `<p style="color:#15803d">Shift review ran: ${Number(req.query.distilled) || 0} proposal(s) queued.</p>`
      : req.query?.saved ? '<p style="color:#15803d">Saved.</p>' : '';
    const inner = notice
      + renderSopList(sops, { curation, projectId: scope.projectId, base: '/harness/sops', archivePath: `/harness/sops/archive?project=${scope.projectId}` })
      + renderSopEditor({ sop: editorDoc, projectId: scope.projectId, savePath: `/harness/sops/save?project=${scope.projectId}` })
      + renderSopSettingsAndShiftReview({
        settings,
        settingsPath: `/harness/sops/settings?project=${scope.projectId}`,
        shiftReviewPath: `/harness/sops/shift-review?project=${scope.projectId}`,
      })
      + renderSopProposals(proposals, { decidePath: `/harness/sops/decide?project=${scope.projectId}` });
    return reply.type('text/html').send(harnessPage(scope.projectId, 'SOP binder', inner));
  });

  app.post('/harness/sops/save', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness.sops);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    await publishSop(scope.workspaceId, scope.projectId, draftFromForm(req.body || {}), { updatedBy: `user:${scope.userId}`, via: 'owner' });
    return reply.redirect(`/harness/sops?project=${scope.projectId}&saved=1`, 303);
  });

  app.post('/harness/sops/archive', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness.sops);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    await archiveSop(scope.workspaceId, scope.projectId, String((req.body || {}).slug || ''), { updatedBy: `user:${scope.userId}` });
    return reply.redirect(`/harness/sops?project=${scope.projectId}&saved=1`, 303);
  });

  app.post('/harness/sops/settings', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness.sops);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const body = req.body || {};
    await saveSopSettings(scope.workspaceId, { stale_days: Number(body.stale_days), archive_days: Number(body.archive_days) }, { userId: scope.userId });
    return reply.redirect(`/harness/sops?project=${scope.projectId}&saved=1`, 303);
  });

  app.post('/harness/sops/shift-review', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness.sops);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const out = await runShiftReview(scope.workspaceId, { projectId: scope.projectId, actor: { kind: 'session', user_id: scope.userId } });
    return reply.redirect(`/harness/sops?project=${scope.projectId}&distilled=${out.proposals.length}`, 303);
  });

  app.post('/harness/sops/decide', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness.sops);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const body = req.body || {};
    try {
      const approval = await decide(req, scope.projectId, body.decision);
      return reply.type('text/html').send(harnessPage(scope.projectId, 'SOP binder', `<p>Proposal #${approval.id}: ${esc(approval.status)}.</p><p><a href="/harness/sops?project=${scope.projectId}">Back to the binder</a></p>`));
    } catch (err) {
      return reply.code(409).type('text/html').send(harnessPage(scope.projectId, 'SOP binder', `<p>${esc(err.message)}</p><p><a href="/harness/sops?project=${scope.projectId}">Back to the binder</a></p>`));
    }
  });
}
