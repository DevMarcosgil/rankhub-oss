// Knowledge base for the AI Employee: documents (pasted text), question and answer pairs, and web pages, stored per project
// in RankHub's own tables and searched with a plain BM25 ranking in the app. No vector store, no embeddings, no model call to
// ingest or to search, so reading and searching cost nothing. A question the base cannot answer is counted on the gaps report.
import crypto from 'node:crypto';
import { q, one } from '../db.js';
import { tx, fail, str, idOf, activity } from '../crm/store.js';
import { getPage } from '../harvest/fetcher.js';
import { chunkText, normalizeText, htmlToText, titleOfHtml, sameHostLinks, rankChunks, isGap, MAX_SOURCE_CHARS } from './text.js';

export const LIMITS = Object.freeze({ sources: 200, chunks: 4000, crawlPages: 10, searchPool: 3000 });
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

export async function listSources(scope) {
  return q('SELECT id, kind, title, url, status, enabled, chunk_count, char_count, error, fetched_at, created_at FROM crm_ai_kb_sources WHERE workspace_id=? AND project_id=? ORDER BY id DESC LIMIT 300', [scope.workspaceId, scope.projectId]);
}
export async function knowledgeStats(scope) {
  const r = await one('SELECT COUNT(*) AS sources, COALESCE(SUM(chunk_count),0) AS chunks FROM crm_ai_kb_sources WHERE workspace_id=? AND project_id=? AND enabled=1 AND status=\'ready\'', [scope.workspaceId, scope.projectId]);
  return { sources: Number(r.sources), chunks: Number(r.chunks) };
}

