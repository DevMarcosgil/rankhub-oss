// Website Builder WB-2 — the sites store (flag WEBSITE_BUILDER).
// Every read/write is workspace+project scoped; a foreign id resolves to
// nothing (absence, the house pattern). The draft is a snapshot chain in
// wb_site_versions: sites.head_seq points at the current draft version,
// sites.live_seq at the published one. Every edit — chat, Advanced panel,
// or harness tool — goes through saveSnapshot(), so Undo covers all of
// them (spec §3.2, amended Dec 19 07:29 ET).
import { q, one } from '../db.js';
import { config } from '../config.js';
import { getTemplate, snapshotFromTemplate, TEMPLATES } from './templates.js';
import { applyOps, chatEdit } from './edit.js';

export const listTemplates = () => TEMPLATES.map(({ slug, name, category, description, pages }) => ({ slug, name, category, description, page_count: pages.length }));

const parseSnap = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
export const slugify = (s) => String(s || 'site').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 100) || 'site';

async function mirrorPages(site, snapshot) {
  await q('DELETE FROM wb_site_pages WHERE site_id=? AND workspace_id=? AND project_id=?', [site.id, site.workspace_id, site.project_id]);
  const pages = Array.isArray(snapshot?.pages) ? snapshot.pages : [];
  for (let i = 0; i < pages.length; i++) {
    await q('INSERT INTO wb_site_pages (site_id, workspace_id, project_id, slug, title, sort) VALUES (?,?,?,?,?,?)',
      [site.id, site.workspace_id, site.project_id, String(pages[i].slug).slice(0, 120), String(pages[i].title || pages[i].slug).slice(0, 200), i]);
  }
}

async function versionAt(site, seq) {
  const row = await one('SELECT * FROM wb_site_versions WHERE site_id=? AND workspace_id=? AND seq=?', [site.id, site.workspace_id, seq]);
  return row ? { ...row, snapshot: parseSnap(row.snapshot) } : null;
}
async function maxSeq(site) {
  const row = await one('SELECT MAX(seq) AS m FROM wb_site_versions WHERE site_id=? AND workspace_id=?', [site.id, site.workspace_id]);
  return Number(row?.m || 0);
}

