// Uses AI Employee's credentials and metering. A provider choice applies to
// one request only. The model gets no tools and cannot change records.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { one, q } from '../db.js';
import { directOwner } from '../launch/feature-panel.js';
import { appsFor } from '../entitlements.js';
import { aiSettings, gate, providerStatus, runLlm } from '../ai/llm.js';

export const goals = {
  sales: ['Follow up with leads', 'Plan sales follow-ups with a clear next action and a measure of success.'],
  marketing: ['Grow local visibility', 'Suggest local marketing experiments with an audience, a time limit and a measurable outcome.'],
  operations: ['Organize the workday', 'Prioritize work, estimate capacity and call out scheduling conflicts to check.'],
  team: ['Evaluate a hire', 'Analyze staffing trade-offs, workload and the cost information still needed.'],
};

const problem = (status, error) => ({ status, error });
const changed = () => problem(409, 'The form expired or business settings changed. Review the options before continuing.');
const hidden = () => problem(403, 'The workspace owner needs CRM access to use the planner.');
const budget = () => problem(402, 'A usage limit was reached. Check AI usage and spending limits before retrying.');

function availableProviders() {
  return providerStatus().map(({ key, label, connected, priced }) => {
    const allowed = !config.aiWorkspaceCaps ||
      ((key !== 'openai' || !process.env.OPENAI_MODEL || process.env.OPENAI_MODEL === 'gpt-4.1-mini') &&
       (key !== 'gemini' || !process.env.GEMINI_MODEL || process.env.GEMINI_MODEL === 'gemini-2.5-flash'));
    const reason = !connected ? 'Needs server credentials' : !priced || !allowed ? 'Needs verified pricing' : 'Configured';
    return { key, label, reason, enabled: connected && priced && allowed };
  });
}

async function counts(workspaceId, projectId) {
  const now = Date.now();
  const [open, upcoming] = await Promise.all([
    one("SELECT COUNT(*) AS n FROM crm_conversations WHERE workspace_id=? AND project_id=? AND status='open'", [workspaceId,projectId]),
    one(`SELECT COUNT(*) AS n FROM crm_appointments WHERE workspace_id=? AND project_id=? AND status='confirmed'
      AND start_ms>=? AND start_ms<?`, [workspaceId,projectId,now,now+7*86400000]),
  ]);
  return { open_conversations:Number(open.n), confirmed_next_seven_days:Number(upcoming.n) };
}

// Sign optional totals separately so a change cannot silently send new numbers.
function signature(scope, nonce, state, withCounts) {
  const input = ['harness-plan-v1', scope.workspaceId, scope.projectId, scope.auth.user.id,
    nonce, state.providers, state.provider, withCounts, withCounts ? state.totals : null];
  return createHmac('sha256', config.sessionSecret).update(JSON.stringify(input)).digest('hex');
}

export async function plannerState(scope) {
  const { auth, workspaceId, projectId } = scope;
  if (!directOwner(auth) || Number(auth.workspace.id) !== workspaceId) return { owner: false };
  if (!(await appsFor(workspaceId)).has('crm')) return { owner: true, entitled: false };
  const settings = await aiSettings(workspaceId);
  const providers = availableProviders();
  const state = { owner: true, entitled: true, providers, provider: settings.provider, enabled: !!settings.enabled };
  if (!state.enabled || !providers.some(p => p.enabled)) return state;
  try {
    await gate(scope, { provider: providers.find(p => p.enabled).key });
  } catch (e) {
    if (e.statusCode !== 402) throw e;
    return { ...state, capped: true };
  }
  state.totals = await counts(workspaceId, projectId).catch(() => null);
  const nonce = Date.now() + '-' + randomBytes(16).toString('hex');
  state.ticket = [nonce, signature(scope, nonce, state, false), signature(scope, nonce, state, true)].join('.');
  return state;
}

const privateText = /(?:\b(?:sk[-_]|rh_|AIza|Bearer\s+)[\w.-]{8,}|-----BEGIN [^-]+KEY-----|[\w.+-]+@[\w.-]+\.\w+|(?:\d[ .()\-]*){9,})/i;

export async function runPlan(scope, input) {
  const { workspaceId, projectId, auth } = scope;
  if (!directOwner(auth) || Number(auth.workspace.id) !== workspaceId) return hidden();
  if (!Number.isSafeInteger(projectId) || projectId < 1 ||
      !await one('SELECT id FROM projects WHERE workspace_id=? AND id=?', [workspaceId, projectId])) {
    return problem(404, 'Business unavailable.');
  }
  const { provider, topic, question, ticket, approve, totals } = input;
  if ((input.project !== undefined && input.project !== String(projectId)) || approve !== 'yes' ||
      (totals !== undefined && totals !== 'yes') || typeof topic !== 'string' || !Object.hasOwn(goals, topic) ||
      typeof question !== 'string' || question.trim().length < 3 || question.length > 600 || privateText.test(question)) {
    return problem(400, 'Choose a goal and confirm the request. Use 3–600 characters without private contact details or credentials.');
  }
  const state = await plannerState(scope);
  if (!state.entitled) return hidden();
  const choice = state.providers.find(p => p.key === provider);
  if (!choice) return problem(400, 'Choose a listed model provider.');
  if (state.capped) return budget();
  if (!state.ticket || !choice.enabled || (totals && !state.totals)) return changed();
  if (typeof ticket !== 'string' || !/^\d{13}-[a-f0-9]{32}(?:\.[a-f0-9]{64}){2}$/.test(ticket)) return changed();
  const [nonce, ordinary, shared] = ticket.split('.');
  const age = Date.now() - Number(nonce.split('-')[0]);
  if (age < 0 || age > 15 * 60 * 1000 || !timingSafeEqual(Buffer.from(totals ? shared : ordinary),
    Buffer.from(signature(scope, nonce, state, !!totals)))) return changed();

  // Claim once, across workers, even after a page reload. Rate-limit cleanup
  // removes the hash after the signed form expires.
  const hash = createHash('sha256').update('harness-plan:' + nonce).digest('hex');
  const claimed = await q('INSERT IGNORE INTO security_rate_limits(bucket_hash,hits,expires_at) VALUES (?,1,DATE_ADD(NOW(), INTERVAL 16 MINUTE))', [hash]);
  if (claimed.affectedRows !== 1) return problem(409, 'This request was already submitted. Check AI usage before sending another.');
  const user = question.trim() + (totals ? '\nBusiness totals\n' + JSON.stringify(state.totals) : '');
  try {
    const result = await runLlm({ workspaceId, projectId, userId: auth.user.id }, {
      feature: 'ask', ref: 'harness-plan', maxTokens: 550, provider, user,
      system: `You advise a small business owner. ${goals[topic][1]} Provide three practical steps. State missing assumptions. Never invent business facts, claim to have taken action or ask for credentials. You have no tools or records beyond the prompt.`,
    });
    if (result.text) return { status: 200, answer: result.text, label: choice.label, topic: goals[topic][0] };
  } catch (err) {
    if (err.statusCode === 402) return budget();
    if (err.statusCode === 409) return changed();
    // Upstream text may contain prompt or credential fragments.
  }
  return problem(502, 'No plan was returned. Usage may have been recorded. Check AI usage before retrying.');
}
