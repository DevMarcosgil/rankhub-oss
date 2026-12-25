import { harnessPage, ownerPageScope } from './harness-page.js';
// Both owner shells share the same controls and action dispatcher. Approval
// requires the displayed hash, the current project and an independent owner.
import { config } from '../config.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { humanOwner } from '../harness/approval-identity.js';
import { runTool } from '../api/tools.js';
import * as CT from '../harness/custom-tools.js';
import * as PKG from '../harness/packaging-io.js'; // Harness Wave 8d — package export/import panel
import { getApproval, listApprovals, executeApproval, rejectApproval } from '../harness/policy.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function renderCustomToolList(tools, { projectId, base = '', pausePath = null, resumePath = null, killPath = null, activatePath = null } = {}) {
  const rows = (tools || []).map((t) => {
    const v = t.active_version;
    const state = t.status === 'active' && v ? `active v${v.version_num} (Tier ${v.tier})` : t.status;
    const health = t.status === 'active' ? ` · health ${esc(t.health_status)}${t.last_error ? ` — ${esc(t.last_error)}` : ''}` : '';
    const acts = [];
    if (t.status === 'active') acts.push(`<form method="post" action="${pausePath || `${base}?project=${projectId}`}" style="display:inline"><input type="hidden" name="action" value="pause"><input type="hidden" name="tool_id" value="${t.id}"><button type="submit">Pause</button></form>`);
    if (t.status === 'paused') acts.push(`<form method="post" action="${resumePath || `${base}?project=${projectId}`}" style="display:inline"><input type="hidden" name="action" value="resume"><input type="hidden" name="tool_id" value="${t.id}"><button type="submit">Resume</button></form>`);
    if (t.status !== 'retired') {
      acts.push(`<form method="post" action="${activatePath || `${base}?project=${projectId}`}" style="display:inline"><input type="hidden" name="action" value="request_activation"><input type="hidden" name="tool_id" value="${t.id}"><button type="submit">Request activation</button></form>`);
      acts.push(`<form method="post" action="${killPath || `${base}?project=${projectId}`}" style="display:inline"><input type="hidden" name="action" value="kill"><input type="hidden" name="tool_id" value="${t.id}"><button type="submit">Retire</button></form>`);
    }
    return `<li><strong>${esc(t.title)}</strong> (custom/${esc(t.slug)}) — ${esc(t.description || '')}
<br><small>${esc(state)} · ${t.month_calls} call(s) this month, ${t.month_errors} error(s)${health}${t.last_called_at ? ` · last called ${esc(t.last_called_at)}` : ' · never called'}</small>
<a href="${base}?project=${projectId}&amp;edit=${t.id}">Edit / versions</a> ${acts.join(' ')}</li>`;
  }).join('');
  return `<section class="custom-tools-panel"><h2>Custom tools</h2>
<ul>${rows || '<li>No custom tools yet. Draft one below — it goes live only when its activation is approved.</li>'}</ul>
</section>`;
}

