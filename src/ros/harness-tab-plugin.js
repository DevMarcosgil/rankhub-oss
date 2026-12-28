import { harnessPage, ownerPageScope } from './harness-page.js';
// Harness Tab (flag HARNESS_TAB, default off — both shells 404 while off):
//   ROS:     GET /ros/harness?project=N (+ POST /ros/harness/{decide,keys,keys/:id/revoke,
//            keys/:id/harness,keys/master}) — the Harness home in the native shell.
//   Classic: GET /harness?project=N (+ the same POST sub-paths under /harness) — the
//            same home in the Classic shell.
// One page, one shared renderer, identical section coverage in both shells:
// status (chain + checkpoint + queue + flags), approvals, brief, work log,
// policy & budgets, AI API keys, SOPs, Brain, agent org. Every section renders
// the data src/harness/tab.js assembled from the wave surfaces themselves —
// no re-implemented math, no placeholder tiles, honest empty / not-enabled /
// not-checked states throughout.
//
// Actions reuse the existing machinery, never a parallel one:
//  - approvals decide through src/harness/policy.js executeApproval /
//    rejectApproval with a SESSION decider — the exact owner path both
//    existing approvals UIs call; an API key can never reach these POSTs
//    (session-only scope below), so a relayed approval still counts for nothing.
//  - keys are created/revoked/edited through src/api/keys.js — the one key
//    store behind Classic /settings/api-keys and ROS /ros/settings/api-mcp.
//    The secret renders once, in the creation response only.
//  - Brain connect stays the owner's consent flow on the Brain screens; the
//    tab's Brain section renders that same screen's renderer with its forms
//    pointed at the existing Brain routes, plus a search box on brain_search.
import { config } from '../config.js';
import { one } from '../db.js';
import { buildRosNativeShellLocals } from './ros-native-shell.js';
import { directOwner } from '../launch/feature-panel.js';
import { assembleTab, tabEnabled } from '../harness/tab.js';
import { activeControls, changeControl, controlChoices, requireControlOwner } from '../harness/controls.js';
import { runtimeKeyReady } from '../api/keys.js';
import { recentRuns } from '../harness/run-panel.js';
import { goalsEnabled, goalPanel } from '../harness/goals.js';
import { handleGoal, renderGoalPanel, exportLog } from '../harness/goal-panel.js';
import { chatPanelState } from '../harness/chat.js';
import { renderChatPanel, handleChatTurn } from '../harness/chat-panel.js';
import { humanOwner } from '../harness/approval-identity.js';
import { runPlan } from '../harness/planner.js';
import { plannerStyles, renderPlanner } from '../harness/planner-view.js';
import { executeApproval, rejectApproval } from '../harness/policy.js';
import { createKey, createMasterKey, revokeKey, updateKeyHarness, keysEnabled, composeKeyScopes, presetScopes, keyTemplate, parseSpendLimit, parseKeyScopes } from '../api/keys.js';
import { saveSeatProfile, bindKeyToSeat, seatsEnabled } from '../harness/seats.js'; // Harness Wave 8c (HARNESS_SEATS)
import { can, SCOPES } from '../security.js';
import { renderPolicySummary, renderApprovalsQueue, renderApprovalSessionStrip } from './harness-policy-plugin.js';
import { renderAiActivityPanel } from './harness-worklog-plugin.js';
import { renderSopList } from './harness-sops-plugin.js';
import { renderBrainPage } from './harness-brain-plugin.js';
import { routinesInboxEnabled, ackFinding, replyFindingToTask, runProjectRoutineSweep } from '../harness/routines-inbox.js';
import { takeOverRun, completeTakeoverStep, handBackRun } from '../harness/takeover.js';
import { renderBridgeTabCard } from './harness-bridge-plugin.js';
import { verifyRecentOutcomes } from '../harness/verify.js';
import { runDetectors } from '../harness/detectors.js';
import { createInstruction, cancelInstruction } from '../harness/money-out.js';
import { writeEntry } from '../harness/worklog.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (x) => (x == null ? '—' : '$' + Number(x).toLocaleString('en-US', { maximumFractionDigits: 2 }));
const moneyCents = (c) => (c == null ? '—' : '$' + (Number(c) / 100).toFixed(2));
const day = (v) => (v ? String(v).slice(0, 10) : '—');

const TAB_CSS = `<style>
.harness-tab{max-width:1060px;margin:0 auto;padding:8px 4px 48px}
.harness-tab .ht-head{display:flex;flex-wrap:wrap;align-items:baseline;gap:10px 18px;margin:6px 0 4px}
.harness-tab .ht-head h1{font-size:26px;margin:0}
.harness-tab .ht-switch{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0 14px}
.harness-tab .ht-switch a{display:inline-flex;align-items:center;min-height:44px;box-sizing:border-box;padding:4px 12px;border:1px solid #d6d3cd;border-radius:999px;text-decoration:none;font-size:13px;color:inherit}
.harness-tab .ht-switch a[aria-current="page"]{background:#1c1917;color:#fbbf24;border-color:#1c1917;font-weight:600}
.harness-tab .ht-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:14px}
.harness-tab section.ht-card{border:1px solid #e7e5e4;border-radius:12px;padding:16px 18px;margin:0 0 14px;background:var(--ht-card,#fff)}
.harness-tab section.ht-card>h2{margin:0 0 8px;font-size:18px}
.harness-tab .ht-stat{display:flex;gap:22px;flex-wrap:wrap}
.harness-tab .ht-stat div b{display:block;font-size:20px}
.harness-tab .ht-stat div span{font-size:12px;opacity:.75;text-transform:uppercase;letter-spacing:.04em}
.harness-tab .ht-ok{color:#15803d;font-weight:600}.harness-tab .ht-bad{color:#b91c1c;font-weight:600}.harness-tab .ht-warn{color:#d97706;font-weight:600}
.harness-tab .ht-bar{background:#e5e7eb;height:8px;border-radius:4px;max-width:420px;margin:4px 0 8px}
.harness-tab .ht-bar i{display:block;height:8px;border-radius:4px;background:#15803d}
.harness-tab .ht-bar i.warn{background:#d97706}.harness-tab .ht-bar i.exhausted{background:#b91c1c}
.harness-tab table.ht{border-collapse:collapse;width:100%;font-size:14px}
.harness-tab table.ht td,.harness-tab table.ht th{padding:5px 8px;border-bottom:1px solid #eee;text-align:left;vertical-align:top}
.harness-tab .ht-secret{border:2px solid #d97706;border-radius:10px;padding:12px 14px;margin:0 0 14px;background:#fffbeb}
.harness-tab .ht-secret code{font-size:15px;word-break:break-all}
.harness-tab .ht-err{border:1px solid #b91c1c;color:#b91c1c;border-radius:8px;padding:8px 12px}
.harness-tab .ht-note{border:1px solid #15803d;color:#14532d;border-radius:8px;padding:8px 12px}
.harness-tab label{display:block;margin:6px 0;font-size:14px}
.harness-tab input[type=text],.harness-tab input[type=number],.harness-tab select{padding:5px 8px;border:1px solid #d6d3cd;border-radius:6px}
.harness-tab .ht-checks{display:flex;flex-wrap:wrap;gap:4px 14px}
.harness-tab .ht-checks label{display:inline-flex;gap:5px;align-items:center;margin:2px 0}
.harness-tab details.ht-more{margin-top:8px}
.harness-tab .ht-muted{opacity:.75;font-size:13px}
.harness-tab .ht-controls form{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin:8px 0}
.harness-tab .ht-controls button{min-height:44px;padding:8px 14px;border:1px solid #aaa;border-radius:8px;cursor:pointer}
.harness-tab .ht-controls button[value=stop]{background:#991b1b;color:white;border-color:#991b1b}
.harness-tab #ai-goal{overflow-wrap:anywhere}
.harness-tab #ai-goal :is(input:not([type=checkbox]),textarea,select,button){font:inherit;max-width:100%;min-height:44px;padding:8px 12px;box-sizing:border-box;border-radius:8px;border:1px solid #aaa}
.harness-tab #ai-goal :is(input:not([type=checkbox]),textarea,select){display:block;font-size:16px;margin:4px 0 10px}
.harness-tab #ai-goal button{cursor:pointer}
.harness-tab #ai-goal button:is([value=connect],[value=submit]){background:#19594e;color:#fff;border-color:#19594e;font-weight:600}
.harness-tab #ai-chat{overflow-wrap:anywhere}
.harness-tab #ai-chat :is(textarea,button){font:inherit;max-width:100%;min-height:44px;padding:8px 12px;box-sizing:border-box;border-radius:8px;border:1px solid #aaa}
.harness-tab #ai-chat textarea{display:block;font-size:16px;margin:4px 0 10px}
.harness-tab #ai-chat button{cursor:pointer;background:#19594e;color:#fff;border-color:#19594e;font-weight:600}
.harness-tab #ai-chat .ht-turn{margin:8px 0;padding:8px 12px;border-radius:8px;background:#f5f5f4}
.harness-tab #ai-chat .ht-chip{display:inline-block;margin:2px 4px 2px 0;padding:2px 8px;border-radius:999px;border:1px solid #d6d3cd;font-size:12px}
.harness-tab #ai-goal summary{cursor:pointer;font-weight:600}
@media(max-width:700px){
  .harness-tab .ht-grid{grid-template-columns:minmax(0,1fr)}
  .harness-tab :is(section,td,form,label){min-width:0;overflow-wrap:anywhere}
  .harness-tab :is(input,select,button){box-sizing:border-box;max-width:100%}
  .harness-tab :is(table.ht,.ai-activity-panel table,tbody,tr,td){display:block;width:100%;box-sizing:border-box}
  .harness-tab thead{position:absolute;clip-path:inset(50%);height:1px;width:1px;overflow:hidden}
  .harness-tab tr{padding:10px 0;border-bottom:1px solid #d6d3cd}
  .harness-tab table tr td{white-space:normal;padding:4px 0;border:0}
  .harness-tab td[data-field]::before{content:attr(data-field) "  ";display:inline-block;font-weight:600;min-width:78px}
}
${plannerStyles}
</style>`;

function notEnabled(title, wave) {
  return `<section class="ht-card"><h2>${esc(title)}</h2><p>${esc(wave)} is not enabled for this workspace yet, so there is nothing to show here — this section turns on with its own flag, independently of the Harness tab.</p></section>`;
}
function notChecked(title) {
  return `<section class="ht-card"><h2>${esc(title)}</h2><p>This section could not be read just now, so it shows “not checked” rather than a guessed state. The underlying screen is linked from the sections below.</p></section>`;
}
function sectionOr(sec, title, wave, render) {
  if (!sec) return notChecked(title);
  if (!sec.available) return sec.reason === 'not_enabled' ? notEnabled(title, wave) : notChecked(title);
  return render(sec);
}

