// Workflow AI builder and assistant. The builder turns a plain-language request into a DRAFT workflow (never published: a person
// reads it, finishes it and presses Publish, and publishing still runs the normal step checks). The assistant explains a draft
// and suggests changes in words; it edits nothing. Both use only triggers and steps that are live in the catalogue.
import { fail, str, idOf } from '../crm/store.js';
import * as wf from '../crm/workflows.js';
import { stripNotes } from '../crm/workflow-w44.js'; // W4.4: notes are not sent to the model
import { runLlm } from './llm.js';
import { parseJsonLoose, brandHits } from './text.js';

const MAX_STEPS = 12;
function catalogText() {
  const c = wf.catalogue();
  const triggers = c.triggers.filter((t) => t.status === 'live').map((t) => `- ${t.key}: ${t.label}`).join('\n');
  const actions = c.actions.filter((a) => a.status === 'live').map((a) => `- ${a.key}: ${a.label}${(wf.STEP_FIELDS[a.key] || []).length ? ` (config: ${wf.STEP_FIELDS[a.key].map((f) => f[0]).join(', ')})` : ''}`).join('\n');
  return { triggers, actions };
}

export async function buildWorkflow(scope, input) {
  const request = str(input.prompt, { max: 1200, min: 10, label: 'What the workflow should do' });
  const { triggers, actions } = catalogText();
  const out = await runLlm(scope, { feature: 'workflow', maxTokens: 1500, ref: 'builder',
    system: ['You design workflows for a small business CRM. Reply with ONE JSON object and nothing else:',
      '{"name": "<short name>", "trigger": {"type": "<trigger key>", "filters": {}}, "steps": [{"id": "s1", "type": "<action key>", "config": {"<field>": "<text>"}}]}',
      `Use only these trigger keys:\n${triggers}`, `Use only these action keys (and the config fields shown; all config values are strings):\n${actions}`,
      `Use at most ${MAX_STEPS} steps with ids s1, s2 and so on. A wait step needs amount and unit. Messages are saved as drafts, so write message bodies in a neutral, friendly business voice with no prices, phone numbers or web addresses. If the request cannot be done with these keys, build the closest thing and keep it short.`].join('\n'),
    user: request });
  const raw = parseJsonLoose(out.text);
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.steps)) fail(422, 'The model did not return a workflow. Nothing was created. Try rephrasing the request.');
  let def;
  try { def = wf.validateDefinition({ trigger: raw.trigger || {}, steps: raw.steps.slice(0, MAX_STEPS) }); }
  catch (e) { fail(422, `The model drafted a workflow that does not pass the checks (${String(e.message).slice(0, 160)}). Nothing was created.`); }
  for (const s of def.steps) {
    const k = wf.stepKind(s.type);
    if (!k || k.status !== 'live') fail(422, `The model used a step that is not available (${s.type}). Nothing was created.`);
    const bad = brandHits(Object.values(s.config).join(' '));
    if (bad.length) fail(422, `The model's wording broke the brand rules (${bad[0].kind}). Nothing was created.`);
  }
  const name = String(raw.name || '').trim().slice(0, 100) || 'AI draft workflow';
  const made = await wf.createWorkflow(scope, { name: `${name} (AI draft)`, folder: 'AI drafts', definition: def });
  return { workflow_id: made.id, name, steps: def.steps.length, trigger: def.trigger.type, to_finish: wf.stepConfigErrors(def), usage: out.usage };
}

// The in-builder assistant: explains the draft and suggests changes; it never edits.
let runLlmImpl = runLlm;
export function setRunLlm(fn) { runLlmImpl = fn || runLlm; } // tests only: no model is reached
export async function explainWorkflow(scope, input) {
  const w = await wf.readWorkflow(scope, idOf(input.workflow_id, 'Workflow'));
  const question = str(input.question, { max: 600, label: 'Question' }) || 'Explain what this workflow does and point out anything missing or risky.';
  const problems = wf.stepConfigErrors(w.draft);
  const out = await runLlmImpl(scope, { feature: 'workflow', maxTokens: 700, ref: 'assistant',
    system: 'You help a small business owner understand and improve a CRM workflow. Explain in plain words, step by step, then give up to three concrete suggestions that use the step types in the definition or common CRM steps. Do not invent features. You cannot edit the workflow; the owner will.',
    user: `Question: ${question}\n\nWorkflow "${w.name}" (draft):\n${JSON.stringify(wf.maskOwnRequest(stripNotes(w.draft))).slice(0, 8000)}\n\nPublish checks currently failing: ${problems.length ? problems.join('; ') : 'none'}` });
  return { answer: out.text, problems };
}
