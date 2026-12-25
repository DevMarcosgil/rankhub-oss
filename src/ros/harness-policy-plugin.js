import { harnessPage, ownerPageScope } from './harness-page.js';
// Harness Wave 3 surfaces (flag HARNESS_POLICY, default off — nothing mounts while off):
//   ROS:     GET/POST /ros/settings/ai-permissions?project=N — the owner's "AI permissions"
//            screen: the policy in business language, per-role budget caps with month-to-date
//            bars, and the approval queue with approve/reject. Owner-only, like the
//            constitution screen — policy is signing authority.
//   Classic: GET /harness/ai-permissions?project=N — the same policy summary + editor in the
//            Classic shell; GET /harness/approvals?project=N + POST /harness/approvals/decide
//            — the approval queue.
// Decisions execute through src/harness/policy.js executeApproval, which re-enters the
// central dispatch exactly once; the requesting key can never decide its own action.
import { config } from '../config.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { directOwner } from '../launch/feature-panel.js';
import { getPolicy, savePolicy, roleBudgetStates, approverRouting, listApprovals, executeApproval, rejectApproval, decideApprovalsBulk, listDelegationGrants, createDelegationGrant, revokeDelegationGrant, delegationEnabled } from '../harness/policy.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (x) => (x == null ? 'no cap' : '$' + Number(x).toLocaleString('en-US'));

export function renderPolicySummary({ policy, roles, unroled, routing }) {
  const r = policy.record;
  const bars = (roles || []).map((s) => {
    const bar = s.cap_usd_month != null ? `<div style="background:#e5e7eb;height:8px;border-radius:4px;max-width:420px"><div style="background:${s.state === 'exhausted' ? '#b91c1c' : s.state === 'warn' ? '#d97706' : '#15803d'};height:8px;border-radius:4px;width:${Math.min(100, s.pct || 0)}%"></div></div>` : '';
    return `<li>${esc(s.package ? `${s.package.name} (${s.role_id})` : s.role_id)}: spent ${money(s.month_cost_usd)} this month${s.cap_usd_month != null ? ` of ${money(s.cap_usd_month)} (${s.pct}%)` : ''}${s.state === 'exhausted' ? ' — PAUSED' : s.state === 'warn' ? ' — near cap' : ''}${bar}</li>`;
  }).join('');
  return `<section class="ai-policy-panel"><h2>AI permissions (policy v${policy.version})</h2>
<p>Approver: ${esc(routing?.approver_name || 'workspace owner')}. Sends rule: ${esc(r.sends)} · approval threshold: ${money(r.approve_above_usd)} · daily send cap: ${r.daily_send_cap ?? 'none'}.</p>
<ul>
<li>Tier 0 — lookups: allowed, logged.</li>
<li>Tier 1 — drafts and internal notes: allowed, reversible.</li>
<li>Tier 2 — real changes under ${money(r.approve_above_usd)}: allowed when key, policy and run envelope agree.</li>
<li>Tier 3 — sends, payments, deletes, access changes, over-threshold: queued for the owner, never run on the AI's say-so.</li>
</ul>
<h3>Per-agent monthly budgets</h3><ul>${bars || '<li>No agent spend yet.</li>'}</ul>
${unroled ? `<p>Work with no agent role: ${unroled.entries} entries, ${money(unroled.cost_usd)} this month.</p>` : ''}
</section>`;
}

// FM4: the stored outcome is part of the tile. A failed item shows the
// handler's real reason (result_json.message), and a pending item that an
// owner already tried to decide shows the recorded refusal — never a bare
// "failed" and never a silent pending.
function resultLine(a) {
  const lines = [];
  if (a.delegated_decision) lines.push(`<p>Decided by your AI under delegation grant <b>${esc(a.delegated_decision.grant_label || a.delegated_decision.grant_id)}</b>${a.delegated_decision.instruction_ref ? ` — stands on: ${esc(a.delegated_decision.instruction_ref)}` : ''}</p>`);
  if (a.bulk_decision) lines.push(`<p>Decided in a bulk run (<b>${esc(a.bulk_decision.bulk_run_id)}</b>)</p>`);
  if (a.result?.message) lines.push(`<p>Result: ${esc(a.result.message)}</p>`);
  else if (a.status === 'failed' && a.result?.code) lines.push(`<p>Result: ${esc(a.result.code)}</p>`);
  const attempts = a.decision?.attempts;
  if (a.status === 'pending' && Array.isArray(attempts) && attempts.length) {
    const last = attempts[attempts.length - 1];
    lines.push(`<p>Last decision attempt refused: ${esc(last.message || last.code)}</p>`);
  }
  return lines.join('');
}