// ---------------------------------------------------------------- sections
function renderStatus(tab) {
  const s = tab.status || {};
  const archive=s.chain?.external;
  const external=process.env.HARNESS_ANCHOR==='1'
    ? `<div><b class="${archive?.state==='verified'?'ht-ok':'ht-warn'}">${esc(archive?.state||'Not checked')}</b><span>External archive ${esc(archive?.checkpoint_date)}${archive?.head_sequence_no?' · through entry '+esc(archive.head_sequence_no):''}</span></div>`:'';
  const chain = s.chain
    ? (s.chain.ok ? `<div><b class="ht-ok">Verified</b><span>Work-log chain · ${s.chain.entries ?? '—'} entries${s.chain.verified_from ? ` · verified since checkpoint #${s.chain.verified_from} + ${s.chain.verified_entries ?? 0} new entries` : ''}</span></div>`
      : `<div><b class="ht-bad">FAILED</b><span>Work-log chain${s.chain.at_sequence_no ? ` at entry ${s.chain.at_sequence_no}` : ''}${s.chain.reason ? ` · ${esc(s.chain.reason)}` : ''}</span></div>`)
    : `<div><b>Not checked</b><span>Work-log chain</span></div>`;
  const cp = s.checkpoint
    ? `<div><b class="${s.checkpoint.valid ? 'ht-ok' : 'ht-bad'}">${s.checkpoint.valid ? 'Signed' : 'Signature invalid'}</b><span>Checkpoint ${esc(s.checkpoint.date)}${s.checkpoint.is_today ? ' · today' : ''} · head ${s.checkpoint.head_sequence_no}</span></div>`
    : `<div><b>None yet</b><span>Daily checkpoint</span></div>`;
  const queue = s.queue
    ? `<div><b>${s.queue.queued} queued</b><span>Project queue · ${s.queue.running} running · ${s.queue.failed} failed</span></div>`
    : `<div><b>Not checked</b><span>Background queue</span></div>`;
  const pending = s.pending_approvals == null
    ? `<div><b>—</b><span>Approvals waiting</span></div>`
    : `<div><b class="${s.pending_approvals ? 'ht-warn' : ''}">${s.pending_approvals}</b><span>Approvals waiting</span></div>`;
  const unreadRoutines = tab.flags?.routines
    ? (s.unread_routines == null
      ? `<div><b>—</b><span>Unread routines</span></div>`
      : `<div><b class="${s.unread_routines ? 'ht-warn' : 'ht-ok'}">${s.unread_routines}</b><span>Unread routines</span></div>`)
    : '';
  const flagLine = Object.entries(tab.flags).map(([k, v]) => `${esc(k)} ${v ? 'on' : 'off'}`).join(' · ');
  return `<section class="ht-card"><h2>Harness status</h2>
<div class="ht-stat">${chain}${cp}${external}${queue}${pending}${unreadRoutines}</div>
<p class="ht-muted">Waves: ${flagLine}. Every figure on this page is read live from the harness itself — a state that cannot be read says “not checked”, never a guessed green.</p>
</section>`;
}

export function renderRoutinesSection(tab, ctx) {
  if (!tab.flags?.routines) return '';
  const sec = tab.routines;
  if (!sec?.available) return notChecked('Routines inbox');
  const actionUrl = `${ctx.tabBase}/routines?project=${ctx.projectId}`;
  const counts = sec.counts || { unread: 0, acked: 0, done: 0, resolved: 0 };
  const pf = sec.preflight || { summary: { total: 0, ready: 0, warn: 0, blocked: 0 }, routines: [] };
  const pfRows = (pf.routines || []).map((r) => {
    const cls = r.status === 'blocked' ? 'ht-bad' : r.status === 'warn' ? 'ht-warn' : 'ht-ok';
    const detail = (r.checks || []).map((c) => `${c.key}: ${c.detail}`).join(' · ');
    return `<li><span class="${cls}">${esc(r.status.toUpperCase())}</span> <strong>${esc(r.routine_id ? `${r.routine_id} · ${r.name}` : r.name)}</strong> (${esc(r.cadence)})<br><span class="ht-muted">${esc(detail)}</span></li>`;
  }).join('');

  const items = (sec.findings || []).map((f) => {
    const sevCls = ['urgent', 'error'].includes(f.severity) ? 'ht-bad' : f.severity === 'warn' ? 'ht-warn' : 'ht-muted';
    const taskBadge = f.task_id ? ` · <span class="ht-ok">Task #${f.task_id} created</span>` : '';
    const statusBadge = f.unread ? '<span class="ht-warn">UNREAD</span>' : `<span class="ht-muted">${esc(f.status)}</span>`;
    return `<li style="margin:10px 0;padding-bottom:8px;border-bottom:1px solid #eee">
      ${statusBadge} · <span class="${sevCls}">${esc(f.severity)}</span> · <strong>${esc(f.routine_name)}</strong>${taskBadge}<br>
      ${esc(f.title)}
      ${f.reply_note ? `<div class="ht-muted">Reply: ${esc(f.reply_note)}</div>` : ''}
      <div style="margin-top:6px;display:flex;flex-wrap:wrap;gap:8px;align-items:center">
        ${f.status !== 'acked' ? `<form method="post" action="${actionUrl}" style="display:inline"><input type="hidden" name="routine_action" value="ack"><input type="hidden" name="finding_id" value="${f.id}"><button type="submit">Acknowledge</button></form>` : ''}
        ${f.status !== 'done' ? `<form method="post" action="${actionUrl}" style="display:inline"><input type="hidden" name="routine_action" value="done"><input type="hidden" name="finding_id" value="${f.id}"><button type="submit">Mark done</button></form>` : ''}
        <details style="display:inline-block"><summary>Reply → Create task</summary>
          <form method="post" action="${actionUrl}" style="margin-top:6px">
            <input type="hidden" name="routine_action" value="reply_task">
            <input type="hidden" name="finding_id" value="${f.id}">
            <label>Follow-up task <input type="text" name="reply_text" placeholder="Call customer and send quote" required></label>
            <label>Due date <input type="text" name="due_date" placeholder="YYYY-MM-DD"></label>
            <label>Priority <select name="priority"><option value="normal">normal</option><option value="high">high</option><option value="low">low</option></select></label>
            <button type="submit">Create task &amp; mark done</button>
          </form>
        </details>
      </div>
    </li>`;
  }).join('');

  return `<section class="ht-card"><h2>Routines inbox</h2>
<p>Standing daily and weekly scans inspect this project’s records and queue findings here without sending anything externally. Reply to any finding to convert it into a linked CRM follow-up task.</p>
<div class="ht-stat">
  <div><b class="${counts.unread ? 'ht-warn' : 'ht-ok'}">${counts.unread}</b><span>Unread</span></div>
  <div><b>${counts.acked}</b><span>Acknowledged</span></div>
  <div><b>${counts.done}</b><span>Done</span></div>
  <div><b class="${pf.summary.blocked ? 'ht-bad' : 'ht-ok'}">${pf.summary.ready}/${pf.summary.total}</b><span>Routines preflight ready</span></div>
</div>
<form method="post" action="${actionUrl}" style="margin:10px 0">
  <input type="hidden" name="routine_action" value="scan">
  <button type="submit">Run routine sweep now</button>
</form>
<details class="ht-more"><summary>Preflight readiness (${pf.summary.ready} ready · ${pf.summary.warn} warnings · ${pf.summary.blocked} blocked)</summary><ul>${pfRows}</ul></details>
${items ? `<ul>${items}</ul>` : '<p>Inbox clear — no open routine findings for this project.</p>'}
</section>`;
}

function renderWorklogSection(sec, ctx) {
  const verifyForm = ctx.owner
    ? `<form method="post" action="${ctx.tabBase}/ops?project=${ctx.projectId}" style="margin:10px 0"><input type="hidden" name="ops_action" value="verify_outcomes"><button type="submit">Verify recent outcomes</button> <span class="ht-muted">Re-reads affected records and appends chained Stage 2 verification entries without altering originals.</span></form>`
    : '';
  return `<section class="ht-card">${renderAiActivityPanel(sec.panel)}${verifyForm}</section>`;
}

export function renderDetectorsSection(tab, ctx) {
  if (!tab.flags?.detectors) return '';
  const sec = tab.detectors;
  if (!sec?.available) return notChecked('Detector suite');
  const opsUrl = `${ctx.tabBase}/ops?project=${ctx.projectId}`;
  const findings = sec.findings || [];
  const t = sec.thresholds || {};
  const rows = findings.map((f) => {
    const cls = f.severity === 'warn' ? 'ht-warn' : 'ht-muted';
    const fixText = f.fix ? ` · Next step: <code>${esc(f.fix.tool)}</code> (${esc(f.fix.label)})` : (f.note ? ` · ${esc(f.note)}` : '');
    return `<li><span class="${cls}">${esc(f.detector)}</span> — ${esc(f.message)}${fixText}</li>`;
  }).join('');
  return `<section class="ht-card" id="harness-detectors"><h2>Detector suite</h2>
<p>Always-on deterministic checks for stale Needs Bid jobs (${esc(t.stale_needs_bid_days ?? 14)}d), aging draft estimates (${esc(t.draft_estimate_days ?? 7)}d), open A/R past ${esc(t.open_ar_days ?? 60)}d, approvals expiring within ${esc(t.approval_expiry_hours ?? 4)}h, open Brain conflicts, and duplicate open payouts. Detectors report — they never auto-mutate.</p>
<div class="ht-stat">
  <div><b class="${findings.length ? 'ht-warn' : 'ht-ok'}">${findings.length}</b><span>Active findings</span></div>
  <div><b>${Object.keys(sec.by_detector || {}).length}</b><span>Triggered detectors</span></div>
</div>
${ctx.owner ? `<form method="post" action="${opsUrl}" style="margin:10px 0"><input type="hidden" name="ops_action" value="run_detectors"><button type="submit">Run &amp; log detector sweep</button></form>` : ''}
${rows ? `<ul>${rows}</ul>` : '<p>All six detectors clear for this project.</p>'}
</section>`;
}

export function renderPayoutsSection(tab, ctx) {
  if (!tab.flags?.moneyOut) return '';
  const sec = tab.payouts;
  if (!sec?.available) return notChecked('Money-out instructions');
  const opsUrl = `${ctx.tabBase}/ops?project=${ctx.projectId}`;
  const cal = sec.calendar || { total_open_cents: 0, approved_ready_cents: 0, weeks: [], unscheduled: { count: 0, total_cents: 0 }, rail_state: 'not_connected' };
  const weeksHtml = (cal.weeks || []).map((w) =>
    `<li>Week of <strong>${esc(w.week_of)}</strong>: ${w.count} instruction(s) · ${moneyCents(w.total_cents)} total (${moneyCents(w.ready_cents)} approved ready)</li>`
  ).join('');
  const rows = (sec.instructions || []).map((inst) => {
    const canCancel = ctx.owner && ['draft', 'approved_ready'].includes(inst.status);
    const cancelBtn = canCancel
      ? `<form method="post" action="${opsUrl}" style="display:inline"><input type="hidden" name="ops_action" value="cancel_payout"><input type="hidden" name="instruction_id" value="${inst.id}"><button type="submit">Cancel</button></form>`
      : '';
    return `<tr><td>#${inst.id}</td><td>${esc(inst.payee)}</td><td>${moneyCents(inst.amount_cents)}</td><td>${esc(inst.method)}</td><td>${day(inst.due_date)}</td><td>${esc(inst.status)}</td><td>${esc(inst.rail_state)}</td><td>${cancelBtn}</td></tr>`;
  }).join('');
  const createForm = ctx.owner ? `<details class="ht-more"><summary>Record a money-out instruction</summary>
<form method="post" action="${opsUrl}" style="margin-top:8px">
  <input type="hidden" name="ops_action" value="create_payout">
  <label>Payee <input type="text" name="payee" required maxlength="200" placeholder="ABC Roofing Supply"></label>
  <label>Amount (USD) <input type="number" name="amount" step="0.01" min="0.01" required placeholder="425.50"></label>
  <label>Method <select name="method"><option value="ach">ACH</option><option value="check">Check</option><option value="card">Card</option><option value="wire">Wire</option><option value="other">Other</option></select></label>
  <label>Due date <input type="text" name="due_date" placeholder="YYYY-MM-DD"></label>
  <label>Job ID (optional) <input type="number" name="job_id" min="1"></label>
  <label>Memo <input type="text" name="memo" maxlength="400"></label>
  <button type="submit">Save payout instruction</button>
</form></details>` : '';
  return `<section class="ht-card" id="harness-payouts"><h2>Money-out instructions</h2>
<p>Intended payments out with duplicate-bill protection and a 56-day cash-out forecast. Rail state: <code>${esc(cal.rail_state || 'not_connected')}</code> — no payment rail is wired, so no money moves automatically.</p>
<div class="ht-stat">
  <div><b>${moneyCents(cal.total_open_cents)}</b><span>Total open</span></div>
  <div><b>${moneyCents(cal.approved_ready_cents)}</b><span>Approved ready</span></div>
  <div><b>${(cal.weeks || []).length}</b><span>Scheduled weeks</span></div>
  <div><b>${cal.unscheduled?.count ?? 0}</b><span>Unscheduled</span></div>
</div>
${weeksHtml ? `<h3>56-day cash-out calendar</h3><ul>${weeksHtml}</ul>` : ''}
${rows ? `<table class="ht-table"><thead><tr><th>ID</th><th>Payee</th><th>Amount</th><th>Method</th><th>Due</th><th>Status</th><th>Rail</th><th></th></tr></thead><tbody>${rows}</tbody></table>` : '<p>No payout instructions recorded for this project.</p>'}
${createForm}
</section>`;
}