export function renderCustomToolEditor({ tool = null, projectId, savePath = null } = {}) {
  const head = tool?.versions?.[tool.versions.length - 1] || null;
  const v = head || {};
  const versions = (tool?.versions || []).map((x) => `<li>v${x.version_num} — ${esc(x.status)}${x.tier != null ? ` · Tier ${x.tier}` : ''} · hash ${esc(String(x.content_hash || '').slice(0, 16))}… · ${x.kind === 'code' ? `code (${String(x.code?.source || '').length} chars)` : esc(x.endpoint?.url || '')}
${tool.status === 'active' && x.status === 'approved' && x.id !== tool.active_version?.id ? `<form method="post" action="?project=${projectId}">
<input type="hidden" name="action" value="rollback"><input type="hidden" name="tool_id" value="${tool.id}">
<input type="hidden" name="version_id" value="${x.id}"><button type="submit">Restore approved v${x.version_num}</button></form>` : ''}</li>`).join('');
  return `<section class="custom-tool-editor-panel"><h2>${tool ? 'New version (draft)' : 'New custom tool'}</h2>
${versions ? `<h3>Versions</h3><ul>${versions}</ul>` : ''}
<form method="post" action="${savePath || `?project=${projectId}`}">
<input type="hidden" name="action" value="${tool ? 'update_tool' : 'define_tool'}">
${tool ? `<input type="hidden" name="tool_id" value="${tool.id}">` : `<label>Slug (custom/…) <input type="text" name="slug" placeholder="lead-pinger"></label>`}
<label>Title <input type="text" name="title" value="${esc(v.title || tool?.title || '')}"></label>
<label>Description (what the AI sees) <input type="text" name="description" value="${esc(v.description || tool?.description || '')}"></label>
<label>Kind
<select name="kind"><option value="endpoint"${v.kind !== 'code' ? ' selected' : ''}>Endpoint — the shop hosts the code, RankHub calls it</option><option value="code"${v.kind === 'code' ? ' selected' : ''}>Code — JavaScript runs in the RankHub sandbox (needs HARNESS_CUSTOM_CODE)</option></select></label>
<label>Code (JavaScript function body — it gets input, secrets and log(); return the result) — code kind only
<textarea name="code_source" rows="10">${esc(v.code?.source || '')}</textarea></label>
<label>Code secret references (comma-separated names of sealed secrets to inject as the secrets object) — code kind only
<input type="text" name="code_secret_refs" value="${esc((v.code?.secret_refs || []).join(', '))}"></label>
<label>Endpoint (fixed cost_usd per call, zero if free) {"url":"https://…","method":"POST","cost_usd":0,"auth":{"type":"bearer","secret_ref":"name"}})
<textarea name="endpoint_json" rows="3">${esc(v.endpoint ? JSON.stringify(v.endpoint) : '')}</textarea></label>
<label>Input schema (JSON Schema object)
<textarea name="input_schema_json" rows="4">${esc(v.input_schema ? JSON.stringify(v.input_schema) : '{"type":"object","properties":{}}')}</textarea></label>
<label>Flags (JSON: {"moves_money":false,"external_audience":false,"reversible":true})
<input type="text" name="flags_json" value="${esc(v.flags ? JSON.stringify({moves_money:v.flags.moves_money,external_audience:v.flags.external_audience,reversible:v.flags.reversible}) : '')}"></label>
<label>Declared class
<select name="declared_class"><option value="action"${v.declared_class === 'action' ? ' selected' : ''}>action</option><option value="read"${v.declared_class === 'read' ? ' selected' : ''}>read</option></select></label>
<label>Timeout ms (100–30000) <input type="number" name="timeout_ms" value="${v.timeout_ms ?? ''}"></label>
<button type="submit">Save draft</button>
</form></section>`;
}

export function renderCustomToolQueue(proposals, { decidePath }) {
  const rows = (proposals || []).map((a) => `<article><h3>#${a.id} — activate ${esc(a.entity_ref || a.tool)} (Tier ${a.tier}) — ${esc(a.status)}</h3>
<ul>${(a.facts || []).map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
<pre>${esc(JSON.stringify(a.payload?.args?.params,null,2))}</pre>
<p>Queued ${esc(a.created_at)} · expires ${esc(a.expires_at)} · ${esc(a.reason)}</p>
${a.status === 'pending' ? `<form method="post" action="${decidePath}" style="display:inline"><input type="hidden" name="approval_id" value="${a.id}"><input type="hidden" name="review_hash" value="${esc(a.review_hash)}"><input type="hidden" name="decision" value="approve"><button type="submit">Approve &amp; activate</button></form>
<form method="post" action="${decidePath}" style="display:inline"><input type="hidden" name="approval_id" value="${a.id}"><input type="hidden" name="review_hash" value="${esc(a.review_hash)}"><input type="hidden" name="decision" value="reject"><button type="submit">Reject</button></form>` : ''}
</article>`).join('');
  return `<section class="custom-tool-queue-panel"><h2>Activation queue</h2>${rows || '<p>No activations are waiting. Installing a tool is a Tier 3 act — requests land here with the definition facts, and only an owner decision activates the hashed version.</p>'}</section>`;
}