// Stage 5: the session strip — the queue's shape in one line above the items:
// how many wait against the attention budget, what expires within a day, and
// how the last 7 days actually ended (including items nobody decided).
export function renderApprovalSessionStrip(session) {
  if (!session) return '';
  const h = session.history_7d || {};
  const over = session.attention && !session.attention.within_cap;
  return `<p class="approval-session-strip${over ? ' ht-warn' : ''}"><b>Session:</b> ${session.pending_count} waiting (attention budget ${session.attention?.cap ?? 5}) · ${session.expiring_soon?.count ?? 0} expire within 4h · last 7 days: ${h.decided_total ?? 0} closed — ${h.by_status?.executed ?? 0} executed, ${h.by_status?.rejected ?? 0} rejected, ${h.expired_unacted ?? 0} expired unacted. No decision = the item expires and nothing runs.</p>`;
}

// ---- Approve all / Deny all (bulk decide, Dec 24, 2026) ----
// One renderer for both shells: the bar, the confirm modal and the client
// driver. The modal SNAPSHOTS the pending ids at page render (embedded as
// JSON below); opening it never re-reads the queue, and the run sends only
// the snapshot's ids — approvals that arrive later are never swept in.
// Tier 3 is excluded from the snapshot's decidable set and listed as
// excluded; policy.js refuses a Tier 3 id server-side even if one is
// forged into a request. The driver pages the snapshot in chunks of 20
// under one bulk_run_id (server cap is 50 per call), shows live progress,
// then lists failures with a Retry-failed-only button.
export const bulkSnapshotOf = (pending) => (pending || []).map((a) => ({
  id: Number(a.id), tool: a.tool, action: a.action || null, tier: Number(a.tier), expires_at: a.expires_at || null,
}));

const parseBulkIds = (v) => {
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') {
    try { const p = JSON.parse(v); if (Array.isArray(p)) return p; } catch { /* not JSON — comma split below */ }
    return v.split(',');
  }
  return [];
};

async function bulkDecideJson(workspaceId, body, auth, projectId) {
  try {
    const out = await decideApprovalsBulk(workspaceId, parseBulkIds(body.approval_ids), {
      decision: String(body.decision || ''), auth, projectId, bulkRunId: body.bulk_run_id || null,
    });
    return { status: 200, payload: { ok: true, ...out } };
  } catch (err) {
    const status = err.code === 'owner_only' ? 403
      : ['bulk_chunk_too_large', 'bulk_ids_required', 'bulk_decision_invalid'].includes(err.code) ? 400 : 422;
    return { status, payload: { ok: false, error: err.code || 'bulk_failed', message: err.message } };
  }
}

