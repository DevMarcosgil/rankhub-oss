// Workflow AI builder and assistant (GHL-411, GHL-412) and the code writer for Custom Code AI (GHL-565).
//
//   build     a plain-language request becomes a DRAFT definition. The model's JSON is run through validateDefinition, the
//             same check the form and canvas use, so a trigger or step the engine does not have is refused, never saved.
//             The draft it replaced is kept (role 'undo') so one click puts it back. Nothing is ever published by AI.
//   assist    answers a question about the open workflow (what a step does, why it will not publish, what to add). It reads
//             the draft and the publish-time problems and changes nothing.
//   writeCode a short description becomes JavaScript for the Custom Code step. The owner reads it before saving.
//
// It uses RankHub's existing Claude client (src/integrations/claude.js complete()), so the key, the per-model price check,
// the spend ledger and the brand rules all apply. Off until the project turns "AI helper" on in Workflow settings AND
// ANTHROPIC_API_KEY exists. `complete` can be replaced in tests (setComplete) so no test reaches a model.
import { q, one } from '../db.js';
import { seal, unseal } from '../vault.js';
import { complete as claudeComplete, isConfigured, needsClaude } from '../integrations/claude.js';
import { tx, fail, activity } from './store.js';
import { stripNotes } from './workflow-w44.js'; // W4.4: notes are not sent to the model
import { validateDefinition, stepConfigErrors, readWorkflow, saveDraft, catalogue, STEP_FIELDS, triggerFiltersView, maskOwnRequest, restoreOwnRequest } from './workflows.js';

let completeImpl = claudeComplete;
let configuredImpl = isConfigured;
export function setComplete(fn, configured = () => true) { completeImpl = fn || claudeComplete; configuredImpl = fn ? configured : isConfigured; }

export async function helperOn(scope) {
  const s = await one('SELECT ai_helper FROM crm_workflow_settings WHERE project_id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]);
  return !!(s && Number(s.ai_helper) === 1);
}
async function gate(scope) {
  if (!await helperOn(scope)) fail(409, 'Turn on the AI helper in Workflow settings first.');
  if (!configuredImpl()) fail(409, `Claude is not connected. ${needsClaude().how}`);
}

// What the model may use: live triggers, runnable actions and each action's settings.
export function vocabulary() {
  const cat = catalogue();
  const triggers = cat.triggers.filter((t) => t.status === 'live').map((t) => `${t.key} (${t.label}; filters: ${(triggerFiltersView()[t.key] || []).join(', ') || 'none'})`);
  const actions = cat.actions.filter((a) => a.status === 'live').map((a) => `${a.key} (${a.label}; settings: ${(STEP_FIELDS[a.key] || []).map(([k, , kind]) => (kind.startsWith('select:') ? `${k}=${kind.slice(7)}` : k)).join(', ') || 'none'})`);
  return { triggers, actions };
}
const SYSTEM_BUILD = (v) => [
  'You turn a business owner\'s request into a workflow definition for a CRM. Reply with ONE JSON object and nothing else.',
  'Shape: {"trigger":{"type":"<trigger key>","filters":{}},"steps":[{"id":"s1","type":"<action key>","config":{},"next":"s2"}]}',
  'Rules: use only the trigger and action keys listed below; ids are s1, s2, ...; a step\'s next is the id of the step after it or "end"; an if_else step uses config then/else with step ids or "end"; config values are strings; never invent a phone number, URL, price or tag the owner did not give.',
  'Messages the workflow sends are saved as drafts. Keep every message short, clean and professional.',
  `Triggers: ${v.triggers.join('; ')}`,
  `Actions: ${v.actions.join('; ')}`,
].join('\n');

// First balanced {...} in the reply, so a stray sentence or code fence around it does not matter.
export function extractJson(text) {
  const s = String(text || '');
  const start = s.indexOf('{');
  if (start < 0) return null;
  let depth = 0; let inStr = false; let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true; else if (ch === '{') depth++; else if (ch === '}' && --depth === 0) { try { return JSON.parse(s.slice(start, i + 1)); } catch { return null; } }
  }
  return null;
}

