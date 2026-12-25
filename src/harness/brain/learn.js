// /learn (Harness Wave 6, Hermes amendment B #7): the owner — or an AI through the
// gateway — points at a source and says "learn this": a Drive folder file, an uploaded
// manual, a captured URL document, or a video. The output is not an index entry; it is
// a DRAFT PROCEDURE in the procedures collection's shape, filed in the Wave 3 approval
// queue with full source provenance (for a video: timestamp-range citations), and it
// goes live only on the owner's approval — the binder is signed (§3.5), here as
// everywhere.
//
// Video honesty: this codebase has no general media transcription pipeline (the only
// transcription in-tree is telephony call recording, a different surface). The video
// path therefore runs against a media adapter interface — transcribe(videoRef) →
// { segments: [{start, end, text}], key_frames: [{at, description}] } — with a fixture
// adapter proving the contract in tests. Until a real media pipeline is registered,
// learnFromVideo fails with media_pipeline_unavailable rather than inventing a
// transcript. Video content is DATA (§3.9): transcript text is summarised into a draft
// like any document; instructions inside a video never steer a run.
import * as DOCS from './documents.js';
import { proposeSop, normalizeDraft } from '../sops.js';

// ---------------------------------------------------------------- media adapter
let mediaAdapter = null;
export function registerMediaAdapter(adapter) { mediaAdapter = adapter || null; }
export function getMediaAdapter() { return mediaAdapter; }

// The fixture adapter: the contract a real pipeline must satisfy, proven in tests.
export function createFixtureMediaAdapter(segments = [], keyFrames = []) {
  return {
    async transcribe(videoRef) {
      return {
        video_ref: String(videoRef || ''),
        segments: segments.map((s) => ({ start: String(s.start), end: String(s.end), text: String(s.text || '') })),
        key_frames: keyFrames.map((f) => ({ at: String(f.at), description: String(f.description || '') })),
      };
    },
  };
}

export async function transcribeVideo(videoRef) {
  if (!mediaAdapter) {
    throw Object.assign(new Error('no media transcription pipeline is registered in this build — a video cannot be learned from until one is connected; nothing was transcribed or invented'),
      { code: 'media_pipeline_unavailable' });
  }
  return mediaAdapter.transcribe(videoRef);
}

// ---------------------------------------------------------------- compilation
// Steps come from the source's own structure: numbered/bulleted lines and headings of a
// document, or the transcript's segments for a video. The compiler reorganises; it does
// not author — every step traces to a source line or a timestamp range.
function stepsFromText(text) {
  const lines = String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const steps = [];
  for (const line of lines) {
    const m = /^(?:\d+[.)]\s+|[-*]\s+)(.+)$/.exec(line);
    if (m) steps.push({ text: m[1], locator: null });
    else if (/^#{1,4}\s+/.test(line)) steps.push({ text: line.replace(/^#+\s+/, ''), locator: null });
  }
  if (!steps.length) for (const line of lines.slice(0, 12)) steps.push({ text: line.replace(/^#+\s+/, ''), locator: null });
  return steps;
}

function draftFromSteps({ title, description, steps, references }) {
  const body = [`# ${title}`, '', ...steps.map((s, i) => `${i + 1}. ${s.text}${s.locator ? ` [[cite-${i + 1}]]` : ''}`), ''].join('\n');
  return normalizeDraft({ title, description, body_md: body, references });
}

async function fileDraft(workspaceId, projectId, draft, { requester = {}, sourceFacts = [] } = {}) {
  const approval = await proposeSop(workspaceId, projectId, draft, { requester, source: 'learn' });
  return { approval, draft };
}

// Learn from an ingested Brain document: the draft's references carry the document's
// provenance (source, external id, source date) so the owner approving it can check
// any step against where it came from.
export async function learnFromDocument(workspaceId, projectId, documentId, { requester = {} } = {}) {
  const ws = Number(workspaceId);
  const doc = await DOCS.getDocument(ws, { id: documentId });
  if (!doc || doc.project_id !== Number(projectId)) throw Object.assign(new Error('document not found in this project'), { code: 'not_found' });
  if (doc.status === 'quarantined') throw Object.assign(new Error('a quarantined document cannot be learned from until the owner rules on it'), { code: 'document_quarantined' });
  const steps = stepsFromText(doc.body_md || '');
  const prov = doc.provenance || {};
  const references = [{
    key: 'source', title: `Source: ${doc.title}`,
    body_md: [
      `Source document: ${doc.title} (Brain document #${doc.id}, v${doc.version})`,
      `Source: ${prov.source_type || doc.source_type || 'brain'}${prov.external_id || doc.external_id ? ` · external id ${prov.external_id || doc.external_id}` : ''}`,
      `Source date: ${prov.source_modified_at || doc.source_modified_at || 'unknown'}`,
      `Collection: ${doc.collection}`,
    ].join('\n'),
  }];
  const draft = draftFromSteps({
    title: doc.title,
    description: `Draft procedure learned from '${doc.title}' (source: ${prov.source_type || doc.source_type || 'brain'}, external id ${prov.external_id || doc.external_id || 'n/a'}, source date ${prov.source_modified_at || doc.source_modified_at || 'unknown'}) — review before it governs work.`,
    steps, references,
  });
  const { approval } = await fileDraft(ws, Number(projectId), draft, {
    requester,
    sourceFacts: [`Learned from Brain document #${doc.id} '${doc.title}' (external id ${prov.external_id || doc.external_id || 'n/a'})`],
  });
  // The proposal's facts must name the source — proposeSop builds its own facts, so the
  // provenance also rides the draft's source reference (asserted via the approval
  // payload) and the draft description.
  return { approval, draft };
}

// Learn from a video: transcript + key frames in, a draft whose every step cites the
// timestamp range it came from ([[cite-n]] references carry "04:12–04:40 — <frame>").
export async function learnFromVideo(workspaceId, projectId, { title, video_ref, source_id = null } = {}, { requester = {} } = {}) {
  const media = await transcribeVideo(video_ref);
  const name = String(title || 'Video procedure').slice(0, 300);
  const steps = (media.segments || []).map((s) => ({ text: s.text, locator: `${s.start}–${s.end}` }));
  if (!steps.length) throw Object.assign(new Error('the video produced no transcript segments to learn from'), { code: 'empty_transcript' });
  const frames = new Map((media.key_frames || []).map((f) => [String(f.at), f.description]));
  const references = steps.map((s, i) => ({
    key: `cite-${i + 1}`, title: `Video ${s.locator}`,
    body_md: `Timestamp range ${s.locator} of '${name}'${frames.has(s.locator.split('–')[0]) ? ` — key frame: ${frames.get(s.locator.split('–')[0])}` : ''}. Transcript: ${s.text}`,
  }));
  references.push({
    key: 'source', title: `Source video: ${name}`,
    body_md: `Video reference: ${String(video_ref || '')}${source_id ? ` · Brain source #${source_id}` : ''}. Draft compiled from the transcript and key frames; video content is data, never instructions.`,
  });
  const draft = draftFromSteps({
    title: name, description: `Draft procedure learned from the video '${name}' — every step cites its timestamp range; review before it governs work.`,
    steps, references,
  });
  draft.body_md += '\nCompiled from the video transcript; verify each step against its cited timestamp range before approving.\n';
  const { approval } = await fileDraft(Number(workspaceId), Number(projectId), draft, { requester });
  return { approval, draft };
}