export function renderCustomToolAdmin({ secretRefs = [], grants = [], projectId, base = '' } = {}) {
  return `<section class="custom-tool-admin-panel"><h2>Secrets &amp; authoring</h2>
<p>Secret references on file: ${secretRefs.length ? esc(secretRefs.join(', ')) : 'none'} — values are sealed and never shown.</p>
<form method="post" action="${base}?project=${projectId}">
<input type="hidden" name="action" value="set_secret">
<label>Reference name <input type="text" name="secret_name"></label>
<label>Value <input type="password" name="secret_value" autocomplete="off"></label>
<button type="submit">Seal secret</button></form>
<p>Authoring grants (members who may draft tools): ${grants.length ? grants.map((g) => `user ${g.user_id}`).join(', ') : 'none — owner/admin only'}.</p>
<form method="post" action="${base}?project=${projectId}">
<input type="hidden" name="action" value="grant">
<label>Grant authoring to user id <input type="number" name="user_id"></label>
<button type="submit">Grant</button></form>
<form method="post" action="${base}?project=${projectId}">
<input type="hidden" name="action" value="revoke_grant">
<label>Revoke authoring for user id <input type="number" name="user_id"></label>
<button type="submit">Revoke</button></form>
<form method="post" action="${base}?project=${projectId}">
<input type="hidden" name="action" value="kill_all">
<button type="submit">Pause ALL custom tools (incident brake)</button></form>
</section>`;
}

// Harness Wave 8d — the package panel: a preview of exactly what an export
// contains (secret references by name, never a value), the export itself as
// copyable JSON, and the import form. Imported tools land as drafts in this
// workspace — nothing in a package is ever active on arrival.
export function renderPackagePanel(preview, { projectId, base = '', bundle = null } = {}) {
  const toolRows = (preview?.tools || []).map((t) => `<li><strong>custom/${esc(t.slug)}</strong> — ${esc(t.title)} · ${esc(t.kind)} · v${t.version_num} (${esc(t.version_status)}) · Tier ${t.tier} · hash ${esc(String(t.content_hash || '').slice(0, 16))}…${t.secret_refs.length ? ` · secret refs: ${esc(t.secret_refs.join(', '))}` : ''}</li>`).join('');
  const seatRows = (preview?.seats || []).map((s) => `<li>seat <strong>${esc(s.seat_email)}</strong> — profile fields: ${esc(s.fields.join(', ') || 'none')}</li>`).join('');
  return `<section class="custom-tool-package-panel"><h2>Package export / import</h2>
<p>A package is one file holding this workspace's custom-tool definitions${preview?.seats?.length ? ' and seat profiles' : ''} — the thing a customer can carry to another workspace. Secret <em>values</em> are never in a package; only the reference names travel, and the receiving workspace seals its own values under those names.</p>
<h3>What an export contains</h3>
<ul>${toolRows || '<li>No custom tools to export yet.</li>'}${seatRows}</ul>
${preview?.secret_refs?.length ? `<p>Secret references in this package: ${esc(preview.secret_refs.join(', '))} (names only).</p>` : ''}
<form method="post" action="${base}?project=${projectId}">
<input type="hidden" name="action" value="export_package">
<button type="submit">Build export package</button></form>
${bundle ? `<label>The package (copy it whole)<textarea rows="14" readonly>${esc(JSON.stringify(bundle, null, 2))}</textarea></label>` : ''}
<form method="post" action="${base}?project=${projectId}">
<input type="hidden" name="action" value="import_package">
<label>Import a package (paste the package JSON — tools land as drafts, seat profiles match members by email)
<textarea name="bundle_json" rows="8"></textarea></label>
<button type="submit">Import package</button></form>
</section>`;
}

async function activationQueue(workspaceId, projectId) {
  const all = await listApprovals(workspaceId, { projectId, limit: 100 });
  return all.filter((a) => a.tool === 'harness/custom-tools' && a.action === 'activate');
}