export function renderBulkDecideBar({ endpoint, snapshot }) {
  const items = Array.isArray(snapshot) ? snapshot : [];
  if (!items.length) return '';
  const decidable = items.filter((a) => Number(a.tier) < 3);
  const excluded = items.filter((a) => Number(a.tier) >= 3);
  const groups = new Map();
  for (const a of decidable) {
    const key = `${a.tool}${a.action ? ' · ' + a.action : ''} · Tier ${a.tier}`;
    groups.set(key, (groups.get(key) || 0) + 1);
  }
  const breakdown = [...groups.entries()].map(([k, n]) => `<li>${esc(k)} — ${n}</li>`).join('');
  const soonest = decidable.map((a) => a.expires_at).filter(Boolean).sort()[0] || null;
  const excludedLine = excluded.length
    ? `<p><b>Not in this run:</b> ${excluded.length} Tier 3 item${excluded.length === 1 ? '' : 's'} (${excluded.map((a) => `#${a.id} ${esc(a.tool)}`).join(', ')}) — Tier 3 is decided one by one, never in bulk.</p>`
    : '';
  const buttons = decidable.length ? `<p>
<button type="button" data-bulk-open-approve>Approve all (${decidable.length})</button>
<button type="button" data-bulk-open-deny>Deny all (${decidable.length})</button>
</p>` : '<p>Nothing here can be decided in bulk — everything waiting is Tier 3.</p>';
  const snapshotJson = JSON.stringify(items).replace(/<\//g, '<\\/');
  return `<section class="bulk-decide-panel" data-bulk-bar data-bulk-endpoint="${esc(endpoint)}">
<h3>Decide the whole queue</h3>
<p>${decidable.length} of ${items.length} waiting can be decided in bulk.${excluded.length ? ` ${excluded.length} Tier 3 item${excluded.length === 1 ? ' is' : 's are'} decided one by one — never in bulk.` : ''}</p>
${buttons}
<div class="bulk-modal" data-bulk-modal hidden>
<h3 data-bulk-title>Approve all — confirm</h3>
<p>This run decides exactly the snapshot below — approvals that arrive after this opens are not included.</p>
<ul>${breakdown || '<li>Nothing decidable in bulk.</li>'}</ul>
${soonest ? `<p>Soonest expiry: ${esc(soonest)}</p>` : ''}
${excludedLine}
<p data-bulk-progress hidden></p>
<div data-bulk-results></div>
<p>
<button type="button" data-bulk-confirm>Approve ${decidable.length} items</button>
<button type="button" data-bulk-retry hidden>Retry failed only</button>
<button type="button" data-bulk-close>Cancel</button>
</p>
</div>
<script type="application/json" data-bulk-snapshot>${snapshotJson}</script>
<script>
(function () {
  var snap = document.querySelector('script[data-bulk-snapshot]');
  var bar = document.querySelector('[data-bulk-bar]');
  var modal = document.querySelector('[data-bulk-modal]');
  if (!snap || !bar || !modal) return;
  var snapshot = [];
  try { snapshot = JSON.parse(snap.textContent || '[]'); } catch (e) { return; }
  var decidable = snapshot.filter(function (a) { return Number(a.tier) < 3; });
  if (!decidable.length) return;
  var endpoint = bar.getAttribute('data-bulk-endpoint');
  var decision = 'approve';
  var failedIds = [];
  function qs(sel) { return modal.querySelector(sel); }
  function csrfVal() { try { return typeof csrf === 'function' ? csrf() : ''; } catch (e) { return ''; } }
  function newRunId() { return 'bulk_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10); }
  function open(dec) {
    decision = dec; failedIds = [];
    qs('[data-bulk-title]').textContent = dec === 'approve' ? 'Approve all — confirm' : 'Deny all — confirm';
    qs('[data-bulk-confirm]').textContent = (dec === 'approve' ? 'Approve ' : 'Deny ') + decidable.length + ' items';
    qs('[data-bulk-progress]').hidden = true;
    qs('[data-bulk-results]').innerHTML = '';
    qs('[data-bulk-retry]').hidden = true;
    qs('[data-bulk-confirm]').hidden = false;
    modal.hidden = false;
  }
  var openA = bar.querySelector('[data-bulk-open-approve]');
  var openD = bar.querySelector('[data-bulk-open-deny]');
  if (openA) openA.addEventListener('click', function () { open('approve'); });
  if (openD) openD.addEventListener('click', function () { open('deny'); });
  qs('[data-bulk-close]').addEventListener('click', function () { modal.hidden = true; });
  qs('[data-bulk-confirm]').addEventListener('click', function () { startRun(decidable.map(function (a) { return a.id; })); });
  qs('[data-bulk-retry]').addEventListener('click', function () { if (failedIds.length) startRun(failedIds.slice()); });
  function startRun(ids) {
    var runId = newRunId();
    var total = ids.length, done = 0;
    var tally = { approved: 0, denied: 0, skipped: 0, refused: 0, failed: 0 };
    var failures = [];
    failedIds = [];
    var progress = qs('[data-bulk-progress]');
    var results = qs('[data-bulk-results]');
    qs('[data-bulk-confirm]').hidden = true;
    qs('[data-bulk-retry]').hidden = true;
    progress.hidden = false;
    results.innerHTML = '';
    function showProgress() { progress.textContent = 'Deciding… ' + done + ' of ' + total; }
    showProgress();
    var CHUNK = 20;
    function finish() {
      progress.textContent = 'Done — ' + tally.approved + ' approved · ' + tally.denied + ' denied · ' + tally.skipped + ' skipped · ' + tally.refused + ' refused · ' + tally.failed + ' failed (of ' + total + ').';
      results.innerHTML = '';
      if (failures.length) {
        var ul = document.createElement('ul');
        failures.forEach(function (f) { var li = document.createElement('li'); li.textContent = f; ul.appendChild(li); });
        results.appendChild(ul);
      }
      var p = document.createElement('p');
      var a = document.createElement('a');
      a.href = '#'; a.textContent = 'Reload the queue';
      a.addEventListener('click', function (ev) { ev.preventDefault(); location.reload(); });
      p.appendChild(a);
      results.appendChild(p);
      if (failedIds.length) {
        var retry = qs('[data-bulk-retry]');
        retry.textContent = 'Retry failed only (' + failedIds.length + ')';
        retry.hidden = false;
      }
    }
    function next(i) {
      if (i >= ids.length) { finish(); return; }
      var chunk = ids.slice(i, i + CHUNK);
      var body = new URLSearchParams();
      body.set('action', 'decide-bulk');
      body.set('decision', decision);
      body.set('bulk_run_id', runId);
      body.set('approval_ids', chunk.join(','));
      body.set('_csrf', csrfVal());
      fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() })
        .then(function (r) { return r.json(); })
        .then(function (out) {
          if (!out || !out.results) throw new Error((out && out.message) || 'Bulk decide failed.');
          out.results.forEach(function (r) {
            done++;
            if (tally[r.outcome] != null) tally[r.outcome]++;
            if (r.outcome === 'failed') { failedIds.push(r.id); failures.push('#' + r.id + ': ' + (r.reason || r.code || 'failed')); }
            if (r.outcome === 'refused') { failures.push('#' + r.id + ': ' + (r.reason || 'refused')); }
          });
          showProgress();
          next(i + CHUNK);
        })
        .catch(function (err) {
          chunk.forEach(function (id) { done++; tally.failed++; failedIds.push(id); failures.push('#' + id + ': ' + err.message); });
          showProgress();
          next(i + CHUNK);
        });
    }
    next(0);
  }
})();
</script>
</section>`;
}

export function renderApprovalsQueue(approvals, { decidePath, bulkEndpoint = null, bulkSnapshot = null }) {
  const bulkBar = bulkEndpoint && Array.isArray(bulkSnapshot) && bulkSnapshot.length
    ? renderBulkDecideBar({ endpoint: bulkEndpoint, snapshot: bulkSnapshot })
    : '';
  const rows = (approvals || []).map((a) => `<article><h3>#${a.id} — ${esc(a.tool)}${a.action ? ' · ' + esc(a.action) : ''} (Tier ${a.tier}) — ${esc(a.status)}</h3>
<ul>${(a.facts || []).map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
<p>Queued ${esc(a.created_at)} · expires ${esc(a.expires_at)} · ${esc(a.reason)}</p>${resultLine(a)}
<details><summary>Review exact action</summary><pre>${esc(JSON.stringify(a.payload, null, 2))}</pre></details>
${a.status === 'pending' ? `<form method="post" action="${decidePath}" style="display:inline"><input type="hidden" name="approval_id" value="${a.id}"><input type="hidden" name="review_hash" value="${esc(a.review_hash)}"><input type="hidden" name="decision" value="approve"><button type="submit">Approve &amp; run it</button></form>
<form method="post" action="${decidePath}" style="display:inline"><input type="hidden" name="approval_id" value="${a.id}"><input type="hidden" name="review_hash" value="${esc(a.review_hash)}"><input type="hidden" name="decision" value="reject"><button type="submit">Reject</button></form>` : ''}
</article>`).join('');
  return `<section class="ai-approvals-panel"><h2>AI approval queue</h2>${bulkBar}${rows || '<p>Nothing is waiting for a decision.</p>'}</section>`;
}

async function policyView(workspaceId) {
  const policy = await getPolicy(workspaceId);
  const { states, unroled } = await roleBudgetStates(workspaceId);
  const routing = await approverRouting(workspaceId);
  const grants = await listDelegationGrants(workspaceId);
  return { policy, roles: states, unroled, routing, grants, delegation_enabled: delegationEnabled() };
}

// The grant form (both shells post the same field names): one tool per grant,
// actions named explicitly — a wildcard would let a future action slip into a
// standing grant, and policy.js refuses it at creation.
function grantInputFromForm(body) {
  const actions = String(body.grant_actions || '').split(',').map((s) => s.trim()).filter(Boolean);
  const projects = String(body.grant_projects || '').split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
  return {
    label: body.grant_label || '',
    classes: body.grant_tool ? [{ tool: String(body.grant_tool).trim(), actions }] : [],
    project_ids: projects.length ? projects : null,
    max_amount_usd: body.grant_max_amount_usd === '' || body.grant_max_amount_usd == null ? null : Number(body.grant_max_amount_usd),
    instruction_ref: body.grant_instruction_ref || '',
    expires_at: body.grant_expires_at || null,
  };
}

export function renderDelegationGrants(grants, { enabled, path }) {
  const now = Date.now();
  const statusOf = (g) => (g.revoked_at ? 'Revoked' : (g.expires_at && new Date(g.expires_at).getTime() <= now ? 'Expired' : 'Active'));
  const rows = (grants || []).map((g) => {
    const classes = (g.classes || []).map((c) => `${esc(c.tool)}: ${esc((c.actions || []).join(', '))}`).join('<br>');
    return `<li><b>${esc(g.label)}</b> (${esc(g.id)}) — ${statusOf(g)}<br>${classes}<br>Projects: ${g.project_ids ? esc(g.project_ids.join(', ')) : 'all projects in this workspace'} · Cap: ${g.max_amount_usd == null ? 'none' : money(g.max_amount_usd)}<br>Stands on: ${esc(g.instruction_ref || '')}<br>Created ${esc(g.created_at || '')}${g.revoked_at ? ` · revoked ${esc(g.revoked_at)}` : ''}
${statusOf(g) === 'Active' ? `<form method="post" action="${path}" style="display:inline"><input type="hidden" name="action" value="revoke_grant"><input type="hidden" name="grant_id" value="${esc(g.id)}"><button type="submit">Revoke this grant</button></form>` : ''}</li>`;
  }).join('');
  return `<section class="ai-delegation-panel"><h2>Delegation grants — your AI can approve these for you</h2>
<p>${enabled ? 'Delegation is ON.' : 'Delegation is currently OFF — grants can be prepared, but no agent decision runs until delegation is enabled.'} A grant lets your AI approve queued actions of the named kinds, in the named projects, through the same approval record you would tap yourself. Sends, payments, deletes, gate overrides and policy changes can never be granted — they always wait for you. Revoking a grant stops it immediately.</p>
<ul>${rows || '<li>No grants yet.</li>'}</ul>
<h3>New grant</h3>
<form method="post" action="${path}">
<input type="hidden" name="action" value="create_grant">
<label>Label <input type="text" name="grant_label" required></label>
<label>Tool <input type="text" name="grant_tool" required></label>
<label>Actions (comma-separated) <input type="text" name="grant_actions" required></label>
<label>Project IDs (comma-separated, blank = all projects) <input type="text" name="grant_projects"></label>
<label>Max amount per action ($, blank = no cap) <input type="number" name="grant_max_amount_usd" min="0" step="1"></label>
<label>Your instruction this grant stands on <input type="text" name="grant_instruction_ref" required></label>
<label>Expires (optional) <input type="date" name="grant_expires_at"></label>
<button type="submit">Create grant</button>
</form></section>`;
}

function patchFromForm(body, roles) {
  const num = (v) => (v === '' || v == null ? null : Number(v));
  const patch = {
    sends: body.sends,
    approve_above_usd: num(body.approve_above_usd),
    daily_send_cap: num(body.daily_send_cap),
    approval_ttl_minutes: num(body.approval_ttl_minutes) || 1440,
    envelope_defaults: { max_calls: num(body.env_max_calls) || 500, max_cost_usd: num(body.env_max_cost_usd) },
    role_budgets: {},
  };
  if (body.quiet_start && body.quiet_end) patch.quiet_hours = { start: body.quiet_start, end: body.quiet_end, tz: body.quiet_tz || 'UTC' };
  else if (body.quiet_start !== undefined) patch.quiet_hours = null;
  for (const s of roles || []) {
    const v = body[`cap_${s.role_id}`];
    if (v !== undefined) patch.role_budgets[s.role_id] = { cap_usd_month: num(v) };
  }
  return patch;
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

export function registerHarnessPolicyRosRoutes(app, store) {
  async function owner(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    if (!config.harness?.policy) return reply.code(404).send({ error: 'not_found' });
    if (!directOwner(req.auth)) return reply.code(403).send({ error: 'owner_only' });
    if (req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }
  const base = (req) => '/ros/settings/ai-permissions?project=' + req.packScope.projectId;

  app.get('/ros/settings/ai-permissions', { preHandler: owner }, async (req, reply) => {
    const workspaceId = req.packScope.workspaceId;
    const projectId = req.packScope.projectId;
    const view = await policyView(workspaceId);
    const pending = await listApprovals(workspaceId, { status: 'pending', projectId, limit: 50 });
    const pendingAll = await listApprovals(workspaceId, { status: 'pending', projectId, limit: 200 });
    const recent = (await listApprovals(workspaceId, { projectId, limit: 50 })).filter((a) => a.status !== 'pending').slice(0, 10);
    const settings = await store.getSettingsData({ projectId });
    const shell = buildRosNativeShellLocals(req, settings, { projectId, classicHref: '/harness/ai-permissions?project=' + projectId, backHref: '/ros/settings/company?project=' + projectId, backLabel: 'Company settings' });
    return reply.view('ros/page-harness-policy.ejs', {
      ...shell, projectId, ...view, pending, recent,
      bulkBarHtml: renderBulkDecideBar({ endpoint: base(req), snapshot: bulkSnapshotOf(pendingAll) }),
      error: req.query.error || null,
      notice: req.query.saved ? 'Saved.' : req.query.decided ? `Approval #${req.query.decided} decided.` : null,
    });
  });

  app.post('/ros/settings/ai-permissions', { preHandler: owner }, async (req, reply) => {
    const workspaceId = req.packScope.workspaceId;
    const body = req.body || {};
    try {
      const action = String(body.action || '');
      if (action === 'decide-bulk') {
        // Approve all / Deny all — JSON in/out for the modal driver; the
        // owner preHandler above has already refused every non-owner.
        const { status, payload } = await bulkDecideJson(workspaceId, body, req.auth || req.session?.auth, req.packScope.projectId);
        return reply.code(status).send(payload);
      }
      if (action === 'save_policy') {
        const { states } = await roleBudgetStates(workspaceId);
        await savePolicy(workspaceId, patchFromForm(body, states), { userId: req.packScope.userId });
        return reply.redirect(base(req) + '&saved=1', 303);
      }
      if (action === 'approve' || action === 'reject') {
        const approval = await decide(req, req.packScope.projectId, action);
        return reply.redirect(base(req) + '&decided=' + approval.id, 303);
      }
      if (action === 'create_grant') {
        await createDelegationGrant(workspaceId, grantInputFromForm(body), { auth: req.auth || req.session?.auth });
        return reply.redirect(base(req) + '&saved=1', 303);
      }
      if (action === 'revoke_grant') {
        await revokeDelegationGrant(workspaceId, body.grant_id, { auth: req.auth || req.session?.auth });
        return reply.redirect(base(req) + '&saved=1', 303);
      }
      return reply.code(400).send({ error: 'unknown_action' });
    } catch (err) {
      // FM5: re-deciding an already-decided item is information, not an error.
      if (err.code === 'already_decided') return reply.redirect(base(req) + '&decided=' + Number(body.approval_id || 0), 303);
      return reply.redirect(base(req) + '&error=' + encodeURIComponent(err.message), 303);
    }
  });
}

export function renderPolicyEditor({ policy, roles, savePath, error = null, notice = null }) {
  const r = policy.record || {};
  const roleInputs = (roles || []).map((s) => `<label>${esc(s.package ? `${s.package.name} (${s.role_id})` : s.role_id)} monthly cap ($) <input type="number" name="cap_${esc(s.role_id)}" min="0" step="1" value="${esc(s.cap_usd_month ?? '')}" placeholder="Monthly cap $"></label>`).join('');
  return `<section class="ai-policy-editor-panel"><h2>Edit AI permissions</h2>
${error ? `<p role="alert" style="color:#b91c1c">${esc(error)}</p>` : ''}${notice ? `<p style="color:#15803d">${esc(notice)}</p>` : ''}
<form method="post" action="${savePath}">
<input type="hidden" name="action" value="save_policy">
<label>Sends <select name="sends">
  <option value="confirm" ${r.sends === 'confirm' ? 'selected' : ''}>Direct sends use normal checks. AI requests require owner approval.</option>
  <option value="draft_only" ${r.sends === 'draft_only' ? 'selected' : ''}>Draft only — every send waits for me</option>
  <option value="owner_queue" ${r.sends === 'owner_queue' ? 'selected' : ''}>Queue every send for my approval</option>
</select></label>
<label>Approve anything over ($) <input type="number" name="approve_above_usd" min="0" step="1" value="${esc(r.approve_above_usd ?? '')}"></label>
<label>Daily send cap (all channels, blank = none) <input type="number" name="daily_send_cap" min="1" step="1" value="${esc(r.daily_send_cap ?? '')}"></label>
<label>Approvals expire after (minutes) <input type="number" name="approval_ttl_minutes" min="5" step="5" value="${esc(r.approval_ttl_minutes ?? 1440)}"></label>
<label>Quiet hours start (HH:MM, blank = off) <input type="text" name="quiet_start" value="${esc(r.quiet_hours?.start || '')}" placeholder="21:00"></label>
<label>Quiet hours end <input type="text" name="quiet_end" value="${esc(r.quiet_hours?.end || '')}" placeholder="08:00"></label>
<label>Quiet hours time zone <input type="text" name="quiet_tz" value="${esc(r.quiet_hours?.tz || '')}" placeholder="America/New_York"></label>
<label>Run budget: max calls per run <input type="number" name="env_max_calls" min="1" step="1" value="${esc(r.envelope_defaults?.max_calls ?? '')}"></label>
<label>Run budget: max spend per run ($, blank = none) <input type="number" name="env_max_cost_usd" min="0" step="1" value="${esc(r.envelope_defaults?.max_cost_usd ?? '')}"></label>
${roleInputs ? `<h3>Per-agent monthly budget caps</h3>${roleInputs}` : ''}
<button type="submit">Save AI permissions</button>
</form></section>`;
}

export function registerHarnessPolicyClassicRoutes(app) {
  app.get('/harness/ai-permissions', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness.policy);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const view = await policyView(scope.workspaceId);
    const pending = await listApprovals(scope.workspaceId, { status: 'pending', projectId: scope.projectId, limit: 50 });
    const pendingAll = await listApprovals(scope.workspaceId, { status: 'pending', projectId: scope.projectId, limit: 200 });
    const inner = renderPolicySummary(view)
      + renderPolicyEditor({
        policy: view.policy, roles: view.roles,
        savePath: `/harness/ai-permissions?project=${scope.projectId}`,
        error: req.query?.error || null,
        notice: req.query?.saved ? 'Saved.' : null,
      })
      + renderApprovalsQueue(pending, { decidePath: `/harness/approvals/decide?project=${scope.projectId}`, bulkEndpoint: `/harness/approvals/decide-bulk?project=${scope.projectId}`, bulkSnapshot: bulkSnapshotOf(pendingAll) })
      + renderDelegationGrants(view.grants, { enabled: view.delegation_enabled, path: `/harness/ai-permissions?project=${scope.projectId}` })
      + `<p><a href="/harness/approvals?project=${scope.projectId}">Open the approval queue</a></p>`;
    return reply.type('text/html').send(harnessPage(scope.projectId, 'AI permissions', inner));
  });

  app.post('/harness/ai-permissions', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness.policy);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const body = req.body || {};
    const base = `/harness/ai-permissions?project=${scope.projectId}`;
    try {
      const action = String(body.action || 'save_policy');
      if (action === 'save_policy') {
        const { states } = await roleBudgetStates(scope.workspaceId);
        await savePolicy(scope.workspaceId, patchFromForm(body, states), { userId: scope.userId });
        return reply.redirect(base + '&saved=1', 303);
      }
      if (action === 'create_grant') {
        await createDelegationGrant(scope.workspaceId, grantInputFromForm(body), { auth: scope.auth });
        return reply.redirect(base + '&saved=1', 303);
      }
      if (action === 'revoke_grant') {
        await revokeDelegationGrant(scope.workspaceId, body.grant_id, { auth: scope.auth });
        return reply.redirect(base + '&saved=1', 303);
      }
      return reply.code(400).send({ error: 'unknown_action' });
    } catch (err) {
      return reply.redirect(base + '&error=' + encodeURIComponent(err.message), 303);
    }
  });

  app.get('/harness/approvals', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness.policy);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const approvals = await listApprovals(scope.workspaceId, { projectId: scope.projectId, limit: 50 });
    const pendingAll = await listApprovals(scope.workspaceId, { status: 'pending', projectId: scope.projectId, limit: 200 });
    return reply.type('text/html').send(harnessPage(scope.projectId, 'AI approval queue', renderApprovalsQueue(approvals, { decidePath: `/harness/approvals/decide?project=${scope.projectId}`, bulkEndpoint: `/harness/approvals/decide-bulk?project=${scope.projectId}`, bulkSnapshot: bulkSnapshotOf(pendingAll) })));
  });

  app.post('/harness/approvals/decide-bulk', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness.policy);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    // Approve all / Deny all — JSON in/out for the modal driver. ownerPageScope
    // has already refused every non-owner; policy.js refuses again.
    const { status, payload } = await bulkDecideJson(scope.workspaceId, req.body || {}, scope.auth || req.auth || req.session?.auth, scope.projectId);
    return reply.code(status).send(payload);
  });

  app.post('/harness/approvals/decide', async (req, reply) => {
    const scope = await ownerPageScope(req, config.harness.policy);
    if (!scope) return reply.code(404).send({ error: 'not_found' });
    const body = req.body || {};
    try {
      const approval = await decide(req, scope.projectId, body.decision);
      return reply.type('text/html').send(harnessPage(scope.projectId, 'AI approval queue', `<p>Approval #${approval.id}: ${esc(approval.status)}.</p><p><a href="/harness/approvals?project=${scope.projectId}">Back to the queue</a></p>`));
    } catch (err) {
      // FM5: an already-decided item answers 200 with its decided state and
      // outcome — a repeated click is the owner checking, not a conflict.
      if (err.code === 'already_decided') {
        return reply.type('text/html').send(harnessPage(scope.projectId, 'AI approval queue', `<p>${esc(err.message)}</p><p><a href="/harness/approvals?project=${scope.projectId}">Back to the queue</a></p>`));
      }
      return reply.code(409).type('text/html').send(harnessPage(scope.projectId, 'AI approval queue', `<p>${esc(err.message)}</p><p><a href="/harness/approvals?project=${scope.projectId}">Back to the queue</a></p>`));
    }
  });
}
