// Constitution seeding (Harness Wave 6, spec §3.2/§3.9): Brain documents propose,
// the owner confirms. A price sheet in the Brain can seed the constitution's price
// anchors — but the proposal is a Wave 3 approval-queue entry whose stored call is
// the apply itself; nothing about the live constitution changes until the owner
// approves, when the apply runs through the same dispatch under the approval marker
// and lands via constitution.js saveConstitution (with its size budget enforced).
import * as DOCS from './documents.js';
import { getConstitution, saveConstitution } from '../constitution.js';
import { queueApproval } from '../policy.js';

// Price anchors are parsed from the document's own lines: a label and a $ figure with
// its unit, e.g. "TPO $6.20/SF all-in, ..." → the constitution's own anchor shape
// ({ label, amount_cents }) plus the display string the proposal facts show the owner.
export function extractPriceAnchors(text) {
  const anchors = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    const m = /^(.{2,60}?)\s*\$\s*(\d[\d,]*(?:\.\d{1,2})?)\s*(\/\s*[A-Za-z]{1,4}|per\s+[A-Za-z]+)?\b/.exec(line);
    if (!m) continue;
    const label = m[1].replace(/[:\-–—]+$/, '').trim();
    if (!label || /^\$/.test(label)) continue;
    const unit = m[3] ? m[3].replace(/\s+/g, '') : '';
    anchors.push({
      label,
      amount_cents: Math.round(Number(m[2].replace(/,/g, '')) * 100),
      price: `$${m[2]}${unit}`,
      note: line.slice(0, 200),
    });
    if (anchors.length >= 12) break;
  }
  return anchors;
}

// Build the would-be constitution record: the current record with the document's
// anchors merged in (document wins on a label match — it is the newer source the
// owner is being asked to confirm).
export async function buildSeededRecord(workspaceId, projectId, documentId) {
  const doc = await DOCS.getDocument(Number(workspaceId), { id: documentId });
  if (!doc || doc.project_id !== Number(projectId)) throw Object.assign(new Error('document not found in this project'), { code: 'not_found' });
  const anchors = extractPriceAnchors(doc.body_md || '');
  if (!anchors.length) throw Object.assign(new Error('this document carries no price anchors to seed from'), { code: 'no_anchors' });
  const { record } = await getConstitution(workspaceId, projectId);
  const byLabel = new Map((record.price_anchors || []).map((a) => [String(a.label || '').toLowerCase(), a]));
  for (const a of anchors) byLabel.set(a.label.toLowerCase(), a);
  return { doc, anchors, record: { ...record, price_anchors: [...byLabel.values()] } };
}

// File the proposal. The queued payload is the apply call (kind 'tool', the brain
// constitution tool, action 'apply') carrying the seeded record — owner approval
// executes exactly that, through the same dispatch, exactly once.
export async function proposeConstitutionFromDocument(workspaceId, projectId, documentId, { requester = {} } = {}) {
  const ws = Number(workspaceId);
  const { doc, anchors, record } = await buildSeededRecord(ws, projectId, documentId);
  const approval = await queueApproval(ws, {
    projectId: Number(projectId),
    tool: 'harness/brain-constitution',
    action: 'apply',
    entityRef: `brain-document:${doc.id}`,
    payload: {
      kind: 'tool', toolkit: 'harness', slug: 'brain-constitution',
      args: { project: Number(projectId), run: true, action: 'apply', params: { document_id: doc.id, record } },
    },
    requester,
    tier: 3,
    reason: `Brain document '${doc.title}' proposes ${anchors.length} price anchor(s) for the constitution — a constitution change is a signing-authority act`,
    facts: [
      `Seed from Brain document #${doc.id}: ${doc.title} (${doc.collection})`,
      ...anchors.slice(0, 3).map((a) => `${a.label}: ${a.price}`),
      'Nothing is live until the owner confirms; the current constitution is untouched',
    ],
  });
  return { approval, anchors };
}

// The apply path — reached only under the approval marker or by an owner session (the
// tool handler enforces that); applies the seeded record through the constitution's
// own save, budget and history included.
export async function applyConstitutionSeed(workspaceId, projectId, record, { userId = null } = {}) {
  return saveConstitution(Number(workspaceId), Number(projectId), record, { userId });
}