export function renderFieldCaptureSection(tab, ctx) {
  if (!tab.flags?.fieldCapture) return '';
  const sec = tab.fieldCapture;
  if (!sec?.available) return notChecked('Field capture sync');
  const rows = (sec.captures || []).map((c) =>
    `<tr><td>${esc(day(c.created_at))}</td><td>${esc(c.kind)}</td><td>${esc(c.status)}</td><td><code>${esc(String(c.client_uuid || '').slice(0, 12))}…</code></td><td>${c.job_id ? `#${c.job_id}` : '—'}</td><td>${esc(c.lang || 'en')}</td></tr>`
  ).join('');
  return `<section class="ht-card" id="harness-field-capture"><h2>Field capture sync</h2>
<p>Exactly-once offline crew capture ledger (photos, Job Log notes, and SMS lead threads synced via <code>harness_field_capture</code> with bilingual receipts).</p>
${rows ? `<table class="ht-table"><thead><tr><th>Synced</th><th>Kind</th><th>Status</th><th>Client UUID</th><th>Job</th><th>Lang</th></tr></thead><tbody>${rows}</tbody></table>` : '<p>No offline crew captures synced for this project yet.</p>'}
</section>`;
}

function renderBrief(sec) {
  if (!sec?.available) return sec?.reason === 'not_enabled' ? notEnabled('The brief', 'The Brief (Wave 1)') : notChecked('The brief');
  const b = sec.brief;
  const c = b.constitution || {};
  const st = b.state || {};
  const fmtAttention = (n) => {
    if (typeof n === 'string') return n;
    if (n?.label || n?.title) return n.label || n.title;
    if (n?.job_code) {
      const who = n.company ? ` · ${n.company}` : '';
      const price = Number.isFinite(n.price_cents) ? ` (${money(n.price_cents / 100)})` : ' (unpriced)';
      const age = Number.isFinite(n.age_days) ? ` · ${n.age_days}d old` : '';
      return `${n.job_code}${who} — Needs bid${price}${age}`;
    }
    return JSON.stringify(n);
  };
  const needs = (st.needs_attention || []).map((n) => `<li>${esc(fmtAttention(n))}</li>`).join('');
  const since = b.since_last_here?.available
    ? `<h3>Since you were last here</h3><ul>${b.since_last_here.entries.map((e) => `<li>${esc(e.tool)} — ${esc(e.state)} · ${esc(e.summary || '')}</li>`).join('') || '<li>Nothing recorded.</li>'}</ul>`
    : '';
  return `<section class="ht-card"><h2>The brief — what the AI wakes up to</h2>
<p>${esc(b.header)}</p>
<div class="ht-stat">
<div><b>${st.open_jobs ?? '—'}</b><span>Open jobs</span></div>
<div><b>${st.jobs_by_status?.['Needs Bid'] ?? 0}</b><span>Waiting on bids</span></div>
<div><b>${money(st.money ? st.money.open_ar_cents / 100 : null)}</b><span>Open A/R</span></div>
<div><b>v${esc(c.version ?? '—')}</b><span>Constitution${c.source === 'seed' ? ' · seeded, not yet owner-confirmed' : ''}</span></div>
</div>
${needs ? `<h3>Needs attention</h3><ul>${needs}</ul>` : ''}
${since}
${(c.standing_rules || []).length ? `<h3>Standing rules</h3><ul>${c.standing_rules.map((r) => `<li>${esc(typeof r === 'string' ? r : JSON.stringify(r))}</li>`).join('')}</ul>` : ''}
</section>`;
}

function grantable(choices) {
  return (choices||[]).filter(t=>t.kind==='tool' && !['harness/goal','crm/email-out'].includes(t.target)).map(t=>t.target);
}
function renderKeys(sec, ctx) {
  if (!sec?.available) return notChecked('AI API keys');
  const strict=config.harness.runtime;
  const rows = (sec.keys || []).map((k) => {
    const p = parseKeyScopes(k.scopes);
    const scopeBits = [
      p.label ? `label “${esc(p.label)}”` : null,
      p.role ? `role ${esc(p.role)}` : null,
      p.profile ? `profile ${esc(p.profile)}` : null,
      p.toolkits?.length ? 'Toolkits · '+p.toolkits.map(esc).join(', ') : p.tools.length ? null : 'all toolkits',
      p.tools.length ? 'Tools · '+p.tools.map(esc).join(', ') : null,
      p.projects?.length ? 'Projects · '+p.projects.join(', ') : null,
      k.max_spend_usd_month!=null?'Monthly limit · '+money(k.max_spend_usd_month):null,
    ].filter(Boolean).join(' · ');
    const activity = k.log_last_activity_at ? `last activity ${day(k.log_last_activity_at)} · ${money(k.log_month_spend_usd || 0)} this month (work log)`
      : k.last_used_at ? `last used ${day(k.last_used_at)}${k.last_used_via ? ' · ' + esc(k.last_used_via) : ''} · ${money(k.month_spend_usd || 0)} this month`
        : 'never used';
    const status = k.revoked_at ? '<span class="ht-bad">revoked</span>' : k.idle_blocked ? '<span class="ht-warn">idle-blocked</span>' :
      strict && !runtimeKeyReady(k) ? '<span class="ht-warn">Blocked in runtime. Issue a scoped key with a budget.</span>' : '<span class="ht-ok">active</span>';
    const harnessForm = sec.keysEnabled && !k.revoked_at ? `<details class="ht-more"><summary>Harness scope</summary>
<form method="post" action="${ctx.keysBase}/${k.id}/harness?project=${ctx.projectId}">
<label>Agent label <input type="text" name="agent_label" value="${esc(p.label || '')}"></label>
<label>Profile <input type="text" name="profile" value="${esc(p.profile || '')}" placeholder="blank = workspace default"></label>
<input type="hidden" name="toolkits_present" value="1">
<div class="ht-checks">${sec.toolkitOptions.map((t) => `<label><input type="checkbox" name="toolkits" value="${esc(t.key)}" ${(p.toolkits || []).includes(t.key) ? 'checked' : ''}> ${esc(t.title)}</label>`).join('')}</div>
<input type="hidden" name="projects_present" value="1">
<div class="ht-checks"><span>Projects (none ticked = all):</span>${(sec.projectOptions || []).map((pr) => `<label><input type="checkbox" name="projects" value="${pr.id}" ${(p.projects || []).includes(Number(pr.id)) ? 'checked' : ''}> ${esc(pr.name)}</label>`).join('')}</div>
<button type="submit">Save harness scope</button></form></details>` : '';
    const revokeForm = k.revoked_at ? '' : `<form method="post" action="${ctx.keysBase}/${k.id}/revoke?project=${ctx.projectId}" style="display:inline"><button type="submit">Revoke</button></form>`;
    return `<tr><td><strong>${esc(k.name)}</strong>${k.is_master ? ' · MASTER' : ''}<br><span class="ht-muted">${esc(k.prefix)}… · ${scopeBits}</span>${harnessForm}</td>
<td data-field="Created">${day(k.created_at)}${k.expires_at ? `<br><span class="ht-muted">expires ${day(k.expires_at)}</span>` : ''}</td>
<td data-field="Activity">${activity}</td><td data-field="Status">${status} ${revokeForm}</td></tr>`;
  }).join('');
  const created = ctx.justCreated ? `<div class="ht-secret"><strong>New key — copy it now. It is shown once and never again:</strong><br><code>${esc(ctx.justCreated)}</code></div>` : '';
  return `<section class="ht-card"><h2>AI API keys</h2>
<p>The keys an AI uses to act as this business. Same key store as Settings → API &amp; MCP — creating, scoping and revoking work identically everywhere. A key's secret is shown once, at creation.</p>
${created}
<table class="ht"><thead><tr><th>Key</th><th>Created</th><th>Activity</th><th>Status</th></tr></thead><tbody>${rows || '<tr><td colspan="4">No API keys yet. Create the first one below.</td></tr>'}</tbody></table>
<details class="ht-more"><summary>Create a key</summary>
<form method="post" action="${ctx.keysBase}?project=${ctx.projectId}">
<label>Name <input type="text" name="name" placeholder="Muse — main" required></label>
<div class="ht-checks"><span>May:</span>${SCOPES.map((s) => `<label><input type="checkbox" name="scopes" value="${s}" ${s === 'read' ? 'checked' : ''}> ${s}</label>`).join('')}</div>
${sec.keysEnabled ? `<label>Preset <select name="preset"><option value="">Custom scopes</option><option value="read-only-ai">Read-only AI (look, never change)</option></select></label>
<label>Agent label <input type="text" name="agent_label" placeholder="Shown in the work log"></label>
<label>Role <input type="text" name="role" placeholder="e.g. estimator — budget caps key off this"></label>
<label>Profile <input type="text" name="profile" placeholder="blank = workspace default"></label>
${strict?`<label>Individual tools <select multiple size="6" name="tools" style="width:100%">${grantable(ctx.choices).map(k=>`<option value="${esc(k)}">${esc(k)}</option>`).join('')}</select></label>
<p class="ht-muted">Include harness/brief for writes. A toolkit grants all its tools, including future additions. Leave toolkits unchecked to grant individual tools only.</p>`:''}
<div class="ht-checks"><span>${strict?'Entire toolkits':'Toolkits (none ticked = all):'}</span>${sec.toolkitOptions.map((t) => `<label><input type="checkbox" name="toolkits" value="${esc(t.key)}"> ${esc(t.title)}</label>`).join('')}</div>
<div class="ht-checks"><span>Projects (none ticked = all):</span>${(sec.projectOptions || []).map((pr) => `<label><input type="checkbox" name="projects" value="${pr.id}"> ${esc(pr.name)}</label>`).join('')}</div>` : ''}
<label>Expires in (days) <input type="number" name="expires_days" value="90" min="1" max="365"></label>
<label>Monthly spend cap ($) <input type="text" name="max_spend_usd_month" ${strict?'required inputmode="decimal" placeholder="0 for free only"':'placeholder="blank = none"'}></label>
<button type="submit">Create key</button></form>
${strict?'':`<form method="post" action="${ctx.keysBase}/master?project=${ctx.projectId}" style="margin-top:10px">
<label>Master key name <input type="text" name="name" placeholder="Master key"></label>
<button type="submit">Create / rotate the master key</button>
<span class="ht-muted">Owner only. A master key carries every scope and can act in any workspace you own; creating one revokes the previous.</span></form>`}
</details>
</section>`;
}