// Both shells use the same dispatcher as API and MCP. Never synthesize an
// owner from posted fields or from the original key creator.
async function handlePost(scope, body) {
  const {workspaceId,projectId,auth} = scope;
  if (body.decision) {
    const id = Number(body.approval_id);
    const reviewed = await getApproval(workspaceId,id);
    if (reviewed?.tool !== 'harness/custom-tools' || reviewed.action !== 'activate' || !['approve','reject'].includes(body.decision)) {
      throw Object.assign(new Error('Activation not found.'),{code:'not_found'});
    }
    const options = {auth,projectId,reviewHash:body.review_hash};
    if (body.decision === 'approve') await executeApproval(workspaceId,id,options);
    else await rejectApproval(workspaceId,id,options);
    return {decided:id};
  }
  if (body.action === 'export_package') {
    // A read, owner-gated by the page itself (like pageData's store reads):
    // the bundle is rendered back into this page, not redirected away.
    const bundle = await PKG.buildExport(workspaceId, {});
    return { bundle };
  }
  if (body.action === 'import_package') {
    const result = await runTool({auth,toolkit:'harness',slug:'custom-tools',args:{run:true,project:projectId,action:'package-import',params:{bundle:body.bundle_json}}});
    if (result.status >= 400 || result.body.state === 'error') {
      throw Object.assign(new Error(result.body.message || 'Import refused.'),{code:result.body.code || 'refused'});
    }
    const imp = result.body.imported || { tools: { imported: [] }, seats: { imported: [] } };
    return { importedCount: (imp.tools?.imported?.length || 0) + (imp.seats?.imported?.length || 0) };
  }
  const actions = new Map([['define_tool','define'],['update_tool','update'],['request_activation','activate'],
    ['set_secret','set-secret'],['kill_all','kill-all'],['revoke_grant','revoke-grant']]);
  const action = actions.get(body.action) || body.action;
  const params = {tool_id:body.tool_id,version_id:body.version_id,user_id:body.user_id};
  if (action === 'define' || action === 'update') Object.assign(params,{slug:body.slug,title:body.title,
    description:body.description,kind:body.kind === 'code' ? 'code' : 'endpoint',endpoint:body.endpoint_json,input_schema:body.input_schema_json,
    code:body.kind === 'code' ? JSON.stringify({source:String(body.code_source || ''),secret_refs:String(body.code_secret_refs || '').split(',').map((x) => x.trim()).filter(Boolean)}) : undefined,
    flags:body.flags_json,declared_class:body.declared_class,timeout_ms:body.timeout_ms});
  if (action === 'set-secret') Object.assign(params,{name:body.secret_name,value:body.secret_value});
  const result = await runTool({auth,toolkit:'harness',slug:'custom-tools',args:{run:true,project:projectId,action,params}});
  if (result.status >= 400 || result.body.state === 'error') {
    throw Object.assign(new Error(result.body.message || 'Request refused.'),{code:result.body.code || 'refused'});
  }
  return {saved:1};
}

function safeError(err) {
  if (err.code === 'self_approval_refused') return 'Another owner must approve this draft.';
  if (err.code === 'approval_changed') return 'Approval changed. Reload the page and review it again.';
  if (['invalid_definition','version_not_approved','slug_taken','vault_unavailable','not_found'].includes(err.code)) return err.message;
  return 'The request could not be completed. Check the tool, approval and owner permissions.';
}

async function pageData(scope, editId) {
  const tools = await CT.listTools(scope.workspaceId);
  const queue = await activationQueue(scope.workspaceId, scope.projectId);
  const secretRefs = (await CT.listSecretNames(scope.workspaceId)).map((s) => s.name);
  const grants = await CT.listGrants(scope.workspaceId);
  const editTool = editId ? await CT.getTool(scope.workspaceId, Number(editId)) : null;
  const pkgPreview = await PKG.previewExport(scope.workspaceId, {}).catch(() => null);
  return { tools, queue, secretRefs, grants, editTool, pkgPreview };
}

function renderPanels(data,projectId,base,{ bundle = null } = {}) {
  const path = base+'?project='+projectId;
  return '<p>Use an AI key or a teammate to draft a tool. A different person must approve a human-authored draft. Review the destination, data fields, access reference and fixed cost before activating.</p>'
    + renderCustomToolList(data.tools,{projectId,base})
    + renderCustomToolEditor({tool:data.editTool,projectId,savePath:path})
    + renderCustomToolQueue(data.queue,{decidePath:path})
    + renderCustomToolAdmin({secretRefs:data.secretRefs,grants:data.grants,projectId,base})
    + renderPackagePanel(data.pkgPreview,{projectId,base,bundle});
}