// The one write path for every draft change: truncate any redo tail,
// append the new snapshot, move the head, refresh the page mirror.
export async function saveSnapshot(site, snapshot, { summary, actor = 'user', kind = 'edit', checkpointName = null } = {}) {
  await q('DELETE FROM wb_site_versions WHERE site_id=? AND workspace_id=? AND seq>?', [site.id, site.workspace_id, site.head_seq]);
  const seq = Number(site.head_seq) + 1;
  await q('INSERT INTO wb_site_versions (site_id, workspace_id, project_id, seq, summary, actor, kind, checkpoint_name, snapshot) VALUES (?,?,?,?,?,?,?,?,?)',
    [site.id, site.workspace_id, site.project_id, seq, String(summary || 'Edit').slice(0, 300), actor, kind, checkpointName ? String(checkpointName).slice(0, 120) : null, JSON.stringify(snapshot)]);
  await q('UPDATE wb_sites SET head_seq=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [seq, site.id, site.workspace_id]);
  const fresh = { ...site, head_seq: seq };
  await mirrorPages(fresh, snapshot);
  return { site: fresh, seq, snapshot };
}

export async function createSite(ws, project, { template_slug, name, business_name, study_category } = {}, actor = 'user', userId = null) {
  const template = getTemplate(String(template_slug || ''));
  if (!template) throw Object.assign(new Error(`Unknown template: ${template_slug}`), { statusCode: 400 });
  const siteName = String(name || template.name).slice(0, 160);
  let slug = slugify(siteName);
  for (let i = 2; await one('SELECT id FROM wb_sites WHERE workspace_id=? AND project_id=? AND slug=?', [ws, project, slug]); i++) slug = `${slugify(siteName)}-${i}`;
  const r = await q('INSERT INTO wb_sites (workspace_id, project_id, name, slug, template_slug, status, head_seq, created_by) VALUES (?,?,?,?,?,?,0,?)',
    [ws, project, siteName, slug, template.slug, 'draft', userId]);
  const site = await one('SELECT * FROM wb_sites WHERE workspace_id=? AND project_id=? AND id=?', [ws, project, Number(r.insertId)]);
  let snapshot = snapshotFromTemplate(template, { businessName: business_name || siteName });
  let summary = `Created from the ${template.name} template`;
  // Study-First stage (STUDY_FIRST): when a category is chosen, the stored
  // pattern brief for that category shapes the draft — section order, the
  // pattern sections the template lacks, and a studyFirst stamp on the
  // snapshot proving which brief was applied. Draft-only, like everything
  // here: the site is born 'draft' with live_seq NULL either way. With the
  // flag off, or no category chosen, this block does not exist and the
  // snapshot is the plain template snapshot, byte for byte.
  if (study_category && config.websites?.studyFirst) {
    const SS = await import('./study-store.js');
    const { applyBriefToSnapshot } = await import('./study-first.js');
    const corpus = await SS.getCorpus(ws, study_category);
    if (!corpus) throw Object.assign(new Error(`No studied corpus for category: ${study_category}`), { statusCode: 400 });
    snapshot = applyBriefToSnapshot(snapshot, corpus.brief_json, { briefMd: corpus.brief_md, source: corpus.source });
    summary += ` · Study-first: ${corpus.label || corpus.category} brief (${corpus.site_count} sites)`;
  }
  await q('INSERT INTO wb_site_versions (site_id, workspace_id, project_id, seq, summary, actor, kind, snapshot) VALUES (?,?,?,?,?,?,?,?)',
    [site.id, ws, project, 1, summary, actor, 'create', JSON.stringify(snapshot)]);
  await q('UPDATE wb_sites SET head_seq=1 WHERE id=? AND workspace_id=? AND project_id=?', [site.id, ws, project]);
  const fresh = { ...site, head_seq: 1 };
  await mirrorPages(fresh, snapshot);
  return { site: fresh, seq: 1, snapshot };
}

export async function getSite(ws, project, idOrSlug) {
  const byId = Number(idOrSlug);
  const row = Number.isInteger(byId) && String(byId) === String(idOrSlug)
    ? await one('SELECT * FROM wb_sites WHERE workspace_id=? AND project_id=? AND id=?', [ws, project, byId])
    : await one('SELECT * FROM wb_sites WHERE workspace_id=? AND project_id=? AND slug=?', [ws, project, String(idOrSlug)]);
  return row || null;
}

export async function listSites(ws, project) {
  return q('SELECT * FROM wb_sites WHERE workspace_id=? AND project_id=? ORDER BY updated_at DESC, id DESC', [ws, project]);
}

export async function getDraft(site) { return versionAt(site, site.head_seq); }
export async function getLive(site) { return site.live_seq ? versionAt(site, site.live_seq) : null; }

export async function applyEdit(ws, project, idOrSlug, ops, { actor = 'user', summary = null } = {}) {
  const site = await getSite(ws, project, idOrSlug);
  if (!site) return null;
  const cur = await getDraft(site);
  const { snapshot, summaries } = applyOps(cur.snapshot, ops);
  const out = await saveSnapshot(site, snapshot, { summary: summary || summaries.join('; ') || 'Edit', actor });
  return { ...out, summaries };
}

// The Agentic Editor chat: one message in, one snapshot (or an undo/redo)
// out. Returns { reply, changed, seq?, needsConfirm? }.
// Per-site Agentic Editor chat log (migration 904): persisted server-side so
// the conversation survives an editor reload, in both shells. Every chat()
// call logs the user line and the AI reply (including honest no-ops and
// undo/redo), so what the editor shows on load is exactly what happened.
export async function logChatMessage(site, role, body, seqRef = null) {
  await q('INSERT INTO wb_site_chat_messages (site_id, workspace_id, project_id, role, body, seq_ref) VALUES (?,?,?,?,?,?)',
    [site.id, site.workspace_id, site.project_id, role === 'ai' ? 'ai' : 'user', String(body || '').slice(0, 4000), seqRef]);
}
export async function chatLog(ws, project, idOrSlug, limit = 100) {
  const site = await getSite(ws, project, idOrSlug);
  if (!site) return null;
  return q('SELECT role, body, seq_ref, created_at FROM wb_site_chat_messages WHERE site_id=? AND workspace_id=? AND project_id=? ORDER BY id ASC LIMIT ?',
    [site.id, ws, project, Math.min(Math.max(Number(limit) || 100, 1), 500)]);
}

export async function chat(ws, project, idOrSlug, message, { actor = 'ai', reviews = [] } = {}) {
  const site = await getSite(ws, project, idOrSlug);
  if (!site) return null;
  const done = async (out) => { await logChatMessage(site, 'ai', out.reply, out.seq ?? null); return out; };
  await logChatMessage(site, 'user', message);
  const cur = await getDraft(site);
  const parsed = chatEdit(cur.snapshot, message, { reviews });
  if (parsed.intent === 'undo') {
    const u = await undo(ws, project, site.id, actor);
    return done({ reply: u ? `Undone — back to version ${u.seq}: "${u.summary}".` : 'Nothing to undo — this is the first version.', changed: !!u, seq: u?.seq ?? site.head_seq });
  }
  if (parsed.intent === 'redo') {
    const r = await redo(ws, project, site.id, actor);
    return done({ reply: r ? `Redone — now at version ${r.seq}: "${r.summary}".` : 'Nothing to redo.', changed: !!r, seq: r?.seq ?? site.head_seq });
  }
  if (parsed.needsConfirm) return done({ reply: parsed.reply, changed: false, needsConfirm: true });
  if (!parsed.ops.length) return done({ reply: parsed.reply, changed: false });
  const { snapshot, summaries } = applyOps(cur.snapshot, parsed.ops);
  const out = await saveSnapshot(site, snapshot, { summary: summaries.join('; ') || String(message).slice(0, 300), actor });
  return done({ reply: parsed.reply, changed: true, seq: out.seq, summaries });
}

export async function undo(ws, project, idOrSlug, actor = 'user') {
  const site = await getSite(ws, project, idOrSlug);
  if (!site || site.head_seq <= 1) return null;
  const seq = Number(site.head_seq) - 1;
  await q('UPDATE wb_sites SET head_seq=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [seq, site.id, site.workspace_id]);
  const v = await versionAt(site, seq);
  if (v) await mirrorPages({ ...site, head_seq: seq }, v.snapshot);
  return v;
}

export async function redo(ws, project, idOrSlug, actor = 'user') {
  const site = await getSite(ws, project, idOrSlug);
  if (!site) return null;
  const max = await maxSeq(site);
  if (site.head_seq >= max) return null;
  const seq = Number(site.head_seq) + 1;
  await q('UPDATE wb_sites SET head_seq=?, updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?', [seq, site.id, site.workspace_id]);
  const v = await versionAt(site, seq);
  if (v) await mirrorPages({ ...site, head_seq: seq }, v.snapshot);
  return v;
}

export async function history(ws, project, idOrSlug) {
  const site = await getSite(ws, project, idOrSlug);
  if (!site) return null;
  const rows = await q('SELECT seq, summary, actor, kind, checkpoint_name, created_at FROM wb_site_versions WHERE site_id=? AND workspace_id=? AND project_id=? ORDER BY seq DESC', [site.id, ws, project]);
  return rows.map((r) => ({ ...r, is_head: Number(r.seq) === Number(site.head_seq), is_live: site.live_seq != null && Number(r.seq) === Number(site.live_seq) }));
}

export async function restoreVersion(ws, project, idOrSlug, seq, actor = 'user') {
  const site = await getSite(ws, project, idOrSlug);
  if (!site) return null;
  const v = await versionAt(site, Number(seq));
  if (!v) return null;
  return saveSnapshot(site, v.snapshot, { summary: `Restored version ${v.seq} — ${v.summary}`, actor, kind: 'restore' });
}

export async function checkpoint(ws, project, idOrSlug, name, actor = 'user') {
  const site = await getSite(ws, project, idOrSlug);
  if (!site) return null;
  const cur = await getDraft(site);
  return saveSnapshot(site, cur.snapshot, { summary: `Checkpoint: ${name || 'checkpoint'}`, actor, kind: 'checkpoint', checkpointName: name || 'Checkpoint' });
}

export async function publish(ws, project, idOrSlug, actor = 'user') {
  const site = await getSite(ws, project, idOrSlug);
  if (!site) return null;
  await q("UPDATE wb_sites SET live_seq=?, status='published', updated_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=?", [site.head_seq, site.id, site.workspace_id]);
  return { ...site, live_seq: site.head_seq, status: 'published' };
}

export async function deleteSite(ws, project, idOrSlug) {
  const site = await getSite(ws, project, idOrSlug);
  if (!site) return false;
  await q('DELETE FROM wb_site_versions WHERE site_id=? AND workspace_id=?', [site.id, site.workspace_id]);
  await q('DELETE FROM wb_site_pages WHERE site_id=? AND workspace_id=?', [site.id, site.workspace_id]);
  await q('DELETE FROM wb_site_chat_messages WHERE site_id=? AND workspace_id=?', [site.id, site.workspace_id]);
  await q('DELETE FROM wb_site_assets WHERE site_id=? AND workspace_id=?', [site.id, site.workspace_id]);
  await q('DELETE FROM wb_sites WHERE id=? AND workspace_id=?', [site.id, site.workspace_id]);
  return true;
}

// Public-site lookup (published only) — no workspace session involved.
export async function getPublishedBySlug(slug) {
  const site = await one("SELECT * FROM wb_sites WHERE slug=? AND status='published' AND live_seq IS NOT NULL ORDER BY id LIMIT 1", [String(slug)]);
  if (!site) return null;
  const v = await versionAt(site, site.live_seq);
  return v ? { site, snapshot: v.snapshot } : null;
}

// A published site's form submission: always captured as a site lead, and
// routed into the project's job board through the same createJob path the
// estimator/concierge intakes use (first workflow status = Needs Bid).
// Job creation failing (e.g. a bare project with no workflow yet) never
// loses the lead — it stays on wb_site_leads with job_id NULL.
export async function submitLead(site, { name, phone, email, message, company_website } = {}) {
  if (company_website) return { spam: true }; // honeypot — silently accept, store nothing
  const r = await q('INSERT INTO wb_site_leads (workspace_id, project_id, site_id, name, phone, email, message) VALUES (?,?,?,?,?,?,?)',
    [site.workspace_id, site.project_id, site.id, String(name || '').slice(0, 160) || null, String(phone || '').slice(0, 60) || null, String(email || '').slice(0, 200) || null, String(message || '').slice(0, 5000) || null]);
  const leadId = Number(r.insertId);
  let jobId = null;
  try {
    const { tx } = await import('../crm/store.js');
    const { createJob } = await import('../field/store.js');
    const job = await tx(async (db) => createJob(db, { workspaceId: site.workspace_id, projectId: site.project_id, userId: null, role: 'owner' }, {
      name: name || 'Website lead', customer_name: name || 'Website lead', phone: phone || undefined, email: email || undefined,
      description: `Website lead from ${site.name} (${site.slug})${message ? `: ${String(message).slice(0, 1000)}` : ''}`,
      said: `New website lead from ${site.slug}`,
    }));
    jobId = job?.id ? Number(job.id) : null;
    if (jobId) await q('UPDATE wb_site_leads SET job_id=? WHERE id=? AND workspace_id=?', [jobId, leadId, site.workspace_id]);
  } catch { /* lead is captured regardless — see note above */ }
  return { lead_id: leadId, job_id: jobId };
}
