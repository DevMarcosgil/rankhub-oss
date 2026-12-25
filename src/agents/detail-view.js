// Shared renderer for Classic GET /agents/:id and ROS GET /ros/agents/:id.
// Renders the full governed Agent Package dossier: structured brief, done conditions
// & does_not_count, kill criteria, hire-preview gates, active hires, bound SOPs & Flows,
// team topology, monthly role budget + verified/not-checked posture, bound role API keys
// (safe prefix/scopes only — never raw secrets or hashes), and recent hash-chained work log.
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = (v) => (v == null ? '—' : '$' + Number(v).toFixed(2));

export function renderAgentDetailHtml(detail, {
  shell = 'classic',
  projectId,
  backHref,
  harnessHref,
  sopsHref,
  keysHref,
} = {}) {
  const pkg = detail.package;
  const brief = pkg.brief || {};
  const dc = pkg.done_conditions || {};
  const cred = pkg.credential_scope || {};
  const pol = pkg.approval_policy || {};
  const preview = detail.hire_preview || { gates: [] };
  const budget = detail.budget;

  const listOr = (items, emptyText, renderFn = (x) => `<li>${esc(x)}</li>`) =>
    (Array.isArray(items) && items.length ? `<ul>${items.map(renderFn).join('')}</ul>` : `<p class="ad-muted">${esc(emptyText)}</p>`);

  const budgetHtml = budget ? (() => {
    const pct = budget.cap_usd_month != null && budget.cap_usd_month > 0
      ? Math.min(100, Math.round((Number(budget.month_cost_usd || 0) / Number(budget.cap_usd_month)) * 100))
      : null;
    const barColor = budget.state === 'exhausted' ? '#b91c1c' : budget.state === 'warn' ? '#d97706' : '#15803d';
    return `<section class="ad-card">
      <h2>Role Budget &amp; Verification Posture (<code>role:${esc(pkg.slug)}</code>)</h2>
      <p><strong>${money(budget.month_cost_usd)}</strong> spent this month ${budget.cap_usd_month != null ? `of <strong>${money(budget.cap_usd_month)}</strong> cap (${pct}%)` : '· no monthly cap set'} · status: <strong>${esc(budget.state)}</strong></p>
      ${pct != null ? `<div style="height:8px;background:#e7e5e4;border-radius:999px;overflow:hidden;margin:8px 0"><div style="height:100%;width:${pct}%;background:${barColor}"></div></div>` : ''}
      <p class="ad-muted">Work-log posture this month: <strong>${budget.posture?.verified_entries ?? 0}</strong> verified entries · <strong>${budget.posture?.not_checked_entries ?? 0}</strong> not-checked disclosed entries · ${budget.entries ?? 0} total calls.</p>
    </section>`;
  })() : '';

  const teamHtml = detail.team_topology?.kind === 'team'
    ? `<section class="ad-card">
        <h2>Team Topology</h2>
        <p>Boss package: <strong>${esc(detail.team_topology.boss_name || `#${detail.team_topology.boss_package_id}`)}</strong></p>
        ${listOr(detail.team_topology.members, 'No members defined.', (m) =>
          `<li>Stage ${esc(m.stage)} · <strong>${esc(m.name || `Package #${m.package_id}`)}</strong>${m.is_boss ? ' (Boss)' : ''}${m.role ? ` — ${esc(m.role)}` : ''}</li>`)}
      </section>`
    : (detail.team_topology?.member_of_teams?.length
      ? `<section class="ad-card"><h2>Team Memberships</h2>${listOr(detail.team_topology.member_of_teams, '', (t) => `<li><strong>${esc(t.team_name)}</strong>${t.is_boss ? ' (Team Boss)' : ''}</li>`)}</section>`
      : '');

  return `<style>
.ad-wrap{max-width:1040px;margin:0 auto;padding:12px 6px 40px;display:grid;gap:14px}
.ad-card{border:1px solid #d9dee6;border-radius:12px;padding:16px 18px;background:#fff}
.ad-card h2{margin:0 0 8px;font-size:18px}
.ad-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(290px,1fr));gap:14px}
.ad-badge{display:inline-block;padding:2px 10px;border-radius:999px;font-size:12px;font-weight:600;border:1px solid #c8cfda}
.ad-muted{color:#5b6472;font-size:13px}
.ad-code{font-family:ui-monospace,monospace;font-size:12px;background:#f5f5f4;padding:2px 6px;border-radius:4px}
</style>
<div class="ad-wrap" data-agent-detail-id="${esc(pkg.id)}">
  <nav class="ad-muted" aria-label="Agent navigation">
    <a href="${esc(backHref)}">← Agent Library</a>
    ${harnessHref ? ` · <a href="${esc(harnessHref)}">Harness Tab</a>` : ''}
    ${sopsHref ? ` · <a href="${esc(sopsHref)}">SOP Binder</a>` : ''}
    ${keysHref ? ` · <a href="${esc(keysHref)}">Scoped API Keys</a>` : ''}
  </nav>

  <header class="ad-card">
    <div style="display:flex;flex-wrap:wrap;align-items:baseline;gap:10px">
      <h1 style="margin:0;font-size:24px">${esc(pkg.name)}</h1>
      <span class="ad-badge">${esc(pkg.kind === 'team' ? 'Team' : 'Agent')} · v${esc(pkg.version_num)} · ${esc(pkg.status)}</span>
      <span class="ad-code">role:${esc(pkg.slug)}</span>
    </div>
    ${pkg.role ? `<p style="margin:6px 0 0;font-size:15px">${esc(pkg.role)}</p>` : ''}
    <p class="ad-muted" style="margin:6px 0 0">Credential mode: <strong>${esc(cred.mode || 'none')}</strong> · Monthly package cap: <strong>${pkg.budget_cap_cents != null ? money(Number(pkg.budget_cap_cents) / 100) : 'policy default'}</strong> · Active hires: <strong>${detail.hires.length}</strong></p>
  </header>

  <div class="ad-grid">
    <section class="ad-card">
      <h2>Structured Brief</h2>
      <p><strong>One job:</strong> ${esc(brief.job || '—')}</p>
      <p><strong>Sourced-facts rule:</strong> ${esc(brief.facts_rule || '—')}</p>
      <p><strong>Voice:</strong> ${esc(brief.voice || 'Workspace constitution default')}</p>
      <h3>Anti-jobs (never do)</h3>
      ${listOr(brief.anti_jobs, 'No explicit anti-jobs listed.')}
    </section>

    <section class="ad-card">
      <h2>Governance, Done Conditions &amp; Kill Criteria</h2>
      <h3>Pre-hire Governance Gates</h3>
      ${listOr(preview.gates, 'Standard workspace policy gates apply.')}
      <h3>Done When</h3>
      ${listOr(dc.done_when, 'No explicit done_when criteria.')}
      <h3>Does NOT Count as Done</h3>
      ${listOr(dc.does_not_count, 'None specified.')}
      <h3>Kill Criteria (immediate stop)</h3>
      ${listOr(pkg.kill_criteria, 'No package-specific kill criteria.')}
    </section>
  </div>

  ${budgetHtml}
  ${teamHtml}

  <div class="ad-grid">
    <section class="ad-card">
      <h2>Tool Allowlist &amp; Approval Policy</h2>
      <p class="ad-muted">Approver: <strong>${esc(pol.approver || 'owner')}</strong> · Always escalates: <strong>${esc((pol.reserved_always || []).join(', ') || 'delete, spend, send, credentials, legal')}</strong></p>
      ${listOr(pkg.tool_allowlist, 'No MCP tools granted on package allowlist.', (t) => `<li><span class="ad-code">${esc(t)}</span></li>`)}
    </section>

    <section class="ad-card">
      <h2>Bound SOPs &amp; Flows</h2>
      <h3>SOP Procedures (${detail.bound_sops.length})</h3>
      ${listOr(detail.bound_sops, 'No SOP procedures bound.', (s) =>
        `<li><strong>${esc(s.title)}</strong> (<span class="ad-code">${esc(s.slug)}</span>) — ${s.resolved ? `v${esc(s.version)} · ${esc(s.status)} · loaded ${esc(s.load_count)}x` : 'not yet in project binder'}${s.reason ? `<br><span class="ad-muted">${esc(s.reason)}</span>` : ''}</li>`)}
      <h3>Flow Automations (${detail.bound_flows.length})</h3>
      ${listOr(detail.bound_flows, 'No Flow automations bound.', (f) =>
        `<li><strong>${esc(f.name)}</strong> — ${f.resolved ? `${esc(f.status)} (v${esc(f.version_num)})` : 'missing source workflow'}</li>`)}
    </section>
  </div>

  <div class="ad-grid">
    <section class="ad-card">
      <h2>Hires Across Workspace Projects (${detail.hires.length})</h2>
      ${listOr(detail.hires, 'Not hired into any project yet.', (h) =>
        `<li><strong>${esc(h.project_name)}</strong> · status: <strong>${esc(h.status)}</strong> · snapshot v${esc(h.package_version)} · cap: ${h.budget_cap_cents != null ? money(Number(h.budget_cap_cents) / 100) : 'policy default'}</li>`)}
    </section>

    <section class="ad-card">
      <h2>Active Scoped API Keys for Role (${detail.role_keys.length})</h2>
      ${listOr(detail.role_keys, `No active API keys carry role:${pkg.slug} yet.`, (k) =>
        `<li><strong>${esc(k.name)}</strong> (<span class="ad-code">${esc(k.prefix)}…</span>)${k.label ? ` · label: ${esc(k.label)}` : ''} · scopes: ${esc((k.capabilities || []).join(', ') || 'read')}${k.max_spend_usd_month != null ? ` · key cap ${money(k.max_spend_usd_month)}/mo` : ''}</li>`)}
    </section>
  </div>

  <section class="ad-card">
    <h2>Recent Work-Log Activity for <code>role:${esc(pkg.slug)}</code> (${detail.recent_activity.length})</h2>
    ${listOr(detail.recent_activity, 'No recorded work-log entries for this role yet.', (e) =>
      `<li><strong>#${esc(e.sequence_no)} · ${esc(e.tool)}</strong> (${esc(e.state)}${e.cost_usd ? ` · ${money(e.cost_usd)}` : ''}) — ${esc(e.summary)}<br><span class="ad-muted">Verified: ${e.verified.length ? esc(e.verified.join('; ')) : 'none'} · Not checked: ${e.not_checked.length ? esc(e.not_checked.join('; ')) : 'none'}</span></li>`)}
  </section>
</div>`;
}