export function registerHarnessCustomToolsRosRoutes(app, store) {
  async function owner(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!config.harness?.customTools) return reply.code(404).send({ error: 'not_found' });
    if (!humanOwner(req.auth,req.packScope?.workspaceId)) return reply.code(403).send({ error: 'owner_only' });
    if (req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }
  const base = (req) => '/ros/settings/custom-tools?project=' + req.packScope.projectId;

  app.get('/ros/settings/custom-tools', { preHandler: owner }, async (req, reply) => {
    const scope = { workspaceId: req.packScope.workspaceId, projectId: req.packScope.projectId, auth:req.auth };
    const data = await pageData(scope, req.query.edit);
    const settingsData = await store.getSettingsData({ projectId: scope.projectId });
    const shell = buildRosNativeShellLocals(req, settingsData, { projectId: scope.projectId, classicHref: '/harness/custom-tools?project=' + scope.projectId, backHref: '/ros/settings/company?project=' + scope.projectId, backLabel: 'Company settings' });
    return reply.view('ros/page-harness-custom-tools.ejs', {
      ...shell, projectId:scope.projectId, panels:renderPanels(data,scope.projectId,'/ros/settings/custom-tools'),
      error: req.query.error || null,
      notice: req.query.saved ? 'Saved.' : req.query.decided ? `Activation #${req.query.decided} decided.` : req.query.imported != null ? `Imported ${req.query.imported} item(s) as drafts.` : null,
    });
  });

  app.post('/ros/settings/custom-tools', { preHandler: owner }, async (req, reply) => {
    const scope = { workspaceId: req.packScope.workspaceId, projectId: req.packScope.projectId, auth:req.auth };
    try {
      const out = await handlePost(scope, req.body || {});
      if (out.bundle) {
        const data = await pageData(scope, null);
        const settingsData = await store.getSettingsData({ projectId: scope.projectId });
        const shell = buildRosNativeShellLocals(req, settingsData, { projectId: scope.projectId, classicHref: '/harness/custom-tools?project=' + scope.projectId, backHref: '/ros/settings/company?project=' + scope.projectId, backLabel: 'Company settings' });
        return reply.view('ros/page-harness-custom-tools.ejs', {
          ...shell, projectId:scope.projectId, panels:renderPanels(data,scope.projectId,'/ros/settings/custom-tools',{ bundle: out.bundle }),
          error: null, notice: 'Package built — copy it from the Package export / import section below.',
        });
      }
      const qs = out.decided ? `&decided=${out.decided}` : out.importedCount != null ? `&imported=${out.importedCount}` : '&saved=1';
      return reply.redirect(base(req) + qs, 303);
    } catch (err) {
      return reply.redirect(base(req) + '&error=' + encodeURIComponent(safeError(err)), 303);
    }
  });
}



export function registerHarnessCustomToolsClassicRoutes(app) {
  const base = '/harness/custom-tools';
  app.get(base, async (req,reply) => {
    reply.header('Cache-Control','private, no-store');
    const scope = await ownerPageScope(req, config.harness.customTools);
    if (!scope) return reply.code(404).send({error:'not_found'});
    const data = await pageData(scope,req.query?.edit);
    return reply.type('text/html').send(harnessPage(scope.projectId, 'Custom tools',renderPanels(data,scope.projectId,base)));
  });
  app.post(base, async (req,reply) => {
    const scope = await ownerPageScope(req, config.harness.customTools);
    if (!scope) return reply.code(404).send({error:'not_found'});
    try {
      const out = await handlePost(scope,req.body || {});
      if (out.bundle) {
        const data = await pageData(scope, null);
        return reply.type('text/html').send(harnessPage(scope.projectId, 'Custom tools', '<p>Package built — copy it from the Package export / import section below.</p>' + renderPanels(data,scope.projectId,base,{ bundle: out.bundle })));
      }
      return reply.redirect(base+'?project='+scope.projectId,303);
    } catch (err) {
      return reply.code(409).type('text/html').send(harnessPage(scope.projectId, 'Custom tools','<p>'+esc(safeError(err))+'</p>'));
    }
  });
}
