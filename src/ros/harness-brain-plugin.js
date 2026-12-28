import { harnessPage, ownerPageScope } from './harness-page.js';
// Harness Wave 6 surfaces (flag HARNESS_BRAIN, default off — nothing mounts while off):
//   ROS:     GET/POST /ros/settings/brain?project=N — the owner's Brain screens:
//            sources (connect with consent, mode, revoke), documents, collisions with
//            pin-authoritative, ingest jobs, and storage/usage vs quota.
//   Classic: GET /harness/brain?project=N + POST /harness/brain/{connect,revoke,pin,mode}
//            — the same screens in the Classic shell.
// Connecting a source here is the owner's own consent act (Tier 3 at the gateway for
// API keys; the web action is the owner performing it). Revoke disables the connector
// immediately; pinning is the owner's ruling on a collision — nothing auto-resolves.
import { config } from '../config.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { humanOwner } from '../harness/approval-identity.js';
import * as SOURCES from '../harness/brain/sources.js';
import * as SEARCH from '../harness/brain/search.js';
import * as INGEST from '../harness/brain/ingest.js';
import * as DOCS from '../harness/brain/documents.js';
import { buildStarterBrainDoc, starterBrainEmpty, starterReportEnabled, EMPTY_BRAIN_REASON, STARTER_REPORT_DAILY_LIMIT, STARTER_REPORT_RATE_WINDOW_SECONDS } from '../harness/starter-brain-report.js';
import { docPdf } from '../engines/doc-pdf.js';
import { consumeRateLimit } from '../security.js';
import { one } from '../db.js';
import * as mail from '../integrations/mail.js';
import * as VAULT from '../harness/brain/vault.js';
import * as VAULT_CONFLICTS from '../harness/brain/vault-conflicts.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const parseJson = (v) => { if (v == null) return null; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };

