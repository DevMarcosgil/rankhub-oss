// BQ-11 (r12 track 6): link-building outreach pipeline on Link Scraper prospects. A prospect is a linking domain we
// want a link from (usually "Links to them, not us" on Competitor Backlinks). Stages: new -> contacted -> replied ->
// won | lost. Emails are DRAFTS ONLY: RankHub stores the subject and body for a person to copy; nothing is ever sent
// (sending stays off). Tables: outreach_prospects, outreach_drafts (migration 133).
import { q, one } from '../db.js';
import { normHost } from './extract.js';

export const STAGES = ['new', 'contacted', 'replied', 'won', 'lost'];
export const STAGE_LABEL = { new: 'New', contacted: 'Contacted', replied: 'Replied', won: 'Won', lost: 'Lost' };
const clip = (v, n) => String(v ?? '').trim().slice(0, n);

export async function listProspects(workspaceId, projectId, { stage = null } = {}) {
  const where = ['p.workspace_id = ?', 'p.project_id = ?'];
  const args = [workspaceId, projectId];
  if (stage && STAGES.includes(stage)) { where.push('p.stage = ?'); args.push(stage); }
  return q(`SELECT p.*, (SELECT COUNT(*) FROM outreach_drafts d WHERE d.workspace_id = p.workspace_id AND d.prospect_id = p.id) AS drafts
      FROM outreach_prospects p WHERE ${where.join(' AND ')} ORDER BY FIELD(p.stage, 'replied', 'contacted', 'new', 'won', 'lost'), p.stage_at DESC, p.id DESC LIMIT 500`, args);
}

export async function stageCounts(workspaceId, projectId) {
  const rows = await q('SELECT stage, COUNT(*) AS n FROM outreach_prospects WHERE workspace_id = ? AND project_id = ? GROUP BY stage', [workspaceId, projectId]);
  const out = Object.fromEntries(STAGES.map((s) => [s, 0]));
  for (const r of rows) if (out[r.stage] != null) out[r.stage] = Number(r.n);
  return out;
}

export async function addProspect(workspaceId, projectId, { domain, note = null, source = null, userId = null }) {
  const d = normHost(String(domain || '').replace(/^https?:\/\//i, '').split('/')[0]);
  if (!d || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(d)) return { ok: false, error: 'Enter a domain such as kyroofers.org.' };
  const r = await q('INSERT IGNORE INTO outreach_prospects (workspace_id, project_id, domain, stage, note, source, updated_by) VALUES (?, ?, ?, "new", ?, ?, ?)', [workspaceId, projectId, d, note ? clip(note, 500) : null, source ? clip(source, 40) : null, userId]);
  if (!r.affectedRows) return { ok: true, existed: true, domain: d };
  return { ok: true, id: r.insertId, domain: d };
}

export async function setStage(workspaceId, projectId, id, stage, { note = null, userId = null } = {}) {
  if (!STAGES.includes(stage)) return { ok: false, error: `Stage must be one of ${STAGES.join(', ')}.` };
  const r = await q('UPDATE outreach_prospects SET stage = ?, note = COALESCE(?, note), updated_by = ?, stage_at = NOW() WHERE id = ? AND workspace_id = ? AND project_id = ?', [stage, note ? clip(note, 500) : null, userId, Number(id) || 0, workspaceId, projectId]);
  return r.affectedRows ? { ok: true } : { ok: false, error: 'Prospect not found.' };
}

export async function removeProspect(workspaceId, projectId, id) {
  const p = await one('SELECT id FROM outreach_prospects WHERE id = ? AND workspace_id = ? AND project_id = ?', [Number(id) || 0, workspaceId, projectId]);
  if (!p) return { ok: false, error: 'Prospect not found.' };
  await q('DELETE FROM outreach_drafts WHERE workspace_id = ? AND prospect_id = ?', [workspaceId, p.id]);
  await q('DELETE FROM outreach_prospects WHERE id = ?', [p.id]);
  return { ok: true };
}

// A plain first-touch draft from what we know (project name + domain, the prospect domain). No AI call, no send.
export function draftFor(project, prospect) {
  const brand = String(project?.name || project?.domain || 'our business').replace(/\s*\(.*?\)\s*$/, '');
  const site = String(project?.domain || '').replace(/^www\./, '');
  return {
    subject: `A resource for ${prospect.domain} readers`,
    body: [
      'Hello,',
      '',
      `I found ${prospect.domain} while looking at local resources in our area. I work with ${brand} (${site}).`,
      '',
      `If it fits what you publish, a link to ${site} could help your readers. Happy to send details or answer any questions.`,
      '',
      'Thank you for your time,',
      brand,
    ].join('\n'),
  };
}

export async function addDraft(workspaceId, project, prospectId, { subject = null, body = null, userId = null } = {}) {
  const p = await one('SELECT * FROM outreach_prospects WHERE id = ? AND workspace_id = ? AND project_id = ?', [Number(prospectId) || 0, workspaceId, project.id]);
  if (!p) return { ok: false, error: 'Prospect not found.' };
  const d = draftFor(project, p);
  const s = clip(subject || d.subject, 255);
  const b = clip(body || d.body, 8000);
  const r = await q('INSERT INTO outreach_drafts (workspace_id, project_id, prospect_id, subject, body, created_by) VALUES (?, ?, ?, ?, ?, ?)', [workspaceId, project.id, p.id, s, b, userId]);
  return { ok: true, id: r.insertId };
}

export async function listDrafts(workspaceId, projectId, { limit = 50 } = {}) {
  return q('SELECT d.id, d.prospect_id, d.subject, d.body, d.created_at, p.domain FROM outreach_drafts d JOIN outreach_prospects p ON p.id = d.prospect_id WHERE d.workspace_id = ? AND d.project_id = ? ORDER BY d.id DESC LIMIT ?', [workspaceId, projectId, Math.max(1, Math.min(200, Number(limit) || 50))]);
}
