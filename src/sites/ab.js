// Split testing for native sites (GHL parity wave 2, lane 11, GHL-650). One test per page. Variant A is the page; B, C, D are
// copies edited separately. A visitor is given one variant (first-party cookie, no personal data) and keeps it. The winner
// is only named when the numbers support it (src/sites/ab-rules.js); an admin presses Stop and chooses what to keep.
import { q, one } from '../db.js';
import { tx, fail, idOf, activity } from '../crm/store.js';
import { cleanContent, parseContent, collectRefs } from './blocks.js';
import { ownedPage, verifyRefs } from './store.js';
import { VARIANT_KEYS, judge } from './ab-rules.js';
import { WIN_KINDS } from './analytics.js';

const json = (o) => JSON.stringify(o);

export async function getTest(scope, pageId) {
  const page = await ownedPage(scope, pageId);
  const test = await one('SELECT * FROM site_ab_tests WHERE page_id=? AND workspace_id=? AND project_id=?', [page.id, scope.workspaceId, scope.projectId]);
  const variants = await q('SELECT variant, weight, (content IS NOT NULL) AS has_content FROM site_page_variants WHERE page_id=? AND workspace_id=? AND project_id=? ORDER BY variant', [page.id, scope.workspaceId, scope.projectId]);
  return { page_id: page.id, test: test || null, variants: [{ variant: 'A', weight: 50, has_content: true }, ...variants.map((v) => ({ variant: v.variant, weight: Number(v.weight), has_content: !!Number(v.has_content) }))] };
}