// Stores one source and its passages in one transaction. The same text twice in a project is refused (409).
async function store(scope, { kind, title, url = '', text, existingId = null }) {
  const body = normalizeText(text).slice(0, MAX_SOURCE_CHARS);
  if (body.length < 10) fail(400, 'There is nothing to read in that. Add at least a sentence.');
  const parts = chunkText(body);
  const hash = sha(body);
  return tx(async (db) => {
    const n = await db.get('SELECT COUNT(*) AS sources, COALESCE(SUM(chunk_count),0) AS chunks FROM crm_ai_kb_sources WHERE workspace_id=? AND project_id=?', [scope.workspaceId, scope.projectId]);
    if (!existingId && Number(n.sources) >= LIMITS.sources) fail(400, `Use up to ${LIMITS.sources} knowledge items per project`);
    if (Number(n.chunks) + parts.length > LIMITS.chunks) fail(400, 'The knowledge base is full for this project. Remove something first.');
    const dup = await db.get('SELECT id, title FROM crm_ai_kb_sources WHERE workspace_id=? AND project_id=? AND content_hash=? AND id<>?', [scope.workspaceId, scope.projectId, hash, existingId ?? 0]);
    if (dup) fail(409, `That text is already in the knowledge base as "${dup.title}"`);
    let id = existingId;
    if (id) {
      await db.run('DELETE FROM crm_ai_kb_chunks WHERE workspace_id=? AND project_id=? AND source_id=?', [scope.workspaceId, scope.projectId, id]);
      await db.run("UPDATE crm_ai_kb_sources SET title=?, status='ready', error='', content_hash=?, chunk_count=?, char_count=?, fetched_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [title, hash, parts.length, body.length, id, scope.workspaceId, scope.projectId]);
    } else {
      const r = await db.run('INSERT INTO crm_ai_kb_sources (workspace_id, project_id, kind, title, url, content_hash, chunk_count, char_count, fetched_at, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)',
        [scope.workspaceId, scope.projectId, kind, title, url, hash, parts.length, body.length, kind === 'url' ? new Date() : null, scope.userId ?? null]);
      id = r.insertId;
    }
    let seq = 0;
    for (const p of parts) await db.run('INSERT INTO crm_ai_kb_chunks (workspace_id, project_id, source_id, seq, body) VALUES (?,?,?,?,?)', [scope.workspaceId, scope.projectId, id, seq++, p]);
    await activity(db, scope, existingId ? 'ai.kb.refreshed' : 'ai.kb.added', id, `${kind}: ${title}`);
    return { id, chunks: parts.length, chars: body.length };
  });
}

export async function addDocument(scope, input) {
  return store(scope, { kind: 'doc', title: str(input.title, { max: 160, min: 1, label: 'Title' }), text: str(input.text, { max: MAX_SOURCE_CHARS, min: 10, label: 'Text' }) });
}
export async function addFaq(scope, input) {
  const question = str(input.question, { max: 300, min: 3, label: 'Question' });
  const answer = str(input.answer, { max: 4000, min: 3, label: 'Answer' });
  return store(scope, { kind: 'faq', title: question.slice(0, 160), text: `Question: ${question}\nAnswer: ${answer}` });
}

export function cleanUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { fail(400, 'Enter a full web address such as https://example.com/faq'); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) fail(400, 'Only public http or https addresses without a password are allowed');
  u.hash = '';
  return u.toString().slice(0, 1000);
}
// Fetches one public page and stores it. `fetch` is injectable; the default refuses private and internal addresses.
export async function addUrl(scope, input, { fetch: f } = {}) {
  const url = cleanUrl(input.url);
  const page = await getPage(url, f ? { fetch: f } : {});
  if (page.error || !page.status || page.status >= 400) fail(502, `That page could not be read (${page.error || `HTTP ${page.status}`})`);
  const text = htmlToText(page.html);
  return { ...(await store(scope, { kind: 'url', title: (titleOfHtml(page.html) || new URL(url).hostname).slice(0, 160), url, text })), url, links: sameHostLinks(page.html, page.finalUrl || url) };
}
// Web crawler: the start page plus up to `maxPages - 1` same-host pages it links to. Each page is its own source; a page that
// fails or repeats is skipped and reported. The crawl never leaves the start host.
export async function crawlSite(scope, input, { fetch: f } = {}) {
  const maxPages = Math.max(1, Math.min(LIMITS.crawlPages, Number(input.max_pages) || 5));
  const start = cleanUrl(input.url);
  const first = await addUrl(scope, { url: start }, { fetch: f });
  const out = { added: [{ url: start, id: first.id, chunks: first.chunks }], skipped: [] };
  for (const link of first.links) {
    if (out.added.length >= maxPages) break;
    try { const r = await addUrl(scope, { url: link }, { fetch: f }); out.added.push({ url: link, id: r.id, chunks: r.chunks }); }
    catch (e) { out.skipped.push({ url: link, reason: String(e.message).slice(0, 120) }); }
  }
  return out;
}
export async function refreshSource(scope, input, { fetch: f } = {}) {
  const s = await one('SELECT * FROM crm_ai_kb_sources WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.source_id, 'Source'), scope.workspaceId, scope.projectId]);
  if (!s) fail(404, 'Knowledge item not found');
  if (s.kind !== 'url') fail(400, 'Only web pages can be fetched again');
  const page = await getPage(cleanUrl(s.url), f ? { fetch: f } : {});
  if (page.error || !page.status || page.status >= 400) {
    await q("UPDATE crm_ai_kb_sources SET status='error', error=? WHERE id=? AND workspace_id=? AND project_id=?", [String(page.error || `HTTP ${page.status}`).slice(0, 200), s.id, scope.workspaceId, scope.projectId]);
    fail(502, `That page could not be read (${page.error || `HTTP ${page.status}`}). The earlier copy is kept.`);
  }
  return store(scope, { kind: 'url', title: titleOfHtml(page.html) || s.title, url: s.url, text: htmlToText(page.html), existingId: s.id });
}
export async function setSourceEnabled(scope, input) {
  const on = ['1', 'true', 'on', 1, true].includes(input.enabled) ? 1 : 0;
  const r = await q('UPDATE crm_ai_kb_sources SET enabled=? WHERE id=? AND workspace_id=? AND project_id=?', [on, idOf(input.source_id, 'Source'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Knowledge item not found');
  return { enabled: on };
}
export async function removeSource(scope, input) {
  const id = idOf(input.source_id, 'Source');
  return tx(async (db) => {
    const s = await db.get('SELECT id, title FROM crm_ai_kb_sources WHERE id=? AND workspace_id=? AND project_id=? FOR UPDATE', [id, scope.workspaceId, scope.projectId]);
    if (!s) fail(404, 'Knowledge item not found');
    await db.run('DELETE FROM crm_ai_kb_chunks WHERE workspace_id=? AND project_id=? AND source_id=?', [scope.workspaceId, scope.projectId, id]);
    await db.run('DELETE FROM crm_ai_kb_sources WHERE id=? AND workspace_id=? AND project_id=?', [id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'ai.kb.removed', id, s.title);
    return { id };
  });
}

// ---------- retrieval ----------
const qkey = (question) => crypto.createHash('sha1').update(String(question).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()).digest('hex');
// search(scope, question, { limit, origin }) -> { hits:[{id, source_id, title, body, score}], gap }
// origin 'bot' | 'ask' | 'agent' records an unanswered question on the gaps report; 'tester' (the retrieval tester) never does.
export async function search(scope, question, { limit = 4, origin = '' } = {}) {
  const text = String(question ?? '').trim().slice(0, 600);
  if (!text) return { hits: [], gap: true };
  const rows = await q(`SELECT c.id, c.source_id, c.body, s.title, s.kind, s.url FROM crm_ai_kb_chunks c JOIN crm_ai_kb_sources s ON s.id=c.source_id AND s.workspace_id=c.workspace_id AND s.project_id=c.project_id
    WHERE c.workspace_id=? AND c.project_id=? AND s.enabled=1 AND s.status='ready' ORDER BY c.id DESC LIMIT ${LIMITS.searchPool}`, [scope.workspaceId, scope.projectId]);
  const hits = rankChunks(text, rows, { limit });
  const gap = isGap(hits);
  if (gap && origin && origin !== 'tester') {
    await q(`INSERT INTO crm_ai_kb_gaps (workspace_id, project_id, question_key, question, origin) VALUES (?,?,?,?,?)
      ON DUPLICATE KEY UPDATE asks=asks+1, resolved=0, last_asked_at=CURRENT_TIMESTAMP(3)`, [scope.workspaceId, scope.projectId, qkey(text), text.slice(0, 300), String(origin).slice(0, 12)]);
  }
  return { hits: hits.map((h) => ({ id: h.id, source_id: h.source_id, title: h.title, kind: h.kind, url: h.url, body: h.body, score: h.score, coverage: h.coverage })), gap };
}
// Passages as a prompt block, each tagged with its source so an answer can be traced.
export function contextBlock(hits) {
  if (!hits.length) return '';
  return hits.map((h, i) => `[${i + 1}] (${h.title}) ${h.body}`).join('\n\n').slice(0, 6000);
}
export async function gaps(scope, { resolved = 0 } = {}) {
  return q('SELECT id, question, asks, origin, resolved, last_asked_at FROM crm_ai_kb_gaps WHERE workspace_id=? AND project_id=? AND resolved=? ORDER BY asks DESC, last_asked_at DESC LIMIT 100', [scope.workspaceId, scope.projectId, resolved ? 1 : 0]);
}
export async function resolveGap(scope, input) {
  const r = await q('UPDATE crm_ai_kb_gaps SET resolved=1 WHERE id=? AND workspace_id=? AND project_id=?', [idOf(input.gap_id, 'Question'), scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Question not found');
  return { ok: true };
}