// One renderer for both shells: sources, documents, collisions, ingest jobs, usage.
// Bodies never render here — the screens show the index (titles, provenance, counts);
// content loads through brain_get, the governed read.
export function renderBrainPage({ status, sources = [], documents = [], collisions = [], jobs = [], projectId, base = '', formStyle = 'path', starterReport = null, vaultSync = null } = {}) {
  const docs = documents.length ? documents : (status?.recent_changes || []);
  const usage = status?.usage || {};
  // Classic posts to sub-paths (/harness/brain/revoke); ROS posts action fields to the
  // one settings route. form() builds either shape.
  const form = (name, inner) => formStyle === 'action'
    ? `<form method="post" action="${base}?project=${projectId}" style="display:inline"><input type="hidden" name="action" value="${name}">${inner}</form>`
    : `<form method="post" action="${base}/${name}?project=${projectId}" style="display:inline">${inner}</form>`;
  const srcRows = (sources || []).map((s) => `<li><strong>${esc(s.name || s.type)}</strong> (${esc(s.type)}) — ${esc(s.status)} · mode ${esc(s.mode)} · copies rule on revoke: ${esc(s.on_revoke)}${s.last_sync_at ? ` · last sync ${esc(s.last_sync_at)}` : ' · never synced'}
${s.status === 'active' ? `${form('revoke', `<input type="hidden" name="source_id" value="${s.id}"><button type="submit">Revoke</button>`)}
${form('mode', `<input type="hidden" name="source_id" value="${s.id}"><input type="hidden" name="mode" value="${s.mode === 'scheduled_sync' ? 'snapshot' : 'scheduled_sync'}"><button type="submit">${s.mode === 'scheduled_sync' ? 'Back to snapshot' : 'Enable scheduled sync'}</button>`)}` : ''}</li>`).join('');
  const docRows = (docs || []).map((d) => `<li><strong>${esc(d.title)}</strong> — ${esc(d.collection || '')}${d.version ? ` · v${d.version}` : ''}${d.status ? ` · ${esc(d.status)}` : ''}${d.pinned ? ' · <em>pinned authoritative</em>' : ''}
${d.id ? form('pin', `<input type="hidden" name="document_id" value="${d.id}"><button type="submit">Pin authoritative</button>`) : ''}</li>`).join('');
  const colRows = (collisions || []).map((c) => `<li>Documents #${c.document_a_id} and #${c.document_b_id} — ${esc(c.kind)}: ${esc(c.detail?.reason || 'they disagree')}. Pin the authoritative document above; the other is marked superseded. Nothing resolves itself.</li>`).join('');
  const jobRows = (jobs || []).map((j) => `<li>Ingest #${j.id} — ${esc(j.status)}: ${j.counts.ingested} ingested, ${j.counts.skipped} skipped, ${j.counts.quarantined} quarantined, ${j.counts.failed} failed · ${j.indexed_tokens} tokens</li>`).join('');
  return `<section class="brain-panel"><h2>The Brain — business knowledge</h2>
<p>What this business knows, indexed with provenance. Sources are read-only and owner-consented; credential-looking files are quarantined, never indexed.</p>
<h3>Sources</h3>
<ul>${srcRows || '<li>No sources connected yet. Connect one below — connecting is your consent act.</li>'}</ul>
${formStyle === 'action' ? `<form method="post" action="${base}?project=${projectId}"><input type="hidden" name="action" value="connect">` : `<form method="post" action="${base}/connect?project=${projectId}">`}
<label>Type <select name="type"><option value="google_drive">Google Drive (read-only)</option><option value="upload">Direct upload</option><option value="rankhub_records">RankHub records</option><option value="video">Video</option></select></label>
<label>Name <input type="text" name="name" placeholder="Owner Drive"></label>
<label>Mode <select name="mode"><option value="snapshot">Snapshot (one-time copy)</option><option value="scheduled_sync">Scheduled sync (opt-in)</option></select></label>
<label>On revoke <select name="on_revoke"><option value="retain">Retain knowledge copies</option><option value="purge">Purge knowledge copies</option></select></label>
<label>Scope (JSON: {"folders":["/"], "uploads":[...], "videos":[...]}) <textarea name="scope_json" rows="3"></textarea></label>
<button type="submit">Connect source</button>
</form>
<h3>Documents</h3>
<ul>${docRows || '<li>No documents ingested yet.</li>'}</ul>
${colRows ? `<h3>Collisions — your ruling needed</h3><ul>${colRows}</ul>` : ''}
${jobRows ? `<h3>Recent ingest jobs</h3><ul>${jobRows}</ul>` : ''}
<h3>Usage</h3>
<p>${usage.documents ?? 0} documents (quota ${usage.max_documents ?? 'unlimited'}) · ${usage.indexed_tokens ?? 0} indexed tokens (quota ${usage.max_indexed_tokens ?? 'unlimited'}) · plan ${esc(usage.plan || '')} · open conflicts: ${status?.open_conflicts ?? 0}</p>
${vaultSync ? `<h3>Vault Sync</h3>
<p>${vaultSync.file_count ?? 0} files · vault hash <code>${esc(String(vaultSync.vault_hash || '').slice(0, 12))}</code> · open sync conflicts: ${(vaultSync.conflicts || []).length}</p>
${(vaultSync.conflicts || []).length ? `<ul>${(vaultSync.conflicts || []).map((c) => `<li><strong>${esc(c.path)}</strong> — ${esc(c.reason)} (document #${c.document_id ?? '—'})
${form('vault-resolve', `<input type="hidden" name="conflict_id" value="${c.id}"><input type="hidden" name="resolution" value="keep_server"><button type="submit">Keep server</button>`)}
${form('vault-resolve', `<input type="hidden" name="conflict_id" value="${c.id}"><input type="hidden" name="resolution" value="keep_device"><button type="submit">Keep device</button>`)}</li>`).join('')}</ul>` : '<p>No open sync conflicts.</p>'}
` : ''}${starterReport ? `<h3>Your Starter Brain Report</h3>
<p>What the brain built from your files, what it can already answer, and the gaps it found — as a branded PDF.</p>
${starterReport.empty
  ? `<p><button type="button" disabled>${esc(EMPTY_BRAIN_REASON)}</button></p>`
  : `<p><a href="${esc(starterReport.href)}"><button type="button">Download Your Starter Brain Report</button></a></p>`}
` : ''}</section>`;
}

// Starter Brain Report download (flag STARTER_BRAIN_REPORT, default off; needs
// HARNESS_BRAIN). Read-class (Tier 1 in src/harness/policy.js), rate-limited per
// workspace. The in-app download is the primary path; the emailed copy is a
// bonus send attempted only when SMTP is configured, and its failure NEVER
// fails the download (SMTP is currently broken — 535 — in production).
// An empty brain refuses with the reason — never a blank PDF. A render throw
// logs and stores/emails nothing partial.
async function sendStarterReport(reply, { workspaceId, projectId, email }) {
  if (!starterReportEnabled() || !config.harness?.brain) return reply.code(404).send({ error: 'not_found' });
  if (!(await consumeRateLimit(`starter-brain-report:${Number(workspaceId)}`, { limit: STARTER_REPORT_DAILY_LIMIT, seconds: STARTER_REPORT_RATE_WINDOW_SECONDS })))
    return reply.code(429).send({ error: 'rate_limited', message: `Starter Brain Report is limited to ${STARTER_REPORT_DAILY_LIMIT} per day for this workspace.` });
  const status = await SEARCH.brainStatus(workspaceId, { projectId });
  const jobs = await INGEST.listIngestJobs(workspaceId, { projectId, limit: 10 }).catch(() => []);
  const ws = await one('SELECT name, settings FROM workspaces WHERE id = ?', [Number(workspaceId)]).catch(() => null);
  const wsSettings = parseJson(ws?.settings) || {};
  const brand = ws ? { name: String(ws.name || ''), color: /^#[0-9a-f]{6}$/i.test(String(wsSettings.brandColor || '')) ? String(wsSettings.brandColor) : '' } : null;
  const doc = buildStarterBrainDoc({ status, jobs, brand });
  if (!doc) return reply.code(409).send({ error: 'brain_empty', message: EMPTY_BRAIN_REASON });
  let buf;
  try { buf = await docPdf(doc); }
  catch (err) { console.error(`starter-brain-report: render failed for workspace ${workspaceId}: ${err.message}`); return reply.code(500).send({ error: 'render_failed' }); }
  if (email) {
    try {
      if (mail.isConfigured()) {
        await mail.sendMail({
          to: email, subject: 'Your Starter Brain Report',
          text: 'Your Starter Brain Report is attached — what the brain built from your files, what it can already answer, and the gaps it found.',
          attachments: [{ filename: 'your-starter-brain-report.pdf', content: buf, contentType: 'application/pdf' }],
        });
      }
    } catch { /* the emailed copy is a bonus send; it never blocks or fails the download */ }
  }
  reply.header('Cache-Control', 'private, no-store');
  reply.header('Content-Disposition', 'attachment; filename="your-starter-brain-report.pdf"');
  return reply.type('application/pdf').send(buf);
}

const starterReportFor = (status, href) => (starterReportEnabled() ? { href, empty: starterBrainEmpty(status) } : null);

async function pageData(workspaceId, projectId) {
  const status = await SEARCH.brainStatus(workspaceId, { projectId });
  const sources = await SOURCES.listSources(workspaceId, { projectId });
  const documents = await DOCS.listDocuments(workspaceId, { projectId, status: null, limit: 100 });
  const collisions = await SEARCH.listCollisions(workspaceId, { projectId, status: 'open' });
  const jobs = await INGEST.listIngestJobs(workspaceId, { projectId, limit: 10 });
  // G-17: the Vault Sync section renders ONLY while BRAIN_VAULT_SYNC is on
  // (config.brainVaultSync) — flag off, the page is byte-identical to before.
  let vaultSync = null;
  if (config.brainVaultSync) {
    const { manifest } = await VAULT.buildVault(workspaceId, { projectId });
    const conflicts = await VAULT_CONFLICTS.listConflicts(workspaceId, { projectId });
    vaultSync = { file_count: manifest.file_count, vault_hash: manifest.vault_hash, conflicts };
  }
  return { status, sources, documents, collisions, jobs, vaultSync };
}

export function registerHarnessBrainRosRoutes(app, store) {
  async function owner(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!config.harness?.brain) return reply.code(404).send({ error: 'not_found' });
    if (!humanOwner(req.auth, req.packScope.workspaceId)) return reply.code(403).send({ error: 'owner_only' });
    if (req.query.project !== String(req.packScope.projectId) ||
        (req.body?.project != null && String(req.body.project) !== req.query.project)) return reply.code(404).send({ error: 'project_not_found' });
  }
  const base = (req) => '/ros/settings/brain?project=' + req.packScope.projectId;

  app.get('/ros/settings/brain', { preHandler: owner }, async (req, reply) => {
    const workspaceId = req.packScope.workspaceId;
    const projectId = req.packScope.projectId;
    const data = await pageData(workspaceId, projectId);
    const settingsData = await store.getSettingsData({ projectId });
    const shell = buildRosNativeShellLocals(req, settingsData, { projectId, classicHref: '/harness/brain?project=' + projectId, backHref: '/ros/settings/company?project=' + projectId, backLabel: 'Company settings' });
    return reply.view('ros/page-harness-brain.ejs', {
      ...shell, projectId, ...data,
      brainHtml: renderBrainPage({ ...data, projectId, base: '/ros/settings/brain', formStyle: 'action', starterReport: starterReportFor(data.status, '/ros/settings/brain/starter-report.pdf?project=' + projectId) }),
      error: req.query.error || null,
      notice: req.query.saved ? 'Saved.' : null,
    });
  });

  app.get('/ros/settings/brain/starter-report.pdf', { preHandler: owner }, async (req, reply) => {
    return sendStarterReport(reply, { workspaceId: req.packScope.workspaceId, projectId: req.packScope.projectId, email: req.auth?.user?.email || null });
  });

  app.post('/ros/settings/brain', { preHandler: owner }, async (req, reply) => {
    const workspaceId = req.packScope.workspaceId;
    const projectId = req.packScope.projectId;
    const body = req.body || {};
    try {
      const action = String(body.action || '');
      if (action === 'connect') {
        await SOURCES.connectSource(workspaceId, {
          projectId, type: body.type, name: body.name || '', scope: parseJson(body.scope_json) || {},
          mode: body.mode || 'snapshot', onRevoke: body.on_revoke || 'retain',
          consentBy: { user_id: req.packScope.userId, via: 'owner web action (ROS Brain screen)' },
        });
        return reply.redirect(base(req) + '&saved=1', 303);
      }
      if (action === 'revoke') {
        if (!await SOURCES.revokeSource(workspaceId, Number(body.source_id), { projectId, by: { user_id: req.packScope.userId } })) return reply.code(404).send({error: 'not_found'});
        return reply.redirect(base(req) + '&saved=1', 303);
      }
      if (action === 'mode') {
        if (!await SOURCES.updateSourceMode(workspaceId, Number(body.source_id), String(body.mode || 'snapshot'), { projectId, by: { user_id: req.packScope.userId } })) return reply.code(404).send({error: 'not_found'});
        return reply.redirect(base(req) + '&saved=1', 303);
      }
      if (action === 'pin') {
        if (!await SEARCH.pinDocument(workspaceId, Number(body.document_id), { projectId, by: { user_id: req.packScope.userId } })) return reply.code(404).send({error: 'not_found'});
        return reply.redirect(base(req) + '&saved=1', 303);
      }
      if (action === 'vault-resolve') {
        if (!config.brainVaultSync) return reply.code(404).send({ error: 'not_found' });
        const out = await VAULT_CONFLICTS.resolveConflict(workspaceId, Number(body.conflict_id), { projectId, resolution: String(body.resolution || ''), resolvedBy: `user:${req.packScope.userId}` });
        if (!out) return reply.code(404).send({ error: 'not_found' });
        return reply.redirect(base(req) + '&saved=1', 303);
      }
      if (action === 'ingest') {
        await INGEST.startIngest(workspaceId, { projectId, sourceId: Number(body.source_id), actor: { user_id: req.packScope.userId, kind: 'session' } });
        return reply.redirect(base(req) + '&saved=1', 303);
      }
      return reply.code(400).send({ error: 'unknown_action' });
    } catch (err) {
      if (err.code === 'not_found') return reply.code(404).send({ error: 'not_found' });
      return reply.redirect(base(req) + '&error=' + encodeURIComponent(err.message), 303);
    }
  });
}



export function registerHarnessBrainClassicRoutes(app) {
  app.get('/harness/brain', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness.brain);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const data = await pageData(scope.workspaceId, scope.projectId);
    const inner = renderBrainPage({ ...data, projectId: scope.projectId, base: '/harness/brain', starterReport: starterReportFor(data.status, '/harness/brain/starter-report.pdf?project=' + scope.projectId) });
    return reply.type('text/html').send(harnessPage(scope.projectId, 'The Brain', inner));
  });

  app.get('/harness/brain/starter-report.pdf', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness.brain);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    return sendStarterReport(reply, { workspaceId: scope.workspaceId, projectId: scope.projectId, email: scope.auth?.user?.email || null });
  });

  const act = (fn) => async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness.brain);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    try {
      if (await fn(scope, req.body || {}) === null) return reply.code(404).send({error: 'not_found'});
      return reply.redirect(`/harness/brain?project=${scope.projectId}`, 303);
    } catch (err) {
      return reply.code(409).type('text/html').send(harnessPage(scope.projectId, 'The Brain', `<p>${esc(err.message)}</p><p><a href="/harness/brain?project=${scope.projectId}">Back to the Brain</a></p>`));
    }
  };

  app.post('/harness/brain/connect', act(async (scope, body) => {
    await SOURCES.connectSource(scope.workspaceId, {
      projectId: scope.projectId, type: body.type, name: body.name || '', scope: parseJson(body.scope_json) || {},
      mode: body.mode || 'snapshot', onRevoke: body.on_revoke || 'retain',
      consentBy: { user_id: scope.userId, via: 'owner web action (Classic Brain screen)' },
    });
  }));
  app.post('/harness/brain/revoke', act(async (scope, body) => {
    return SOURCES.revokeSource(scope.workspaceId, Number(body.source_id), { projectId: scope.projectId, by: { user_id: scope.userId } });
  }));
  app.post('/harness/brain/mode', act(async (scope, body) => {
    return SOURCES.updateSourceMode(scope.workspaceId, Number(body.source_id), String(body.mode || 'snapshot'), { projectId: scope.projectId, by: { user_id: scope.userId } });
  }));
  app.post('/harness/brain/pin', act(async (scope, body) => {
    return SEARCH.pinDocument(scope.workspaceId, Number(body.document_id), { projectId: scope.projectId, by: { user_id: scope.userId } });
  }));
  app.post('/harness/brain/vault-resolve', act(async (scope, body) => {
    if (!config.brainVaultSync) return null;
    const out = await VAULT_CONFLICTS.resolveConflict(scope.workspaceId, Number(body.conflict_id), { projectId: scope.projectId, resolution: String(body.resolution || ''), resolvedBy: `user:${scope.userId}` });
    return out ? true : null;
  }));
}
