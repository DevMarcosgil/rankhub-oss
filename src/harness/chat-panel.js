// Harness Stage 1 — the chat panel in the Harness tab (both shells render
// this same HTML, like the goal panel). Stateless: the visible transcript
// rides the form as an opaque field and comes back with each POST; the
// server keeps nothing between turns. All authority lives in chat.js —
// this module only renders outcomes the dispatch actually returned.
import { chatEnabled, runChatTurn } from './chat.js';

const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const problems = new Map([
  ['missing_vault', 'The server vault is unavailable. Chat cannot open the saved key.'],
  ['not_connected', 'Connect your AI first — chat uses the same connection as assignments.'],
  ['authority_revoked', 'The connection or owner permissions are no longer active.'],
  ['invalid_message', 'Enter a short message without passwords or keys.'],
  ['cap_reached', 'The spending limit would be exceeded.'],
  ['global_cap_reached', 'The daily service budget is exhausted.'],
  ['planner_credentials', 'Check the model connection.'],
  ['planner_request', 'The conversation is too large. Start a fresh chat.'],
  ['chat_request', 'The conversation is too large. Start a fresh chat.'],
  ['planner_invalid', 'The model returned something unusable. Try again.'],
  ['planner_usage', 'Token usage could not be reconciled. Check the provider before retrying.'],
  ['planner_rejected', 'The provider rejected this request. Check the key and model access.'],
  ['planner_timeout', 'The provider timed out. Check usage before retrying.'],
  ['planner_unavailable', 'The provider could not be reached. Check usage before retrying.'],
  ['harness_paused', 'This work was stopped by the owner.'],
]);

export const encodeTranscript = t => Buffer.from(JSON.stringify(Array.isArray(t) ? t : []), 'utf8').toString('base64url');
export function decodeTranscript(s) {
  try {
    const v = JSON.parse(Buffer.from(String(s || ''), 'base64url').toString('utf8'));
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}

export function renderChatPanel(ctx) {
  const panel = ctx.chat;
  if (panel === undefined) return '';
  if (!panel) return '<section class="ht-card" id="ai-chat"><h2>Chat with your AI</h2><p>Chat status unavailable. Refresh before relying on it.</p></section>';
  const { tabBase, projectId } = ctx;
  const turn = ctx.chatTurn || null;
  const transcript = turn?.transcript || [];
  const turns = transcript.map(t => `<div class="ht-turn"><strong>${t.role === 'user' ? 'You' : 'AI'}</strong><div>${esc(t.text)}</div></div>`).join('');
  const chips = turn?.outcomes?.length
    ? `<div>${turn.outcomes.map(o => `<span class="ht-chip">${esc(o.label)}</span>`).join('')}</div>` : '';
  const problem = turn?.problem ? `<p class="ht-warn">${esc(problems.get(turn.problem) || 'Check the work log before retrying.')}</p>` : '';
  const cost = turn?.costUsd != null ? `<small>Model cost at list rates $${Number(turn.costUsd).toFixed(6)}</small>` : '';
  return `<section class="ht-card" id="ai-chat"><h2>Chat with your AI</h2>
    <p>Talk to the AI connected to this project. It can read the brief, search the Brain, load SOPs, run detectors, read routines and approvals, save working notes, create tasks and jobs, add Job Log notes, and draft bids, SOPs, or payout instructions. Tier-3 actions queue for your tap — they never execute from chat alone, and it cannot send external messages or move money.</p>
    ${panel.connected ? `<p><b>${esc(panel.label || panel.model)}</b> · Key #${esc(panel.api_key_id)}</p>
    ${problem}${turns}${chips}${cost}
    <form method="post" action="${tabBase}/chat?project=${projectId}" autocomplete="off">
      <input type="hidden" name="transcript" value="${encodeTranscript(transcript)}">
      <label>Message <textarea required name="message" rows="3" maxlength="2000" placeholder="Open a job at 12 Main St for Pat, note the inspection, draft a $450 patch option" style="display:block;width:100%;box-sizing:border-box"></textarea></label>
      <button type="submit">Send</button></form>
    ${transcript.length ? `<p><a href="${tabBase}?project=${projectId}#ai-chat">Start a fresh chat</a></p>` : ''}`
    : `<p>Connect your AI in the assignments panel above first — chat runs on that same key, cap and permissions.</p>${problem}`}
    </section>`;
}

// Runs one turn and returns the render state for the page. Never throws:
// failures come back as a problem code beside the preserved transcript,
// except not_found, which the routes answer as a plain 404.
export async function handleChatTurn(auth, pid, body = {}, fetchImpl) {
  if (!chatEnabled()) return { status: 404, problem: 'not_found' };
  const transcript = decodeTranscript(body.transcript);
  try {
    const out = await runChatTurn(auth, pid, { message: body.message, transcript }, fetchImpl);
    return { status: 200, ...out };
  } catch (e) {
    if (e.code === 'not_found') return { status: 404, problem: 'not_found' };
    return { status: 200, problem: e.code || 'chat_failed', transcript, outcomes: [] };
  }
}