export async function startTest(scope, input) {
  const goal = WIN_KINDS.includes(input.goal) ? input.goal : 'lead';
  return tx(async (db) => {
    const page = await ownedPage(scope, input.page_id, db);
    const test = await db.get('SELECT * FROM site_ab_tests WHERE page_id=? AND workspace_id=? AND project_id=?', [page.id, scope.workspaceId, scope.projectId]);
    if (test?.status === 'running') fail(409, 'A test is already running on this page');
    if (test) await db.run('DELETE FROM site_ab_tests WHERE id=? AND workspace_id=? AND project_id=?', [test.id, scope.workspaceId, scope.projectId]);
    const have = await db.get('SELECT COUNT(*) AS n FROM site_page_variants WHERE page_id=? AND workspace_id=? AND project_id=?', [page.id, scope.workspaceId, scope.projectId]);
    if (!Number(have.n)) await db.run('INSERT INTO site_page_variants (workspace_id, project_id, site_id, page_id, variant, content, weight) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, page.site_id, page.id, 'B', page.content, 50]);
    const r = await db.run("INSERT INTO site_ab_tests (workspace_id, project_id, site_id, page_id, goal, status) VALUES (?,?,?,?,?,'running')", [scope.workspaceId, scope.projectId, page.site_id, page.id, goal]);
    await activity(db, scope, 'site.ab_started', page.id, `${page.title}: goal ${goal}`);
    return { id: r.insertId };
  });
}
export async function addVariant(scope, input) {
  return tx(async (db) => {
    const page = await ownedPage(scope, input.page_id, db);
    const rows = await db.all('SELECT variant FROM site_page_variants WHERE page_id=? AND workspace_id=? AND project_id=?', [page.id, scope.workspaceId, scope.projectId]);
    const next = VARIANT_KEYS.find((k) => k !== 'A' && !rows.some((r) => r.variant === k));
    if (!next) fail(400, 'A page can have up to 3 variations besides the original');
    await db.run('INSERT INTO site_page_variants (workspace_id, project_id, site_id, page_id, variant, content, weight) VALUES (?,?,?,?,?,?,?)', [scope.workspaceId, scope.projectId, page.site_id, page.id, next, page.content, 50]);
    await activity(db, scope, 'site.ab_variant_added', page.id, `${page.title}: ${next}`);
    return { variant: next };
  });
}
export async function removeVariant(scope, input) {
  const key = String(input.variant || '');
  if (!VARIANT_KEYS.includes(key) || key === 'A') fail(400, 'Choose B, C or D');
  const page = await ownedPage(scope, input.page_id);
  const r = await q('DELETE FROM site_page_variants WHERE page_id=? AND variant=? AND workspace_id=? AND project_id=?', [page.id, key, scope.workspaceId, scope.projectId]);
  if (!r.affectedRows) fail(404, 'Variation not found');
  return { removed: key };
}
export async function saveVariant(scope, input) {
  const key = String(input.variant || '');
  if (!VARIANT_KEYS.includes(key) || key === 'A') fail(400, 'Choose B, C or D');
  const raw = typeof input.content === 'string' ? (() => { try { return JSON.parse(input.content); } catch { return fail(400, 'The page could not be read. Reload the editor'); } })() : input.content;
  const content = cleanContent(raw, { canCode: !!scope.admin });
  return tx(async (db) => {
    const page = await ownedPage(scope, input.page_id, db);
    const v = await db.get('SELECT id, content FROM site_page_variants WHERE page_id=? AND variant=? AND workspace_id=? AND project_id=?', [page.id, key, scope.workspaceId, scope.projectId]);
    if (!v) fail(404, 'Variation not found');
    if (!scope.admin) content.head_code = parseContent(v.content).head_code || '';
    await verifyRefs(db, scope, collectRefs(content));
    await db.run('UPDATE site_page_variants SET content=? WHERE id=? AND workspace_id=? AND project_id=?', [json(content), v.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.ab_variant_saved', page.id, `${page.title}: ${key}`);
    return { variant: key };
  });
}
export async function setWeights(scope, input) {
  const page = await ownedPage(scope, input.page_id);
  const weights = input.weights && typeof input.weights === 'object' ? input.weights : {};
  return tx(async (db) => {
    for (const [k, w] of Object.entries(weights)) {
      if (!VARIANT_KEYS.includes(k) || k === 'A') continue;
      if (w === undefined || w === null || w === '') continue;
      const n = Number(w);
      if (!Number.isInteger(n) || n < 0 || n > 100) fail(400, 'A share is a whole number from 0 to 100');
      await db.run('UPDATE site_page_variants SET weight=? WHERE page_id=? AND variant=? AND workspace_id=? AND project_id=?', [n, page.id, k, scope.workspaceId, scope.projectId]);
    }
    return { ok: true };
  });
}

// Stop the test. winner = A keeps the page as it is; B/C/D copies that variation over the page (draft and, when the site is
// live, the live copy too: stopping is an admin decision and is written to the audit log).
export async function stopTest(scope, input) {
  if (!scope.admin) fail(403, 'Only an owner or admin can stop a test');
  const winner = input.winner ? String(input.winner) : '';
  if (winner && !VARIANT_KEYS.includes(winner)) fail(400, 'Choose A, B, C or D');
  return tx(async (db) => {
    const page = await ownedPage(scope, input.page_id, db);
    const test = await db.get('SELECT * FROM site_ab_tests WHERE page_id=? AND workspace_id=? AND project_id=? FOR UPDATE', [page.id, scope.workspaceId, scope.projectId]);
    if (!test || test.status !== 'running') fail(409, 'No test is running on this page');
    if (winner && winner !== 'A') {
      const v = await db.get('SELECT content FROM site_page_variants WHERE page_id=? AND variant=? AND workspace_id=? AND project_id=?', [page.id, winner, scope.workspaceId, scope.projectId]);
      if (!v) fail(404, 'That variation does not exist');
      const live = await db.get('SELECT status FROM site_sites WHERE id=? AND workspace_id=? AND project_id=?', [page.site_id, scope.workspaceId, scope.projectId]);
      await db.run(`UPDATE site_pages SET content=?, revision=revision+1${live?.status === 'published' && page.published_content != null ? ', published_content=?' : ''} WHERE id=? AND workspace_id=? AND project_id=?`,
        live?.status === 'published' && page.published_content != null ? [v.content, v.content, page.id, scope.workspaceId, scope.projectId] : [v.content, page.id, scope.workspaceId, scope.projectId]);
    }
    await db.run("UPDATE site_ab_tests SET status='stopped', winner=?, ended_at=CURRENT_TIMESTAMP(3) WHERE id=? AND workspace_id=? AND project_id=?", [winner || null, test.id, scope.workspaceId, scope.projectId]);
    await activity(db, scope, 'site.ab_stopped', page.id, `${page.title}: ${winner ? `kept ${winner}` : 'no winner'}`);
    return { stopped: true, winner: winner || null };
  });
}

export async function results(scope, pageId) {
  const page = await ownedPage(scope, pageId);
  const test = await one('SELECT * FROM site_ab_tests WHERE page_id=? AND workspace_id=? AND project_id=?', [page.id, scope.workspaceId, scope.projectId]);
  if (!test) return { test: null, rows: [], leader: null };
  const goal = WIN_KINDS.includes(test.goal) ? test.goal : 'lead';
  const rows = await q(`SELECT variant, COUNT(DISTINCT CASE WHEN kind='view' THEN visitor_hash END) AS visitors, SUM(kind=?) AS wins
    FROM site_events WHERE workspace_id=? AND project_id=? AND page_id=? AND created_at >= ? GROUP BY variant`, [goal, scope.workspaceId, scope.projectId, page.id, test.started_at]);
  const have = await q('SELECT variant FROM site_page_variants WHERE page_id=? AND workspace_id=? AND project_id=?', [page.id, scope.workspaceId, scope.projectId]);
  const keys = ['A', ...have.map((v) => v.variant)];
  const by = new Map(rows.map((r) => [r.variant, r]));
  const j = judge(keys.map((k) => ({ variant: k, visitors: Number(by.get(k)?.visitors || 0), wins: Number(by.get(k)?.wins || 0) })));
  return { test: { status: test.status, goal, winner: test.winner, started_at: test.started_at, ended_at: test.ended_at }, ...j };
}