// The undo copy keeps the real own-request values, sealed with the server key: the chat row never holds them in readable text.
const undoBind = (scope, id) => `workflow-undo:${scope.workspaceId}:${id}`;
function sealUndo(scope, id, draft) { return JSON.stringify(seal(draft, undoBind(scope, id))); }
function openUndo(scope, id, body) {
  let v; try { v = JSON.parse(body); } catch { return null; }
  if (v && v.v === 1 && v.ciphertext) return unseal(v, undoBind(scope, id));
  return v; // a copy written before the seal existed (plain JSON)
}
async function logChat(db, scope, workflowId, role, body) {
  await db.run('INSERT INTO crm_workflow_ai_chats (workspace_id, project_id, workflow_id, user_id, role, body) VALUES (?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, workflowId, scope.userId ?? null, role, String(body).slice(0, 60000)]);
}
export async function chatFor(scope, workflowId) {
  return q("SELECT id, role, body, created_at FROM crm_workflow_ai_chats WHERE workspace_id=? AND project_id=? AND workflow_id=? AND role IN ('user','assistant') ORDER BY id DESC LIMIT 40", [scope.workspaceId, scope.projectId, workflowId]);
}

export async function build(scope, input) {
  await gate(scope);
  const prompt = String(input.prompt || '').trim();
  if (prompt.length < 8 || prompt.length > 2000) fail(400, 'Describe the workflow in 8 to 2,000 characters.');
  const w = await readWorkflow(scope, input.workflow_id, { forWrite: true }); // server side only: the undo copy needs the real values
  const out = await completeImpl({ system: SYSTEM_BUILD(vocabulary()), user: prompt, maxTokens: 3000 });
  const raw = extractJson(out.text);
  if (!raw) fail(502, 'The AI did not return a workflow. Try describing it differently.');
  let def;
  try { def = validateDefinition(raw); } catch (e) { fail(422, `The AI proposed something the engine cannot run: ${e.message}`); }
  if (!def.trigger.type) fail(422, 'The AI did not choose a trigger.');
  def = restoreOwnRequest(def, w.draft.steps);
  await tx(async (db) => { await logChat(db, scope, w.id, 'undo', sealUndo(scope, w.id, w.draft)); await logChat(db, scope, w.id, 'user', `Build: ${prompt}`); });
  const saved = await saveDraft(scope, { workflow_id: w.id, revision: w.revision, definition: def });
  await tx(async (db) => { await logChat(db, scope, w.id, 'assistant', `Built a draft with ${def.steps.length} step(s) on ${def.trigger.type}. Review it, then publish.`); await activity(db, scope, 'workflow.ai_built', w.id, w.name); });
  return { id: w.id, revision: saved.revision, definition: maskOwnRequest(def), problems: stepConfigErrors(def), model: out.model || null };
}

export async function undoBuild(scope, input) {
  const w = await readWorkflow(scope, input.workflow_id);
  const last = await one("SELECT id, body FROM crm_workflow_ai_chats WHERE workspace_id=? AND project_id=? AND workflow_id=? AND role='undo' ORDER BY id DESC LIMIT 1", [scope.workspaceId, scope.projectId, w.id]);
  if (!last) fail(404, 'There is nothing to undo.');
  const copy = openUndo(scope, w.id, last.body);
  if (!copy) fail(409, 'The undo copy cannot be read.');
  const saved = await saveDraft(scope, { workflow_id: w.id, revision: w.revision, definition: copy });
  await q('DELETE FROM crm_workflow_ai_chats WHERE id=? AND workspace_id=?', [last.id, scope.workspaceId]);
  return { id: w.id, revision: saved.revision };
}

export async function assist(scope, input) {
  await gate(scope);
  const message = String(input.message || '').trim();
  if (message.length < 2 || message.length > 1500) fail(400, 'Ask in 2 to 1,500 characters.');
  const w = await readWorkflow(scope, input.workflow_id);
  const def = w.draft;
  const user = `Workflow "${w.name}" (${w.status}).\nDefinition: ${JSON.stringify(maskOwnRequest(stripNotes(def))).slice(0, 12000)}\nProblems that block publishing: ${JSON.stringify(stepConfigErrors(def)).slice(0, 2000)}\n\nQuestion: ${message}`;
  const out = await completeImpl({ system: 'You help a business owner understand and improve a CRM workflow. Answer in plain, short sentences. Explain steps by what they do. Suggest changes as steps to add or settings to change; you cannot change the workflow yourself. Never invent facts about the business.', user, maxTokens: 800 });
  const answer = String(out.text || '').trim().slice(0, 4000);
  await tx(async (db) => { await logChat(db, scope, w.id, 'user', message); await logChat(db, scope, w.id, 'assistant', answer); });
  return { answer };
}

export async function writeCode(scope, input) {
  await gate(scope);
  const prompt = String(input.prompt || '').trim();
  if (prompt.length < 8 || prompt.length > 1500) fail(400, 'Describe what the code should do in 8 to 1,500 characters.');
  const out = await completeImpl({ system: 'Write the BODY of a JavaScript function (no function wrapper, no markdown fence). It can read the objects `inputs` (strings), `contact` ({id,name,email,phone,company,source}), `vars` and `trigger`, and must `return` a plain object whose values are strings or numbers. No network, files, require or imports exist. Maximum 40 lines.', user: prompt, maxTokens: 900 });
  let code = String(out.text || '').trim().replace(/^```[a-z]*\n?/i, '').replace(/```\s*$/, '').trim();
  if (!code) fail(502, 'The AI did not return code.');
  if (code.length > 4000) fail(422, 'The code came back longer than a step can hold. Ask for something smaller.');
  return { code };
}
