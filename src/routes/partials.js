// Partial-rows lane routes (2026-10-02). One Fastify plugin, registered from app.js after routes/gaps7.js.
//   POST /x/lists/:id/rename          Keyword Strategy Builder: rename a list (workspace-scoped)
//   POST /x/lists/:id/items/delete    Keyword Strategy Builder: remove one keyword from a list
import { q, one } from '../db.js';
import { currentUser } from '../auth.js';

const backOr = (v, d) => (typeof v === 'string' && v.startsWith('/') && !v.startsWith('//') ? v : d);

export default async function partialsRoutes(app) {
  const auth = async (req, reply) => {
    if (!req.auth) req.auth = await currentUser(req).catch(() => null);
    if (!req.auth) { reply.redirect(`/login?next=${encodeURIComponent(req.url)}`); return null; }
    return req.auth;
  };
  const ownedList = (id, wsId) => one('SELECT id, name, workspace_id, project_id FROM keyword_lists WHERE id = ? AND workspace_id = ?', [id, wsId]);

  app.post('/x/lists/:id/rename', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const list = await ownedList(Number(req.params.id), a.workspace.id);
    const back = backOr(req.body?.back, `/seo/keyword-strategy?list=${Number(req.params.id)}`);
    if (!list) return reply.code(404).send('List not found');
    const name = String(req.body?.name || '').trim().slice(0, 190);
    if (!name) return reply.redirect(back);
    const clash = await one('SELECT id FROM keyword_lists WHERE workspace_id = ? AND (project_id <=> ?) AND name = ? AND id <> ?', [a.workspace.id, list.project_id, name, list.id]);
    if (clash) return reply.redirect(`${back}${back.includes('?') ? '&' : '?'}renamed=clash`);
    await q('UPDATE keyword_lists SET name = ? WHERE id = ?', [name, list.id]);
    return reply.redirect(`${back}${back.includes('?') ? '&' : '?'}renamed=1`);
  });

  app.post('/x/lists/:id/items/delete', async (req, reply) => {
    const a = await auth(req, reply); if (!a) return;
    const list = await ownedList(Number(req.params.id), a.workspace.id);
    if (!list) return reply.code(404).send('List not found');
    const keyword = String(req.body?.keyword || '').trim().toLowerCase();
    if (keyword) await q('DELETE FROM keyword_list_items WHERE list_id = ? AND keyword = ?', [list.id, keyword]);
    await q('UPDATE keyword_lists SET items_count = (SELECT COUNT(*) FROM keyword_list_items WHERE list_id = ?) WHERE id = ?', [list.id, list.id]);
    const back = backOr(req.body?.back, `/seo/keyword-strategy?list=${list.id}`);
    return reply.redirect(back);
  });
}