// Harness Wave 8c: the Seats section. The tab pages are owner/admin surfaces
// in both shells, so the forms here may set ceilings; the store still
// enforces narrow-only on every save (a posture past the ceiling in the same
// form is refused and logged — the ceiling field must move first or together).
function seatEntriesFromForm(body, prefix) {
  const toolkits = [].concat(body?.[`${prefix}_toolkits`] || []).map(String).filter(Boolean);
  const tools = String(body?.[`${prefix}_tools`] || '').split(',').map((s) => s.trim()).filter(Boolean)
    .map((s) => (s.startsWith('tool:') ? s : `tool:${s}`));
  return [...toolkits.map((k) => `toolkit:${k}`), ...tools];
}
function collectionsFromForm(v) {
  const s = String(v ?? '').trim();
  if (!s) return null; // blank = unrestricted
  if (s.toLowerCase() === 'none') return []; // 'none' = an explicit empty set
  return s.split(',').map((x) => x.trim()).filter(Boolean);
}
function renderSeats(sec, tab, ctx) {
  if (!sec?.available) return sec?.reason === 'not_enabled' ? notEnabled('Seats', 'Seat Profiles (Wave 8c)') : notChecked('Seats');
  const allKeys = (tab.keys?.keys || []).filter((k) => !k.revoked_at);
  const rows = (sec.seats || []).map((s) => {
    const p = s.profile || {};
    const bound = (s.bound_keys || []).map((k) => `${esc(k.name)} (${esc(k.prefix)}…)`).join(', ') || 'none';
    const postureBoxes = sec.toolkitOptions.map((t) => `<label><input type="checkbox" name="posture_toolkits" value="${esc(t.key)}" ${(p.posture || []).includes(`toolkit:${t.key}`) ? 'checked' : ''}> ${esc(t.title)}</label>`).join('');
    const ceilingBoxes = sec.toolkitOptions.map((t) => `<label><input type="checkbox" name="ceiling_toolkits" value="${esc(t.key)}" ${(p.posture_ceiling || []).includes(`toolkit:${t.key}`) ? 'checked' : ''}> ${esc(t.title)}</label>`).join('');
    const toolEntries = (list) => (list || []).filter((e) => e.startsWith('tool:')).map((e) => e.slice(5)).join(', ');
    const bindOptions = allKeys.map((k) => `<option value="${k.id}">${esc(k.name)} (${esc(k.prefix)}…)</option>`).join('');
    return `<tr><td><strong>${esc(s.name || s.email)}</strong><br><span class="ht-muted">${esc(s.email)} · ${esc(s.role)}</span>
<details class="ht-more"><summary>Seat profile</summary>
<form method="post" action="${ctx.seatsBase}/${s.user_id}?project=${ctx.projectId}">
<label>Preference note <input type="text" name="note" value="${esc(p.note || '')}" maxlength="500" placeholder="What this seat's AI should know"></label>
<label>Brief profile <select name="profile_name"><option value="">— workspace default —</option>${['guided', 'standard', 'lean'].map((n) => `<option value="${n}" ${p.profile_name === n ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
<label>Default project <select name="default_project_id"><option value="">— none —</option>${tab.projects.map((pr) => `<option value="${pr.id}" ${p.default_project_id === pr.id ? 'selected' : ''}>${esc(pr.name)}</option>`).join('')}</select></label>
<label>Default agent role <input type="text" name="default_role_id" value="${esc(p.default_role_id || '')}" placeholder="e.g. estimator"></label>
<label><input type="checkbox" name="posture_active" value="1" ${p.posture ? 'checked' : ''}> Toolkit posture narrows this seat's keys (never widens):</label><div class="ht-checks">${postureBoxes}</div>
<label>Extra tool grants <input type="text" name="posture_tools" value="${esc(toolEntries(p.posture))}" placeholder="toolkit/slug, comma-separated"></label>
<label><input type="checkbox" name="ceiling_active" value="1" ${p.posture_ceiling ? 'checked' : ''}> Owner-set ceiling (the widest this posture may ever go):</label><div class="ht-checks">${ceilingBoxes}</div>
<label>Ceiling tool grants <input type="text" name="ceiling_tools" value="${esc(toolEntries(p.posture_ceiling))}" placeholder="toolkit/slug, comma-separated"></label>
<label>Brain collections <input type="text" name="brain_collections" value="${esc((p.brain_collections || []).join(', '))}" placeholder="blank = all · 'none' = none"></label>
<label>SOP collections <input type="text" name="sop_collections" value="${esc((p.sop_collections || []).join(', '))}" placeholder="blank = all · 'none' = none"></label>
<label>Theme accent (internal only) <input type="text" name="theme_accent" value="${esc(p.theme?.accent || '')}" placeholder="#1f3a5f"></label>
<label><input type="checkbox" name="theme_dark" value="1" ${p.theme?.dark ? 'checked' : ''}> Dark internal theme</label>
<label>Tab lead section <input type="text" name="landing_lead" value="${esc(p.landing?.lead || '')}" placeholder="e.g. sops"></label>
<button type="submit">Save seat profile</button></form>
<form method="post" action="${ctx.seatsBase}/bind?project=${ctx.projectId}" style="margin-top:8px">
<input type="hidden" name="user_id" value="${s.user_id}">
<label>Bind a key to this seat <select name="key_id">${bindOptions}</select></label>
<button type="submit">Bind key</button></form></details></td>
<td>${p.posture ? esc(p.posture.join(', ')) : '<span class="ht-muted">no narrowing</span>'}</td>
<td>${esc(bound)}</td></tr>`;
  }).join('');
  return `<section class="ht-card"><h2>Seats</h2>
<p>Each member login's harness shape. A seat's posture intersects with its keys' allowlists at dispatch — it can only narrow. Collections a seat may not see are absent from its lists, not error-walled. Themes are internal only; customers always see the workspace brand.</p>
<table class="ht"><thead><tr><th>Seat</th><th>Posture</th><th>Bound keys</th></tr></thead><tbody>${rows || '<tr><td colspan="3">No seats yet.</td></tr>'}</tbody></table>
</section>`;
}

function renderOrg(sec, ctx) {
  if (!sec?.available) return sec?.reason === 'not_enabled' ? notEnabled('Agent org', 'Agent Org (Wave 7)') : notChecked('Agent org');
  const org = sec.org || {};
  const pkgLabel = (c) => {
    const label = esc(c.name || c.package_name || `Package ${c.id}`);
    return ctx?.agentsHref && ctx?.projectId && c.id
      ? `<a href="${esc(ctx.agentsHref)}/${esc(c.id)}?project=${esc(ctx.projectId)}">${label}</a>`
      : label;
  };
  const groups = Object.entries(org.byLifecycle || {}).filter(([, v]) => v.length)
    .map(([state, cards]) => `<h3>${esc(state)} (${cards.length})</h3><ul>${cards.map((c) => `<li><strong>${pkgLabel(c)}</strong>${c.role ? ` — ${esc(c.role)}` : ''}${c.hire_count != null ? ` · ${c.hire_count} hire(s)` : ''}</li>`).join('')}</ul>`).join('');
  const bars = (sec.rollup?.roles || []).map((r) => {
    const pct = r.cap_usd_month ? Math.min(100, Math.round((Number(r.month_cost_usd || 0) / Number(r.cap_usd_month)) * 100)) : null;
    const state = r.state || (pct == null ? 'ok' : pct >= 100 ? 'exhausted' : pct >= 80 ? 'warn' : 'ok');
    return `<li><strong>${esc(r.role_id || 'role')}</strong>: ${money(r.month_cost_usd)} this month${r.cap_usd_month != null ? ` of ${money(r.cap_usd_month)}${pct != null ? ` (${pct}%)` : ''}` : ' · no cap set'}${state === 'exhausted' ? ' — PAUSED' : state === 'warn' ? ' — near cap' : ''} · ${r.posture?.verified_entries ?? 0} verified / ${r.posture?.not_checked_entries ?? 0} not-checked entries
${pct != null ? `<div class="ht-bar"><i class="${state}" style="width:${pct}%"></i></div>` : ''}</li>`;
  }).join('');
  const unroled = sec.rollup?.unroled ? `<p>Work with no agent role: ${sec.rollup.unroled.entries} entries, ${money(sec.rollup.unroled.month_cost_usd)} this month.</p>` : '';
  const hires = (org.byProject || []).map((p) => `<li>${esc(p.project_name || `Project ${p.project_id}`)}: ${p.hires.map((h) => `${esc(h.package_name || `Package ${h.package_id}`)} (${esc(h.status)})`).join(', ')}</li>`).join('');
  const heart = (sec.heartbeat?.lines || []).map((l) => `<li><strong>${esc(l.label)}</strong> — ${esc(l.status)}${l.detail ? ` · ${esc(l.detail)}` : ''}${l.at ? ` · ${esc(l.at)}` : ''}</li>`).join('');
  return `<section class="ht-card"><h2>Agent org</h2>
${groups || '<p>No agent packages yet. Save one in the Agent Library and hire it into a project.</p>'}
${hires ? `<h3>Hires by project</h3><ul>${hires}</ul>` : ''}
<h3>Per-role budgets</h3><ul>${bars || '<li>No role spend yet.</li>'}</ul>${unroled}
${heart ? `<h3>Heartbeat</h3><ul>${heart}</ul>` : '<h3>Heartbeat</h3><p>Not checked.</p>'}
<p class="ht-muted">Totals: ${org.totals?.packages ?? '—'} packages · ${org.totals?.hires ?? '—'} hires. Hiring is a Tier 3 owner act — it starts from the Agent Library, with the permissions preview shown before anything is hired.</p>
</section>`;
}

function renderBrain(sec, ctx) {
  if (!sec?.available) return sec?.reason === 'not_enabled' ? notEnabled('The Brain', 'The Brain (Wave 6)') : notChecked('The Brain');
  const hits = sec.search ? (sec.search.results.length
    ? `<h3>Search: “${esc(sec.search.query)}”</h3><ul>${sec.search.results.map((r) => `<li><strong>${esc(r.provenance?.title || r.heading || `Document ${r.document_id}`)}</strong>${r.provenance?.source_type ? ` — ${esc(r.provenance.source_type)}` : ''}${r.locator ? ` · ${esc(r.locator)}` : ''}<br><span class="ht-muted">${esc(String(r.text || '').slice(0, 220))}</span></li>`).join('')}</ul>`
    : `<h3>Search: “${esc(sec.search.query)}”</h3><p>No matches. The Brain answers only from what it holds — it does not invent.</p>`) : '';
  return `<section class="ht-card"><h2>Search the Brain</h2>
<form method="get" action="${ctx.tabBase}"><input type="hidden" name="project" value="${ctx.projectId}">
<label>Search the Brain <input type="text" name="brain_q" value="${esc(ctx.brainQuery || '')}" placeholder="TPO pricing, warranty terms…"></label>
<button type="submit">Search</button></form>
${hits}
</section>
${renderBrainPage({ status: sec.status, sources: sec.sources, documents: sec.documents, collisions: sec.collisions, jobs: sec.jobs, projectId: ctx.projectId, base: ctx.brainBase, formStyle: ctx.brainFormStyle })}`;
}

export function renderRecentRuns(runs, ctx) {
  if (runs === undefined) return '';
  const actionUrl = ctx?.tabBase && ctx?.projectId ? `${esc(ctx.tabBase)}/takeover?project=${esc(ctx.projectId)}` : null;
  const entries = runs?.map(run => {
    let status = run.status;
    if (!run.managed && ['completed','reported'].includes(status)) status = 'Reported by caller · unverified';
    if (run.managed && status === 'completed') status = run.total > 0 && run.verified === run.total ? 'Verified complete' : 'Missing verification';
    const progress = run.managed ? run.verified + ' of ' + run.total + ' verified' : run.reported + ' of ' + run.total + ' reported · 0 verified';
    const details = [...run.approvals, ...run.resources];
    let takeoverHtml = '';
    if (run.takeover_state === 'human_control') {
      const stepForm = actionUrl && run.open_steps > 0 ? `<form method="post" action="${actionUrl}" style="display:flex;gap:8px;flex-wrap:wrap;margin:6px 0">
        <input type="hidden" name="takeover_action" value="complete_step">
        <input type="hidden" name="run_id" value="${esc(run.id)}">
        <input type="text" name="note" placeholder="What you completed on this step" style="min-width:220px">
        <button type="submit">Record human step</button>
      </form>` : '';
      const handbackForm = actionUrl ? `<form method="post" action="${actionUrl}" style="display:flex;gap:8px;flex-wrap:wrap;margin:6px 0">
        <input type="hidden" name="takeover_action" value="handback">
        <input type="hidden" name="run_id" value="${esc(run.id)}">
        <select name="gate">
          <option value="approve_each_action" selected>Approve each AI action after hand-back</option>
          <option value="policy_default">Resume workspace policy defaults</option>
        </select>
        <input type="text" name="note" placeholder="Hand-back instructions (optional)" style="min-width:200px">
        <button type="submit">Hand back to AI</button>
      </form>` : '';
      takeoverHtml = `<div style="margin-top:6px"><span class="ht-warn">Human control active</span>${run.takeover_note ? ` · ${esc(run.takeover_note)}` : ''}${stepForm}${handbackForm}</div>`;
    } else if (['running', 'waiting'].includes(run.status)) {
      const handedNote = run.takeover_state === 'handed_back'
        ? `<div class="ht-muted">Handed back to AI (${run.handback_gate === 'approve_each_action' ? 'approve-each-action gate active' : 'workspace policy default'}).</div>`
        : '';
      const takeForm = actionUrl ? `<form method="post" action="${actionUrl}" style="display:flex;gap:8px;flex-wrap:wrap;margin:6px 0">
        <input type="hidden" name="takeover_action" value="takeover">
        <input type="hidden" name="run_id" value="${esc(run.id)}">
        <input type="text" name="note" placeholder="Why you are stepping in (optional)" style="min-width:220px">
        <button type="submit">Take over</button>
      </form>` : '';
      takeoverHtml = `${handedNote}${takeForm}`;
    }
    return `<li style="overflow-wrap:anywhere;margin:10px 0">
      <strong>#${esc(run.id)} · ${esc(run.title)}</strong><br>
      ${run.managed ? 'Managed' : 'Manual'} · ${esc(status)} · ${esc(progress)}${run.blocked ? ' · ' + run.blocked + ' blocked' : ''}
      ${run.reason ? `<div class="ht-warn">${esc(run.reason)}</div>` : ''}
      ${details.length ? `<div>${details.map(esc).join(' · ')}</div>` : ''}
      ${takeoverHtml}
    </li>`;
  }).join('');
  return `<section class="ht-card"><h2>Recent delegated work</h2>${entries ? `<ul>${entries}</ul>` :
    runs === null ? '<p>Run status unavailable. Refresh before retrying any work.</p>' : '<p>No delegated work in this project yet.</p>'}</section>`;
}

async function ownerPanels(auth, projectId, search, { setupOnly = false } = {}) {
  if (!humanOwner(auth, auth?.workspace?.id)) return {};
  if (setupOnly) return { owner: true };
  if (!config.harness.runtime) {
    const runs = config.harness.delegate ? await recentRuns(auth, projectId).catch(() => null) : undefined;
    return { runs, owner: true };
  }
  const [controls, choices, runs, goals, chat] = await Promise.all([
    activeControls(auth, projectId).catch(() => null),
    controlChoices(auth, projectId).catch(() => null),
    config.harness.delegate ? recentRuns(auth, projectId).catch(() => null) : undefined,
    goalsEnabled() ? goalPanel(auth,projectId,search).catch(()=>null) : undefined,
    chatPanelState(auth, projectId).catch(() => null),
  ]);
  return { controls, choices, runs, goals, chat, owner:true };
}

export function renderControls({ controls, choices, tabBase, projectId }) {
  if (controls === undefined) return '';
  const action = esc(`${tabBase}/controls?project=${projectId}`);
  const list = controls === null ? '<p role="alert">Control status unavailable. Refresh before relying on a change.</p>'
    : controls.map(row => `<form method="post" action="${action}">
      <strong>${row.mode === 'stop' ? 'Stopped' : 'Paused'} · ${row.kind === 'all' ? 'All AI dispatch' : esc(row.kind + ' ' + row.target)}</strong>
      <input type="hidden" name="kind" value="${esc(row.kind)}">
      <input type="hidden" name="target" value="${esc(row.target)}">
      <input type="hidden" name="revision" value="${esc(row.revision)}">
      <button name="mode" value="resume">Resume</button>
    </form>`).join('') || '<p>No active pauses for this workspace and project.</p>';
  return `<section class="ht-card ht-controls"><h2>AI controls</h2>
    <form method="post" action="${action}">
      <input type="hidden" name="kind" value="all">
      <button name="mode" value="stop">Emergency stop</button>
      <button name="mode" value="pause">Pause all AI dispatch</button>
    </form>
    <p class="ht-muted">Applies across this workspace. A stop also invalidates older queued work checked against the stop time. Actions already sent to a provider cannot be recalled.</p>
    ${list}
    <details><summary>Control one key, tool, role or run</summary>
      ${choices?.length ? `<form method="post" action="${action}">
        <label style="max-width:100%">Target <select name="selection" required style="max-width:100%">
          <option value="">Choose a target</option>
          ${choices.map(c => `<option value="${esc(c.kind + ':' + c.target)}">${esc(c.label)}</option>`).join('')}
        </select></label>
        <button name="mode" value="pause">Pause</button><button name="mode" value="stop">Stop</button>
      </form><p class="ht-muted">Runs belong to this project. Key, role and tool controls apply across the workspace.</p>`
      : '<p>Targets unavailable. You can still use the emergency stop above.</p>'}
    </details>
  </section>`;
}

async function updateControls(req, reply, auth, projectId, path) {
  if (!config.harness.runtime) return reply.code(404).send({error:'not_found'});
  if (!directOwner(auth)) return reply.code(403).send({ error:'owner_only' });
  if (req.query?.project !== String(projectId) || Object.keys(req.query).some(k => k !== 'project')
      || Object.keys(req.body || {}).some(k => /project/i.test(k))) {
    return reply.code(404).send({ error:'project_not_found' });
  }
  const base = path + '?project=' + projectId;
  try {
    const body = req.body || {};
    let change = body;
    if (typeof body.selection === 'string' && !body.kind && !body.target && body.mode !== 'resume') {
      const match = /^(key|role|tool|run):([^:]+)$/.exec(body.selection);
      if (!match) return reply.code(400).send({ error:'invalid_control' });
      change = { kind:match[1], target:match[2], mode:body.mode };
    }
    const { warning } = await changeControl(auth, projectId, change);
    return reply.redirect(base + (warning ? '&error=' + encodeURIComponent(warning) : '&saved=1'), 303);
  } catch (err) {
    if ([403,404].includes(err.statusCode)) return reply.code(err.statusCode).send({error:err.code});
    const message = [400,409].includes(err.statusCode) ? err.message : 'Control change could not be verified. Check the current state.';
    return reply.redirect(base + '&error=' + encodeURIComponent(message), 303);
  }
}

// The one renderer both shells serve — identical sections, identical data.
export const HARNESS_TAB_SECTIONS = ['approvals', 'brief', 'routines', 'detectors', 'payouts', 'field-capture', 'worklog', 'policy', 'keys', 'seats', 'sops', 'brain', 'org', 'bridge'];

function fullScreens(ctx) {
  const isRos = ctx.shell === 'ros';
  const links = [
    [config.harness.brief, isRos ? '/ros/settings/harness' : '/harness/constitution', 'AI constitution'],
    [config.harness.policy, isRos ? '/ros/settings/ai-permissions' : '/harness/ai-permissions', 'AI permissions'],
    [config.harness.seats, isRos ? '/ros/settings/seat' : '/harness/seat', 'My seat'],
    [config.harness.sops, ctx.sopsBase, 'SOP binder'],
    [config.harness.brain, ctx.brainBase, 'Brain'],
    [config.harness.customTools, isRos ? '/ros/settings/custom-tools' : '/harness/custom-tools', 'Custom tools'],
    [ctx.bridgeHref && config.harness.brief, ctx.bridgeHref, 'Portable Agent Bridge'],
    [config.harness.custodyExport, isRos ? '/ros/settings/harness/custody' : '/harness/custody', 'Custody export'],
    [config.agentLibrary, ctx.agentsHref, 'Agent Library'],
  ].filter(([enabled, path]) => enabled && path).map(([, path, label]) =>
    '<a href="' + path + '?project=' + ctx.projectId + '">' + label + '</a>');
  return links.length ? '<nav class="ht-muted" aria-label="More AI settings">' + links.join(' · ') + '</nav>' : '';
}

export function renderHarnessTab(tab, ctx) {
  const switcher = tab.projects.map((p) => `<a href="${ctx.tabBase}?project=${p.id}"${p.id === tab.project.id ? ' aria-current="page"' : ''}>${esc(p.name)}</a>`).join('');
  const err = ctx.error ? `<p class="ht-err" role="alert">${esc(ctx.error)}</p>` : '';
  const note = ctx.notice ? `<p class="ht-note">${esc(ctx.notice)}</p>` : '';
  // Wave 8c: the viewing seat's theme — internal shell surfaces only. The
  // accent is store-validated (#rrggbb) before it can ever reach this style.
  const seatTheme = tab.viewerSeat?.profile?.theme;
  const themeCss = seatTheme?.accent ? `<style>.harness-tab .ht-switch a[aria-current="page"]{background:${seatTheme.accent};border-color:${seatTheme.accent}}${seatTheme.dark ? '.harness-tab section.ht-card{background:#1c1917;color:#f5f5f4}' : ''}</style>` : '';
  const top = `${TAB_CSS}${themeCss}<div class="harness-tab">
<div class="ht-head"><h1>Harness</h1><span>Running the AI for <strong>${esc(tab.project.name)}</strong>${tab.project.domain ? ` · ${esc(tab.project.domain)}` : ''}</span></div>
<nav class="ht-switch" aria-label="Projects">${switcher}</nav>
${err}${note}
${renderControls(ctx)}
${renderGoalPanel(ctx)}
${renderChatPanel(ctx)}
${renderRecentRuns(ctx.runs, ctx)}
${renderPlanner(tab.planner, ctx, esc)}`;
  if (tab.setupOnly) return top + '</div>';

  const rendered = {
    approvals: sectionOr(tab.approvals, 'AI approval queue', 'The Policy Engine (Wave 3)', (s) => renderApprovalSessionStrip(s.session) + renderApprovalsQueue([...s.pending, ...s.recent], { decidePath: `${ctx.tabBase}/decide?project=${ctx.projectId}` })),
    brief: renderBrief(tab.brief),
    routines: typeof ctx.renderRoutines === 'function' ? ctx.renderRoutines(tab, ctx) : renderRoutinesSection(tab, ctx),
    detectors: renderDetectorsSection(tab, ctx),
    payouts: renderPayoutsSection(tab, ctx),
    'field-capture': renderFieldCaptureSection(tab, ctx),
    worklog: sectionOr(tab.worklog, 'AI activity', 'The AI Work Log (Wave 2)', (s) => renderWorklogSection(s, ctx)),
    policy: sectionOr(tab.policy, 'AI permissions', 'The Policy Engine (Wave 3)', (s) => renderPolicySummary(s)),
    keys: renderKeys(tab.keys, ctx),
    seats: sectionOr(tab.seats, 'Seats', 'Seat Profiles (Wave 8c)', (s) => renderSeats(s, tab, ctx)),
    sops: sectionOr(tab.sops, 'SOP binder', 'SOPs (Wave 5)', (s) => renderSopList(s.sops, { curation: s.curation, projectId: ctx.projectId, base: ctx.sopsBase, archivePath: ctx.sopsArchivePath })),
    brain: renderBrain(tab.brain, ctx),
    org: renderOrg(tab.org, ctx),
    bridge: typeof ctx.renderBridge === 'function' ? ctx.renderBridge(tab, ctx) : renderBridgeTabCard(tab, ctx),
  };

  const rawLead = String(tab.viewerSeat?.profile?.landing?.lead || '').trim().toLowerCase();
  const leadKey = HARNESS_TAB_SECTIONS.includes(rawLead) && rendered[rawLead] ? rawLead : null;
  const leadHtml = leadKey ? `<div class="ht-lead" data-lead-section="${esc(leadKey)}">${rendered[leadKey]}</div>` : '';

  const topGridCells = ['approvals', 'brief'].filter((k) => k !== leadKey).map((k) => `<div>${rendered[k]}</div>`).join('');
  const topGrid = topGridCells ? `<div class="ht-grid">${topGridCells}</div>` : '';
  const tailHtml = ['routines', 'detectors', 'payouts', 'field-capture', 'worklog', 'policy', 'keys', 'seats', 'sops', 'brain', 'org', 'bridge']
    .filter((k) => k !== leadKey && rendered[k])
    .map((k) => rendered[k])
    .join('\n');

  return `${top}
${renderStatus(tab)}
${ctx.owner&&config.harness.worklog?`<p><a href="${ctx.tabBase}/export?project=${ctx.projectId}">Download the entire workspace work log for verification</a></p>`:''}
${ctx.owner&&config.harness.customTools?`<p><a href="${ctx.shell==='ros'?'/ros/settings':'/harness'}/custom-tools?project=${ctx.projectId}">Manage custom tools</a></p>`:''}
${leadHtml}
${topGrid}
${tailHtml}
${fullScreens(ctx)}
</div>`;
}

// ---------------------------------------------------------------- actions
async function decide(req, projectId, decision) {
  const auth = req.auth || req.session?.auth;
  const workspaceId = auth?.workspace?.id;
  const approvalId = Number(req.body?.approval_id);
  const options = { auth, projectId, reviewHash: req.body?.review_hash };
  if (decision === 'approve') return (await executeApproval(workspaceId, approvalId, options)).approval;
  if (decision === 'reject') return rejectApproval(workspaceId, approvalId, options);
  throw new Error('Unknown approval decision.');
}

async function inProject(scope, body) {
  const id = String(body.approval_id ?? '');
  return /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)) &&
    ['approve', 'reject'].includes(body.decision) &&
    await one('SELECT id FROM harness_approvals WHERE id=? AND workspace_id=? AND project_id=?',
      [id, scope.workspaceId, scope.projectId]);
}

// Mirrors the ROS API & MCP screen's create flow (same capping, same compose,
// same once-only secret) so a key made here is indistinguishable from one made
// in Settings. Returns { raw } on success or { error } with a short code.
async function createKeyFromForm(auth, workspaceId, body, projectId) {
  const strict=config.harness.runtime;
  if(strict) requireControlOwner(auth);
  // G-24: a per-agent key template is a preset that also prefills name + label.
  const template = keysEnabled() ? keyTemplate(String(body?.preset || '')) : null;
  const preset = template ? template.scopes : null;
  const requested = preset || [].concat(body?.scopes || 'read');
  const scopes = [...new Set(requested.filter((s) => SCOPES.includes(s)))];
  if (!scopes.length || requested.some((s) => !SCOPES.includes(s) || !can(auth, s))) return { error: 'scope' };
  const days = Number(body?.expires_days || 90);
  if (!Number.isInteger(days) || days < 1 || days > 365) return { error: 'expiry' };
  let maxSpend;
  try { maxSpend = parseSpendLimit(body?.max_spend_usd_month); } catch { return { error: 'spend' }; }
  const tools=strict?[].concat(body?.tools||[]).map(String):[];
  if(strict) {
    if(!keysEnabled() || maxSpend==null) return {error:'monthly budget required'};
    const choices=new Set(grantable(await controlChoices(auth,projectId)));
    if(tools.some(tool=>!choices.has(tool)) || (!tools.length && ![].concat(body?.toolkits||[]).length)) return {error:'choose at least one valid tool'};
    if(scopes.includes('run') && !tools.includes('harness/brief') && ![].concat(body?.toolkits||[]).includes('harness')) return {error:'include harness/brief for writes'};
  }
  let finalScopes = scopes;
  if (keysEnabled()) {
    try {
      finalScopes = composeKeyScopes({
        scopes,
        tools,
        profile: body?.profile ? String(body.profile) : null,
        label: body?.agent_label ? String(body.agent_label) : (template ? template.label : null),
        toolkits: body?.toolkits ? [].concat(body.toolkits).map(String) : null,
        // Phase 6.2: the project allowlist from the create form's checkboxes.
        projects: body?.projects ? [].concat(body.projects).map(Number) : null,
      });
      const role = body?.role ? String(body.role).trim() : '';
      if (role) {
        if (!/^[A-Za-z0-9._-]{1,80}$/.test(role)) return { error: 'scope' };
        finalScopes = [...new Set([...finalScopes, `role:${role}`])];
      }
    } catch { return { error: 'scope' }; }
  }
  const k = await createKey({ workspaceId, userId: auth.user.id, name: String(body?.name || '').trim() || (template ? template.keyName : undefined), scopes: finalScopes, expiresDays: days, maxSpendUsdMonth: maxSpend });
  return { raw: k.raw };
}


// Bare-link rescue for the Classic page: registry tiles and bookmarks can
// arrive without ?project=. When the project is the ONLY thing missing from
// an otherwise valid owner/admin scope, resolve the person's active project
// (their rh_project cookie when it is theirs, else their first project) so
// the GET can redirect there instead of answering a raw JSON error. Any
// other scope failure (flag off, signed out, wrong role, no project at all)
// stays the plain 404 the routes have always given.
async function bareHarnessProject(req) {
  if (!tabEnabled()) return null;
  const auth = req.auth || req.session?.auth;
  if (!auth?.workspace?.id) return null;
  if (config.harness.runtime && !humanOwner(auth,auth.workspace.id)) return null;
  if (!['owner', 'admin'].includes(auth?.user?.role)) return null;
  if (Object.keys({...req.query, ...req.body}).some(k => /^project/i.test(k))) return null;
  const cookieId = Number(req.cookies?.rh_project || 0) || 0;
  const row = await one('SELECT id FROM projects WHERE workspace_id=? ORDER BY (id=?) DESC, id LIMIT 1', [auth.workspace.id, cookieId]);
  return row ? Number(row.id) : null;
}

async function classicScope(req, { sessionOnly = false } = {}) {
  if (!tabEnabled()) return null;
  if (config.harness.runtime) return ownerPageScope(req, true);
  const auth = req.auth || req.session?.auth;
  if (!auth?.workspace?.id) return null;
  if (sessionOnly && auth.kind !== 'session') return null;
  const role = auth?.user?.role;
  if (!['owner', 'admin'].includes(role)) return null;
  const workspaceId = auth.workspace.id;
  const projectId = Number(req.query?.project || req.body?.project || 0);
  if (!projectId) return null;
  return { workspaceId, projectId, userId: auth.user.id, auth };
}

// Wave 8c: the seat-profile form -> a store patch. The posture/ceiling
// "active" checkboxes carry the null (unset) state the checkboxes alone
// cannot express: inactive = null (no narrowing / no stored ceiling).
function seatPatchFromForm(body) {
  return {
    note: body?.note != null ? String(body.note) : undefined,
    profile_name: body?.profile_name ? String(body.profile_name) : null,
    default_project_id: body?.default_project_id ? Number(body.default_project_id) : null,
    default_role_id: body?.default_role_id ? String(body.default_role_id) : null,
    posture: body?.posture_active ? seatEntriesFromForm(body, 'posture') : null,
    posture_ceiling: body?.ceiling_active ? seatEntriesFromForm(body, 'ceiling') : null,
    brain_collections: collectionsFromForm(body?.brain_collections),
    sop_collections: collectionsFromForm(body?.sop_collections),
    theme: body?.theme_accent || body?.theme_dark ? { accent: body?.theme_accent ? String(body.theme_accent) : undefined, dark: !!body?.theme_dark } : null,
    landing: body?.landing_lead ? { lead: String(body.landing_lead) } : null,
  };
}

function classicCtx(scope, extra = {}) {
  return {
      shell: 'classic', plan: extra.plan, chatTurn: extra.chatTurn || null, projectId: scope.projectId, tabBase: '/harness',
      keysBase: '/harness/keys', seatsBase: '/harness/seats', brainBase: '/harness/brain', brainFormStyle: 'path',
    sopsBase: '/harness/sops', sopsArchivePath: '/harness/sops/archive', agentsHref: '/agents', bridgeHref: '/harness/bridge',
    brainQuery: extra.brainQuery || '', justCreated: extra.justCreated || null,
    error: extra.error || null, notice: extra.notice || null,
  };
}

async function classicPage(req, reply, scope, extra = {}) {
  reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
  let tab;
  try {
    tab = await assembleTab({ workspaceId: scope.workspaceId, projectId: scope.projectId, auth: scope.auth, brainQuery: extra.brainQuery || req.query?.brain_q || '' });
  } catch (err) {
    if (err?.code === 'not_found') return reply.code(404).send({ error: 'project_not_found' });
    throw err;
  }
  const ctx = classicCtx(scope, { ...extra, brainQuery: extra.brainQuery || req.query?.brain_q || '' });
  Object.assign(ctx, await ownerPanels(scope.auth, scope.projectId, req.query.goal_contact, { setupOnly: !!tab.setupOnly }));
  reply.header('Cache-Control', 'private, no-store');
  return reply.type('text/html').send(harnessPage(scope.projectId, `Harness — ${tab.project.name}`, renderHarnessTab(tab, ctx), { home: true }));
}

async function writableProject(req, reply) {
  const scope = await classicScope(req, { sessionOnly: true });
  if (!scope || req.query.project !== String(scope.projectId) ||
      !await one('SELECT id FROM projects WHERE workspace_id=? AND id=?', [scope.workspaceId, scope.projectId])) {
    reply.code(404).send({ error: 'not_found' });
    return null;
  }
  if (!req.apps?.has('field')) {
    reply.code(403).send({ error: 'app_not_enabled' });
    return null;
  }
  return scope;
}

export function registerHarnessTabClassicRoutes(app) {
  for(const route of ['goal','export']) {
    app.route({method:route==='goal'?'POST':'GET',url:'/harness/'+route,handler:async(req,reply)=>{
      const scope=await classicScope(req,{sessionOnly:true});
      if(!scope || req.query.project!==String(scope.projectId)) return reply.code(404).send({error:'not_found'});
      return route==='goal'?handleGoal(req,reply,scope.auth,scope.projectId,'/harness'):exportLog(reply,scope.auth,scope.projectId);
    }});
  }
  app.post('/harness/controls', async (req, reply) => {
    const scope = await classicScope(req, {sessionOnly:true});
    if (!scope) return reply.code(404).send({error:'not_found'});
    return updateControls(req, reply, scope.auth, scope.projectId, '/harness');
  });
  app.get('/harness', async (req, reply) => {
    const scope = await classicScope(req);
    if (!scope) {
      const rescue = await bareHarnessProject(req);
      if (rescue) return reply.redirect(`/harness?project=${rescue}`, 303);
      return reply.code(404).send({ error: 'not_found' });
    }
    return classicPage(req, reply, scope, { error: req.query.error || null, notice: req.query.saved ? 'Saved.' : req.query.decided ? `Approval #${req.query.decided} decided.` : null });
  });

  app.post('/harness/plan', async (req, reply) => {
    const scope = await writableProject(req, reply);
    if (!scope) return reply;
    const plan = await runPlan(scope, req.body || {});
    reply.code(plan.status);
    return classicPage(req, reply, scope, { plan });
  });

  app.post('/harness/chat', async (req, reply) => {
    const scope = await writableProject(req, reply);
    if (!scope) return reply;
    const chatTurn = await handleChatTurn(scope.auth, scope.projectId, req.body || {});
    if (chatTurn.status === 404) return reply.code(404).send({ error: 'not_found' });
    return classicPage(req, reply, scope, { chatTurn });
  });

  app.post('/harness/decide', async (req, reply) => {
    const scope = await writableProject(req, reply);
    if (!scope) return reply;
    const body = req.body || {};
    if (!await inProject(scope, body)) return reply.code(404).send({ error: 'not_found' });
    try {
      const approval = await decide(req, scope.projectId, body.decision);
      return reply.type('text/html').send(harnessPage(scope.projectId, 'AI approval queue', `<div class="harness-tab"><p>Approval #${approval.id}: ${esc(approval.status)}.</p><p><a href="/harness?project=${scope.projectId}">Back to the Harness</a></p></div>`));
    } catch (err) {
      return reply.code(409).type('text/html').send(harnessPage(scope.projectId, 'AI approval queue', `<div class="harness-tab"><p>${esc(err.message)}</p><p><a href="/harness?project=${scope.projectId}">Back to the Harness</a></p></div>`));
    }
  });

  app.post('/harness/keys', async (req, reply) => {
    const scope = await writableProject(req, reply);
    if (!scope) return reply;
    const out = await createKeyFromForm(scope.auth, scope.workspaceId, req.body || {}, scope.projectId);
    if (out.error) return reply.redirect(`/harness?project=${scope.projectId}&error=${encodeURIComponent(`Key not created (${out.error}). Check the scopes and try again.`)}`, 303);
    return classicPage(req, reply, scope, { justCreated: out.raw });
  });

  app.post('/harness/keys/master', async (req, reply) => {
    const scope = await writableProject(req, reply);
    if (!scope) return reply;
    if (scope.auth.user?.role !== 'owner') return reply.code(404).send({ error: 'not_found' });
    let maxSpend;
    try { maxSpend = parseSpendLimit((req.body || {})?.max_spend_usd_month); } catch { return reply.redirect(`/harness?project=${scope.projectId}&error=spend`, 303); }
    const k = await createMasterKey({ workspaceId: scope.workspaceId, userId: scope.userId, name: String((req.body || {})?.name || '').trim() || 'Master key', maxSpendUsdMonth: maxSpend });
    return classicPage(req, reply, scope, { justCreated: k.raw });
  });

  app.post('/harness/keys/:id/revoke', async (req, reply) => {
    const scope = await writableProject(req, reply);
    if (!scope) return reply;
    await revokeKey(scope.workspaceId, req.params.id);
    return reply.redirect(`/harness?project=${scope.projectId}&saved=1`, 303);
  });

  app.post('/harness/keys/:id/harness', async (req, reply) => {
    const scope = await writableProject(req, reply);
    if (!scope) return reply;
    if (!keysEnabled()) return reply.code(404).send({ error: 'not_found' });
    let updated;
    try {
      updated = await updateKeyHarness(scope.workspaceId, req.params.id, {
        label: req.body?.agent_label != null ? String(req.body.agent_label) : undefined,
        profile: req.body?.profile != null ? String(req.body.profile) || null : undefined,
        toolkits: req.body?.toolkits_present ? [].concat(req.body.toolkits || []).map(String) : undefined,
        projects: req.body?.projects_present ? [].concat(req.body.projects || []).map(Number) : undefined,
      });
    } catch { return reply.redirect(`/harness?project=${scope.projectId}&error=scope`, 303); }
    if (!updated) return reply.code(404).send({ error: 'not_found', message: 'No such key in this workspace.' });
    return reply.redirect(`/harness?project=${scope.projectId}&saved=1`, 303);
  });

  // Wave 8c: seat profile saves + key binding (session-only, like every tab
  // action; the store enforces the permission matrix and the ceiling).
  app.post('/harness/seats/bind', async (req, reply) => {
    const scope = await classicScope(req, { sessionOnly: true });
    if (!scope || !seatsEnabled()) return reply.code(404).send({ error: 'not_found' });
    try {
      await bindKeyToSeat(scope.workspaceId, Number(req.body?.key_id), Number(req.body?.user_id) || null, { user_id: scope.userId, kind: 'session' });
    } catch (err) { return reply.redirect(`/harness?project=${scope.projectId}&error=${encodeURIComponent(err.message)}`, 303); }
    return reply.redirect(`/harness?project=${scope.projectId}&saved=1`, 303);
  });

  app.post('/harness/seats/:userId', async (req, reply) => {
    const scope = await classicScope(req, { sessionOnly: true });
    if (!scope || !seatsEnabled()) return reply.code(404).send({ error: 'not_found' });
    try {
      await saveSeatProfile(scope.workspaceId, Number(req.params.userId), seatPatchFromForm(req.body || {}), { user_id: scope.userId, kind: 'session' });
    } catch (err) { return reply.redirect(`/harness?project=${scope.projectId}&error=${encodeURIComponent(err.message)}`, 303); }
    return reply.redirect(`/harness?project=${scope.projectId}&saved=1`, 303);
  });

  app.post('/harness/routines', async (req, reply) => {
    const scope = await writableProject(req, reply);
    if (!scope) return reply;
    if (!routinesInboxEnabled()) return reply.code(404).send({ error: 'not_found' });
    return handleRoutinePost(req, reply, scope.workspaceId, scope.projectId, scope.userId, `/harness?project=${scope.projectId}`);
  });

  app.post('/harness/takeover', async (req, reply) => {
    const scope = await writableProject(req, reply);
    if (!scope) return reply;
    return handleTakeoverPost(req, reply, scope.auth, scope.projectId, `/harness?project=${scope.projectId}`);
  });

  app.post('/harness/ops', async (req, reply) => {
    const scope = await writableProject(req, reply);
    if (!scope) return reply;
    return handleOpsPost(req, reply, scope.auth, scope.workspaceId, scope.projectId, scope.userId, `/harness?project=${scope.projectId}`);
  });
}

async function handleOpsPost(req, reply, auth, workspaceId, projectId, userId, redirectBase) {
  if (!directOwner(auth)) return reply.code(403).send({ error: 'owner_only' });
  const body = req.body || {};
  const action = String(body.ops_action || body.action || '');
  const actor = { kind: 'session', user_id: userId };
  try {
    if (action === 'verify_outcomes') {
      if (!config.harness?.worklog) return reply.code(404).send({ error: 'not_found' });
      await verifyRecentOutcomes(workspaceId, { projectId, limit: Number(body.limit) || 10, actor });
      return reply.redirect(redirectBase + '&saved=1', 303);
    }
    if (action === 'run_detectors') {
      if (!config.harness?.detectors) return reply.code(404).send({ error: 'not_found' });
      await runDetectors(workspaceId, { projectId, log: true, actor });
      return reply.redirect(redirectBase + '&saved=1', 303);
    }
    if (action === 'create_payout') {
      if (!config.harness?.moneyOut) return reply.code(404).send({ error: 'not_found' });
      const amountCents = body.amount_cents != null && body.amount_cents !== ''
        ? Number(body.amount_cents)
        : Math.round(Number(body.amount) * 100);
      const created = await createInstruction(workspaceId, projectId, {
        userId,
        payee: body.payee,
        amount_cents: amountCents,
        method: body.method || 'ach',
        due_date: body.due_date || null,
        job_id: body.job_id ? Number(body.job_id) : null,
        memo: body.memo || '',
      }, { ownerAuthority: true });
      if (config.harness?.worklog) {
        await writeEntry({
          workspaceId, projectId, tool: 'harness/payouts', state: 'written', actor,
          request: { action: 'create', payee: created.payee, amount_cents: created.amount_cents },
          resultState: { instruction_id: created.id, status: created.status },
          summary: `Owner recorded payout instruction #${created.id} (${created.payee}, ${moneyCents(created.amount_cents)}).`,
          verified: { verified: [`payout_instruction:${created.id}`], not_checked: [] },
        });
      }
      return reply.redirect(redirectBase + '&saved=1', 303);
    }
    if (action === 'cancel_payout') {
      if (!config.harness?.moneyOut) return reply.code(404).send({ error: 'not_found' });
      const canceled = await cancelInstruction(workspaceId, projectId, Number(body.instruction_id), { userId });
      if (config.harness?.worklog) {
        await writeEntry({
          workspaceId, projectId, tool: 'harness/payouts', state: 'written', actor,
          request: { action: 'cancel', instruction_id: canceled.id },
          resultState: { instruction_id: canceled.id, status: canceled.status },
          summary: `Owner canceled payout instruction #${canceled.id}.`,
          verified: { verified: [`payout_instruction:${canceled.id}`], not_checked: [] },
        });
      }
      return reply.redirect(redirectBase + '&saved=1', 303);
    }
    return reply.code(400).send({ error: 'unknown_action' });
  } catch (err) {
    if (['not_found', 'money_out_disabled', 'detectors_disabled'].includes(err.code)) return reply.code(404).send({ error: 'not_found' });
    return reply.redirect(redirectBase + '&error=' + encodeURIComponent(err.message), 303);
  }
}

async function handleTakeoverPost(req, reply, auth, projectId, redirectBase) {
  if (!config.harness.delegate) return reply.code(404).send({ error: 'not_found' });
  if (!directOwner(auth)) return reply.code(403).send({ error: 'owner_only' });
  const body = req.body || {};
  const action = String(body.takeover_action || body.action || '');
  const runId = Number(body.run_id || 0);
  try {
    if (action === 'takeover') {
      await takeOverRun(auth, projectId, runId, { note: body.note || '' });
      return reply.redirect(redirectBase + '&saved=1', 303);
    }
    if (action === 'complete_step') {
      await completeTakeoverStep(auth, projectId, runId, {
        itemId: body.item_id ? Number(body.item_id) : null,
        ordinal: body.ordinal != null && body.ordinal !== '' ? Number(body.ordinal) : null,
        note: body.note || '',
      });
      return reply.redirect(redirectBase + '&saved=1', 303);
    }
    if (action === 'handback') {
      await handBackRun(auth, projectId, runId, {
        gate: body.gate || 'approve_each_action',
        note: body.note || '',
      });
      return reply.redirect(redirectBase + '&saved=1', 303);
    }
    return reply.code(400).send({ error: 'unknown_action' });
  } catch (err) {
    if ([403, 404].includes(err.statusCode)) return reply.code(err.statusCode).send({ error: err.code || 'not_found' });
    return reply.redirect(redirectBase + '&error=' + encodeURIComponent(err.message), 303);
  }
}

async function handleRoutinePost(req, reply, workspaceId, projectId, userId, redirectBase) {
  const body = req.body || {};
  const action = String(body.routine_action || body.action || '');
  const actor = { kind: 'session', user_id: userId };
  try {
    if (action === 'scan') {
      await runProjectRoutineSweep(workspaceId, projectId, {
        routineKey: body.routine_key ? String(body.routine_key) : null,
        actor,
      });
      return reply.redirect(redirectBase + '&saved=1', 303);
    }
    if (['ack', 'done', 'reopen'].includes(action)) {
      await ackFinding(workspaceId, projectId, Number(body.finding_id), {
        userId, status: action === 'reopen' ? 'open' : action, actor,
      });
      return reply.redirect(redirectBase + '&saved=1', 303);
    }
    if (action === 'reply_task' || action === 'reply-task') {
      await replyFindingToTask(workspaceId, projectId, Number(body.finding_id), {
        replyText: body.reply_text,
        dueDate: body.due_date || null,
        priority: body.priority || 'normal',
        userId,
        markStatus: 'done',
        actor,
      });
      return reply.redirect(redirectBase + '&saved=1', 303);
    }
    return reply.code(400).send({ error: 'unknown_action' });
  } catch (err) {
    if (err.code === 'not_found') return reply.code(404).send({ error: 'not_found' });
    return reply.redirect(redirectBase + '&error=' + encodeURIComponent(err.message), 303);
  }
}

export function registerHarnessTabRosRoutes(app, store) {
  async function owner(req, reply) {
    reply.header('Cache-Control', 'private, no-store');
    // Bare-link rescue (GET page only): a tile or bookmark without ?project=
    // redirects to the resolved pack project instead of the raw JSON 404.
    // A project that is present but wrong keeps the strict 404 below, and
    // every POST keeps it too — actions are never redirected.
    if (req.method === 'GET' && req.routeOptions?.url === '/ros/harness' && tabEnabled()
      && directOwner(req.auth) && !Object.keys(req.query || {}).some(k => /^project/i.test(k)) && req.packScope?.projectId) {
      return reply.redirect('/ros/harness?project=' + req.packScope.projectId, 303);
    }
    if (!tabEnabled()) return reply.code(404).send({ error: 'not_found' });
    if (!directOwner(req.auth)) return reply.code(403).send({ error: 'owner_only' });
    if (config.harness.runtime && !humanOwner(req.auth,req.packScope.workspaceId)) return reply.code(403).send({error:'owner_only'});
    if (req.query.project !== String(req.packScope.projectId)) return reply.code(404).send({ error: 'project_not_found' });
  }
  const base = (req) => '/ros/harness?project=' + req.packScope.projectId;

  async function render(req, reply, extra = {}) {
    const workspaceId = req.packScope.workspaceId;
    const projectId = req.packScope.projectId;
    let tab;
    try {
      tab = await assembleTab({ workspaceId, projectId, auth: req.auth, brainQuery: extra.brainQuery ?? req.query?.brain_q ?? '' });
    } catch (err) {
      if (err?.code === 'not_found') return reply.code(404).send({ error: 'project_not_found' });
      throw err;
    }
    const settings = tab.setupOnly ? { project: tab.project, projects: tab.projects } : await store.getSettingsData({ projectId });
    const shell = buildRosNativeShellLocals(req, settings, { projectId, classicHref: '/harness?project=' + projectId, backHref: tab.setupOnly ? '/library?project=' + projectId : '/ros/today?project=' + projectId, backLabel: tab.setupOnly ? 'Library' : 'Today' });
    const ctx = {
      shell: 'ros', plan: extra.plan, chatTurn: extra.chatTurn || null, projectId, tabBase: '/ros/harness',
      ...await ownerPanels(req.auth, projectId, req.query.dual_contact, { setupOnly: !!tab.setupOnly }),
      keysBase: '/ros/harness/keys', seatsBase: '/ros/harness/seats', brainBase: '/ros/settings/brain', brainFormStyle: 'action',
      sopsBase: '/ros/settings/sops', sopsArchivePath: null, agentsHref: '/ros/agents', bridgeHref: '/ros/settings/agent-bridge',
      brainQuery: extra.brainQuery ?? req.query?.brain_q ?? '', justCreated: extra.justCreated || null,
      error: extra.error ?? req.query.error ?? null,
      notice: extra.notice ?? (req.query.saved ? 'Saved.' : req.query.decided ? `Approval #${req.query.decided} decided.` : null),
    };
    return reply.view('ros/page-harness-tab.ejs', { ...shell, projectId, tabHtml: renderHarnessTab(tab, ctx) });
  }

  app.get('/ros/harness', { preHandler: owner }, (req, reply) => render(req, reply));
  app.post('/ros/harness/goal',{preHandler:owner},(req,reply)=>handleGoal(req,reply,req.auth,req.packScope.projectId,'/ros/harness'));
  app.post('/ros/harness/chat', { preHandler: owner }, async (req, reply) => {
    const chatTurn = await handleChatTurn(req.auth, req.packScope.projectId, req.body || {});
    if (chatTurn.status === 404) return reply.code(404).send({ error: 'not_found' });
    return render(req, reply, { chatTurn });
  });
  app.get('/ros/harness/export',{preHandler:owner},(req,reply)=>exportLog(reply,req.auth,req.packScope.projectId));
  app.post('/ros/harness/controls', { preHandler: owner }, (req, reply) =>
    updateControls(req, reply, req.auth, req.packScope.projectId, '/ros/harness'));

  app.post('/ros/harness/plan', { preHandler: owner }, async (req, reply) => {
    const plan = await runPlan({ ...req.packScope, auth: req.auth }, req.body || {});
    reply.code(plan.status);
    return render(req, reply, { plan });
  });

  app.post('/ros/harness/decide', { preHandler: owner }, async (req, reply) => {
    const body = req.body || {};
    if (!await inProject(req.packScope, body)) return reply.code(404).send({ error: 'not_found' });
    try {
      const approval = await decide(req, req.packScope.projectId, body.decision);
      return reply.redirect(base(req) + '&decided=' + approval.id, 303);
    } catch (err) {
      return reply.redirect(base(req) + '&error=' + encodeURIComponent(err.message), 303);
    }
  });

  app.post('/ros/harness/routines', { preHandler: owner }, async (req, reply) => {
    if (!routinesInboxEnabled()) return reply.code(404).send({ error: 'not_found' });
    return handleRoutinePost(req, reply, req.packScope.workspaceId, req.packScope.projectId, req.packScope.userId, base(req));
  });

  app.post('/ros/harness/takeover', { preHandler: owner }, async (req, reply) => {
    return handleTakeoverPost(req, reply, req.auth, req.packScope.projectId, base(req));
  });

  app.post('/ros/harness/ops', { preHandler: owner }, async (req, reply) => {
    return handleOpsPost(req, reply, req.auth, req.packScope.workspaceId, req.packScope.projectId, req.packScope.userId, base(req));
  });

  app.post('/ros/harness/keys', { preHandler: owner }, async (req, reply) => {
    const out = await createKeyFromForm(req.auth, req.packScope.workspaceId, req.body || {},req.packScope.projectId);
    if (out.error) return reply.redirect(base(req) + '&error=' + encodeURIComponent(`Key not created (${out.error}).`), 303);
    return render(req, reply, { justCreated: out.raw });
  });

  app.post('/ros/harness/keys/master', { preHandler: owner }, async (req, reply) => {
    if(config.harness.runtime) return reply.code(404).send({error:'not_found'});
    let maxSpend;
    try { maxSpend = parseSpendLimit((req.body || {})?.max_spend_usd_month); } catch { return reply.redirect(base(req) + '&error=spend', 303); }
    const k = await createMasterKey({ workspaceId: req.packScope.workspaceId, userId: req.packScope.userId, name: String((req.body || {})?.name || '').trim() || 'Master key', maxSpendUsdMonth: maxSpend });
    return render(req, reply, { justCreated: k.raw });
  });

  app.post('/ros/harness/keys/:id/revoke', { preHandler: owner }, async (req, reply) => {
    await revokeKey(req.packScope.workspaceId, req.params.id);
    return reply.redirect(base(req) + '&saved=1', 303);
  });

  app.post('/ros/harness/keys/:id/harness', { preHandler: owner }, async (req, reply) => {
    if (!keysEnabled()) return reply.code(404).send({ error: 'not_found' });
    let updated;
    try {
      updated = await updateKeyHarness(req.packScope.workspaceId, req.params.id, {
        label: req.body?.agent_label != null ? String(req.body.agent_label) : undefined,
        profile: req.body?.profile != null ? String(req.body.profile) || null : undefined,
        toolkits: req.body?.toolkits_present ? [].concat(req.body.toolkits || []).map(String) : undefined,
        projects: req.body?.projects_present ? [].concat(req.body.projects || []).map(Number) : undefined,
      });
    } catch { return reply.redirect(base(req) + '&error=scope', 303); }
    if (!updated) return reply.code(404).send({ error: 'not_found', message: 'No such key in this workspace.' });
    return reply.redirect(base(req) + '&saved=1', 303);
  });

  // Wave 8c: seat profile saves + key binding (the store enforces the
  // permission matrix and the narrow-only ceiling).
  app.post('/ros/harness/seats/bind', { preHandler: owner }, async (req, reply) => {
    if (!seatsEnabled()) return reply.code(404).send({ error: 'not_found' });
    try {
      await bindKeyToSeat(req.packScope.workspaceId, Number(req.body?.key_id), Number(req.body?.user_id) || null, { user_id: req.packScope.userId, kind: 'session' });
    } catch (err) { return reply.redirect(base(req) + '&error=' + encodeURIComponent(err.message), 303); }
    return reply.redirect(base(req) + '&saved=1', 303);
  });

  app.post('/ros/harness/seats/:userId', { preHandler: owner }, async (req, reply) => {
    if (!seatsEnabled()) return reply.code(404).send({ error: 'not_found' });
    try {
      await saveSeatProfile(req.packScope.workspaceId, Number(req.params.userId), seatPatchFromForm(req.body || {}), { user_id: req.packScope.userId, kind: 'session' });
    } catch (err) { return reply.redirect(base(req) + '&error=' + encodeURIComponent(err.message), 303); }
    return reply.redirect(base(req) + '&saved=1', 303);
  });
}
