// AI Studio: one place to draft marketing text from a short brief. Kinds: email, text message, social post, ad copy, and
// website or funnel page copy (Funnel and Website AI). Every result is a DRAFT a person reads; nothing is published, sent or
// written into a site. The model is told not to invent facts, testimonials, statistics, prices or contact details, and a draft
// that names a price, phone number or address that is not in the brief is held, as is anything that breaks the brand word lists.
import { q, one } from '../db.js';
import { fail, str, idOf } from '../crm/store.js';
import * as kb from './knowledge.js';
import { runLlm } from './llm.js';
import { unsupportedClaims } from './text.js';

export const KINDS = {
  email: { label: 'Email', max: 600, brief: 'A plain-text email body of 80 to 160 words with a subject line on the first line as "Subject: ...".' },
  sms: { label: 'Text message', max: 200, brief: 'One text message under 300 characters. No emoji.' },
  social_post: { label: 'Social post', max: 300, brief: 'A short social post of 40 to 90 words with at most 3 hashtags. No emoji.' },
  ad_copy: { label: 'Ad copy', max: 400, brief: 'Three ad variations. Each has a headline of at most 30 characters and a description of at most 90 characters. Label them 1, 2, 3.' },
  page_copy: { label: 'Website or funnel page copy', max: 1100, brief: 'Copy for one landing page with these labeled sections: Headline, Subheadline, Three benefits (one line each), How it works (three short steps), Three common questions with short answers, and a Call to action line. Use [phone] and [link] placeholders where a number or address would go.' },
};
export const TONES = ['friendly', 'professional', 'direct', 'warm'];

// Pure, so tests can pin the prompt.
export function studioPrompt({ kind, brief, tone, audience, business, hits }) {
  const k = KINDS[kind];
  const system = [
    `You write ${k.label.toLowerCase()} for ${business || 'a small local business'}. Tone: ${tone}.`,
    k.brief,
    'Use only facts in the brief and the knowledge passages. Never invent a statistic, testimonial, award, licence, warranty, price, phone number or web address. Where such a detail is needed and not given, leave a [placeholder] in square brackets.',
    'Keep it clean and welcoming to everyone: no profanity, religion, politics or innuendo. Reply with the copy only, no commentary.',
  ].join('\n');
  const user = [`Brief: ${brief}`, audience ? `Audience: ${audience}` : '', hits?.length ? `Knowledge passages:\n${kb.contextBlock(hits)}` : ''].filter(Boolean).join('\n\n');
  return { system, user };
}

export async function generate(scope, input) {
  const kind = KINDS[input.kind] ? input.kind : fail(400, `Kind is ${Object.keys(KINDS).join(', ')}`);
  const brief = str(input.brief, { max: 1500, min: 10, label: 'Brief' });
  const tone = input.tone === undefined || input.tone === '' ? 'friendly' : (TONES.includes(input.tone) ? input.tone : fail(400, `Tone is ${TONES.join(', ')}`));
  const audience = str(input.audience, { max: 200, label: 'Audience' });
  const useKb = ['1', 'true', 'on', 1, true].includes(input.use_kb);
  const business = (await one('SELECT name FROM projects WHERE id=? AND workspace_id=?', [scope.projectId, scope.workspaceId]))?.name || '';
  const found = useKb ? await kb.search(scope, brief, { limit: 4, origin: 'tester' }) : { hits: [] };
  const { system, user } = studioPrompt({ kind, brief, tone, audience, business, hits: found.hits });
  const out = await runLlm(scope, { feature: 'studio', system, user, maxTokens: KINDS[kind].max, brandFacing: true, ref: kind });
  let status = 'draft'; let hold = ''; let body = out.text;
  if (out.held.length) { status = 'held'; hold = `Held by the brand check (${out.held.map((h) => h.kind).join(', ')})`; body = ''; }
  else if (!body) { status = 'held'; hold = 'The model returned nothing'; }
  else {
    const bad = unsupportedClaims(body, [brief, audience, kb.contextBlock(found.hits), business].join('\n'));
    if (bad.length) { status = 'held'; hold = `Held: it mentions a ${bad[0].kind} that is not in your brief (${bad[0].text}). Put the real detail in the brief or use a placeholder.`; body = ''; }
  }
  const r = await q('INSERT INTO crm_ai_drafts (workspace_id, project_id, kind, title, prompt, body, status, hold_reason, input_tokens, output_tokens, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [scope.workspaceId, scope.projectId, kind, `${KINDS[kind].label}: ${brief}`.slice(0, 160), brief, body, status, hold, out.usage.input, out.usage.output, scope.userId ?? null]);
  return { id: r.insertId, kind, status, body, hold_reason: hold };
}
export async function listDrafts(scope, { kind = '' } = {}) {
  const k = KINDS[kind] ? kind : '';
  return q(`SELECT id, kind, title, body, status, hold_reason, created_at FROM crm_ai_drafts WHERE workspace_id=? AND project_id=? AND kind IN (${Object.keys(KINDS).map(() => '?').join(',')})${k ? ' AND kind=?' : ''} ORDER BY id DESC LIMIT 40`,
    [scope.workspaceId, scope.projectId, ...Object.keys(KINDS), ...(k ? [k] : [])]);
}
export async function deleteDraft(scope, input) {
  const r = await q('DELETE FROM crm_ai_drafts WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.draft_id, 'Draft'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Draft not found');
  return { ok: true };
}
