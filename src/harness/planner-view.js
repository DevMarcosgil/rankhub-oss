import { goals } from './planner.js';

export function renderPlanner(state, ctx, esc) {
  const { projectId, tabBase, plan } = ctx;
  const settings = ctx.shell === 'ros' && !state?.setupOnly ? '/ros/settings/api-mcp' : '/settings/api-keys';
  const controls = state?.entitled ? `<a data-plan-settings href="/crm/ai-employee?project=${projectId}&amp;tab=plan">Model settings and usage</a>` : '';
  const selectFirst = state?.providers?.some(p => p.key === state.provider && p.enabled)
    ? '' : '<option value="" selected>Choose a configured provider</option>';
  const options = (state?.providers || []).map(p =>
    `<option value="${p.key}"${p.enabled ? '' : ' disabled'}${p.key === state.provider && p.enabled ? ' selected' : ''}>${esc(p.label)}${p.enabled ? '' : ' · ' + esc(p.reason)}</option>`).join('');
  const statuses = (state?.providers || []).map(p =>
    `<li><b>${esc(p.label)}</b>${p.key === state.provider ? ' · Default' : ''}<br>${esc(p.reason)}</li>`).join('');
  const next = !state ? 'Model settings are unavailable. Try again later.'
    : state.setupOnly ? 'Pair your own assistant with RankHub through MCP. The built-in planner requires Field and CRM.'
    : !state.owner ? 'Only a signed-in workspace owner can send a planning request.'
    : !state.entitled ? 'The built-in planner requires CRM. You can pair your own assistant with RankHub using MCP.'
    : !state.enabled ? 'AI Employee is off. Review costs, choose the workspace default and turn on AI Employee in model settings.'
    : state.capped ? 'The monthly AI limit has been reached. Review usage before continuing.'
    : !state.ticket ? 'Ask the server administrator to configure a provider and its pricing, or pair your own assistant below.'
    : 'Choose a provider for this request. Your workspace default stays the same.';
  const result = plan?.answer ? `<div class="hp-result" role="status"><h3>${esc(plan.topic)} · ${esc(plan.label)}</h3>
    <p>${esc(plan.answer)}</p><small>Review this draft before using it. No tasks were created or messages sent. Copy it before leaving this page.</small></div>`
    : plan?.error ? `<p role="alert" class="ht-err">${esc(plan.error)}</p>` : '';
  const form = !state?.ticket ? '' : `<form method="post" action="${tabBase}/plan?project=${projectId}#models" autocomplete="off">
    <input type="hidden" name="ticket" value="${esc(state.ticket)}">
    <div class="hp-select"><label>Provider<select name="provider" required>${selectFirst}${options}</select></label>
    <label>Goal<select name="topic" required>${Object.entries(goals).map(([key, [title]]) => `<option value="${key}">${esc(title)}</option>`).join('')}</select></label></div>
    <label>What do you want to accomplish?<textarea name="question" rows="3" minlength="3" maxlength="600" required aria-describedby="hp-help" placeholder="I have two hours and six leads. Which follow-ups should come first?"></textarea></label>
    <small id="hp-help">Use 3–600 characters. Omit names, personal details and API keys. The planner has no access to files or customer records.</small>
    ${state.totals ? `<label class="hp-opt"><input name="totals" value="yes" type="checkbox"><span>Include project counts · ${state.totals.open_conversations} open conversations and ${state.totals.confirmed_next_seven_days} confirmed appointments in the next seven days.</span></label>` : ''}
    <label class="hp-opt"><input required type="checkbox" name="approve" value="yes"><span>Send this request and any selected counts to the provider. I understand that usage may cost money.</span></label>
    <button type="submit">Draft my plan</button>
  </form>`;
  return `<section class="ht-card" id="models" aria-labelledby="planner-title" tabindex="-1">
    <h2 id="planner-title">Business planner</h2>${result}<p>${next}</p>${form}
    ${statuses ? `<ul class="hp-status">${statuses}</ul><small>Configuration reflects server settings. Opening this page never calls a model.</small>` : ''}
    <div class="hp-links">${controls}<a data-pair href="${settings}?project=${projectId}">Pair your own AI via MCP</a><a href="/download">Install RankHub</a></div>
    <details><summary>How to connect an external assistant</summary><ol>
    <li>Open the API and MCP settings. Start with a read-only key and copy it once.</li>
    <li>In your assistant, add the RankHub MCP URL shown in settings and use the key as a bearer token. Choose the model there.</li>
    <li>Ask it to read project #${projectId}. Check the returned business name before sharing any more information.</li>
    </ol>Keep the key private. Revoke it in RankHub when you disconnect.</details>
  </section>`;
}

export const plannerStyles = `
.harness-tab{overflow-wrap:anywhere;line-height:1.5}
.harness-tab *{box-sizing:border-box;min-width:0}
.harness-tab input,.harness-tab select,.harness-tab textarea{max-width:100%}
.harness-tab .ht-grid{grid-template-columns:repeat(auto-fit,minmax(min(300px,100%),1fr))}
.harness-tab :is(button,summary,.ht-switch a){min-height:38px;cursor:pointer}
.harness-tab :focus-visible{outline:3px solid #0467a3;outline-offset:3px}
.harness-tab .ht-warn{color:#914909}
.harness-tab section.ht-card{color:#192838;background:white}
.harness-tab section.ht-card a{color:#065a82;text-decoration:underline;text-underline-offset:3px}
.harness-tab section.ht-card#models{border-top:4px solid #0b625b;scroll-margin-top:6rem}
.harness-tab #models .hp-select,.harness-tab #models .hp-status{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(min(100%,190px),1fr))}
.harness-tab #models .hp-status{padding:0;list-style:none;margin:18px 0 5px;font-size:14px}
.harness-tab #models .hp-status li,.harness-tab #models .hp-result{background:#edf6f4;border-radius:8px;padding:12px}
.harness-tab #models .hp-result p{white-space:pre-wrap}
.harness-tab #models :is(textarea,select){display:block;width:100%;margin-top:5px;min-height:46px;font:inherit;font-size:16px;background:white;color:#172a36;border:1px solid #74848e;border-radius:8px;padding:9px}
.harness-tab #models .hp-opt{display:flex;align-items:flex-start;gap:10px;margin:14px 0;cursor:pointer}
.harness-tab #models .hp-opt input{margin:0;flex:0 0 24px;width:24px;height:24px}
.harness-tab #models button{border:0;background:#0b625b;color:white;font-size:16px;min-height:46px;padding:10px 20px;border-radius:8px}
.harness-tab #models .hp-links{display:flex;flex-wrap:wrap;gap:0 20px;margin:12px 0}
.harness-tab #models .hp-links a{display:inline-flex;align-items:center;min-height:44px}
@media(max-width:600px){
.harness-tab .ht-switch a,.harness-tab summary{padding-block:10px;min-height:44px}
.harness-tab table.ht{table-layout:fixed}
.harness-tab table.ht td,.harness-tab table.ht th{padding-inline:3px}
.harness-tab section.ht-card{padding:14px}
}
`;
